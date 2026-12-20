// Backend/src/controllers/OrgController.js

import prisma from "../config/prisma.js";
import { getIO } from "../utils/socket.js";
import { auditService } from "../services/audit.service.js";
import { redis } from "../config/redis.js";
import {
  perfNow,
  elapsedMs,
  logPerformance,
} from "../utils/performance.js";
import {
  getOrgDataVersion,
  bumpOrgDataVersion,
  bumpProjectListVersion,
  bumpProjectVersion,
} from "../utils/cacheVersion.js";
import { AppError } from "../utils/AppError.js";
import { asyncHandler } from "../middlewares/asyncHandler.js";

const meta = (req) => ({
  ip: req.ip,
  userAgent: req.headers["user-agent"] ?? null,
});

const parseId = (value, field = "id") => {
  const id = Number(value);

  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new AppError(`Invalid ${field}`, 400, "INVALID_ID");
  }

  return id;
};

const normalizeName = (value) => {
  if (typeof value !== "string") {
    throw new AppError("Organization name is required", 400, "INVALID_NAME");
  }

  const name = value.trim();

  if (!name || name.length > 100) {
    throw new AppError(
      "Organization name must contain 1–100 characters",
      400,
      "INVALID_NAME",
    );
  }

  return name;
};

const normalizeRole = (role) =>
  String(role || "").trim().toLowerCase();

/**
 * Organization owner is the source of truth for admin authority.
 * org_member rows represent additional memberships, not ownership.
 */
const getOrgAccess = async (userId, orgId) => {
  const org = await prisma.org.findUnique({
    where: { id: orgId },
    select: { id: true, name: true, userId: true },
  });

  if (!org) {
    throw new AppError("Organization not found", 404, "ORG_NOT_FOUND");
  }

  if (org.userId === userId) {
    return {
      org,
      isOwner: true,
      role: "admin",
      membership: null,
    };
  }

  const membership = await prisma.org_member.findUnique({
    where: {
      member_id_org_id: {
        member_id: userId,
        org_id: orgId,
      },
    },
    select: {
      id: true,
      role: true,
      member_email: true,
    },
  });

  if (!membership) {
    throw new AppError("Forbidden", 403, "ORG_ACCESS_DENIED");
  }

  return {
    org,
    isOwner: false,
    role: normalizeRole(membership.role),
    membership,
  };
};

const requireOrgRole = (access, requiredRole) => {
  const allowed =
    access.isOwner ||
    access.role === "admin" ||
    access.role === requiredRole ||
    (requiredRole === "member" && access.role === "manager");

  if (!allowed) {
    throw new AppError(
      "You do not have permission to perform this action",
      403,
      "INSUFFICIENT_ORG_ROLE",
    );
  }
};

const invalidateOrgCaches = async (orgId, userIds = []) => {
  const keys = [
    `org:${orgId}:members`,
    `org:${orgId}:stats`,
    `user:${orgId}:organizations`,
    ...userIds.flatMap((userId) => [
      `user:${userId}:organizations`,
      `user:${userId}:activeOrg`,
    ]),
  ];

  await Promise.all(keys.map((key) => redis.del(key)));
};

const getUserOrganizations = async (userId) => {
  // Includes organizations the user owns, even if the owner-membership
  // row is missing or has not been created in older database records.
  return prisma.$queryRaw`
    SELECT
      o.id,
      o.name,
      o.member_count,
      o.proj_count,
      CASE
        WHEN o."userId" = ${userId} THEN 'admin'
        ELSE om.role
      END AS role,
      o."createdAt"
    FROM org o
    LEFT JOIN org_member om
      ON om.org_id = o.id
      AND om.member_id = ${userId}
    WHERE
      o."userId" = ${userId}
      OR om.member_id = ${userId}
    ORDER BY o."createdAt" DESC;
  `;
};

/**
 * POST /orgs/add
 */
export const addOrganization = asyncHandler(async (req, res) => {
  const name = normalizeName(req.body?.name);
  const userId = req.user.id;
  const email = req.user.email;

  if (!email) {
    throw new AppError(
      "Authenticated user email is missing",
      401,
      "INVALID_AUTH_CONTEXT",
    );
  }

  // This is a helpful early check. A database unique constraint, if added,
  // is still needed to guarantee uniqueness under concurrent requests.
  const existing = await prisma.org.findFirst({
    where: {
      userId,
      name: { equals: name, mode: "insensitive" },
    },
    select: { id: true },
  });

  if (existing) {
    throw new AppError(
      "An organization with this name already exists",
      409,
      "ORG_NAME_EXISTS",
    );
  }

  // The organization and its owner membership must be created together.
  const org = await prisma.$transaction(async (tx) => {
    const createdOrg = await tx.org.create({
      data: {
        name,
        userId,
        member_count: 1,
        proj_count: 0,
      },
    });

    await tx.org_member.create({
      data: {
        org_id: createdOrg.id,
        member_id: userId,
        member_email: email,
        role: "admin",
      },
    });

    return createdOrg;
  });

  await Promise.all([
    redis.del(`user:${userId}:organizations`),
    redis.del(`user:${userId}:activeOrg`),
  ]);

  return res.status(201).json({ org });
});

/**
 * PATCH /orgs/update
 *
 * Only the organization owner/admin may change organization settings.
 */
export const updateOrganization = asyncHandler(async (req, res) => {
  const orgId = parseId(req.body?.org_id, "org_id");
  const name = normalizeName(req.body?.name);
  const userId = req.user.id;

  const access = await getOrgAccess(userId, orgId);
  requireOrgRole(access, "admin");

  const oldOrg = await prisma.org.findUnique({
    where: { id: orgId },
    select: { id: true, name: true },
  });

  if (!oldOrg) {
    throw new AppError("Organization not found", 404, "ORG_NOT_FOUND");
  }

  if (oldOrg.name === name) {
    return res.status(200).json({
      message: "Organization unchanged",
      org: oldOrg,
    });
  }

  const [updatedOrg, members] = await prisma.$transaction(async (tx) => {
    const updated = await tx.org.update({
      where: { id: orgId },
      data: { name },
      select: {
        id: true,
        name: true,
        member_count: true,
        proj_count: true,
      },
    });

    const orgMembers = await tx.org_member.findMany({
      where: { org_id: orgId },
      select: { member_id: true },
    });

    return [updated, orgMembers];
  });

  // AuditService.log handles its own failure. Do not falsely return a 500
  // after the organization update has successfully committed.
  await auditService.log({
    orgId,
    userId,
    action: "UPDATED",
    resourceType: "ORG",
    resourceId: orgId,
    oldValue: { name: oldOrg.name },
    newValue: { name },
    metadata: {
      diff: { name: { from: oldOrg.name, to: name } },
      ...meta(req),
    },
  });

  await Promise.all([
    invalidateOrgCaches(
      orgId,
      members.map((member) => member.member_id),
    ),
    bumpOrgDataVersion(orgId),
  ]);

  return res.status(200).json({
    message: "Organization updated successfully",
    org: updatedOrg,
  });
});

/**
 * DELETE /orgs/delete/:org_id
 *
 * Admin/owner deletes the organization.
 * Member leaves the organization.
 * Manager is denied unless your policy explicitly permits leaving.
 */
export const deleteOrganization = asyncHandler(async (req, res) => {
  const orgId = parseId(req.params.org_id, "org_id");
  const userId = req.user.id;
  const io = getIO();

  const access = await getOrgAccess(userId, orgId);

  if (access.role === "admin") {
    const [members, projects, tasks] = await Promise.all([
      prisma.org_member.findMany({
        where: { org_id: orgId },
        select: { id: true, member_id: true },
      }),
      prisma.project.findMany({
        where: { org_id: orgId },
        select: { id: true },
      }),
      prisma.task.findMany({
        where: { org_id: orgId },
        select: { id: true },
      }),
    ]);

    // Verify whether related records have onDelete: Cascade before
    // relying on deletion. Keep this operation atomic at the database.
    await prisma.$transaction(async (tx) => {
      await tx.auditLog.create({
        data: {
          orgId: null,
          userId,
          action: "DELETED",
          resourceType: "ORG",
          resourceId: String(orgId),
          metadata: {
            organizationName: access.org.name,
            reason: "Organization deleted by admin",
            ...meta(req),
          },
        },
      });

      await tx.org.delete({ where: { id: orgId } });
    });

    const cacheOperations = [
      bumpOrgDataVersion(orgId),
      bumpProjectListVersion(orgId),
      redis.del(`org:${orgId}:members`),
      redis.del(`org:${orgId}:stats`),
    ];

    for (const project of projects) {
      cacheOperations.push(
        bumpProjectVersion(project.id),
        redis.del(`managerData:${orgId}:${project.id}`),
        redis.del(`projectMembers:${project.id}:${orgId}`),
      );
    }

    for (const task of tasks) {
      cacheOperations.push(
        redis.del(`task:${task.id}`, `taskAssignees:${task.id}`),
      );
    }

    for (const member of members) {
      cacheOperations.push(
        redis.del(`user:${member.member_id}:organizations`),
        redis.del(`user:${member.member_id}:activeOrg`),
      );
    }

    await Promise.all(cacheOperations);

    io.to(`org_${orgId}`).emit("org deleted", { org_id: orgId });

    return res.status(200).json({
      message: "Organization deleted successfully",
    });
  }

  if (access.role !== "member") {
    throw new AppError(
      "Managers cannot delete organizations or leave through this action",
      403,
      "ORG_DELETE_FORBIDDEN",
    );
  }

  const [projectMemberships, taskAssignments] = await Promise.all([
    prisma.proj_member.findMany({
      where: { org_id: orgId, member_id: userId },
      select: { proj_id: true },
    }),
    prisma.task_assignee.findMany({
      where: { org_id: orgId, user_id: userId },
      select: { task_id: true },
    }),
  ]);

  const projectIds = projectMemberships.map(({ proj_id }) => proj_id);
  const taskIds = taskAssignments.map(({ task_id }) => task_id);

  await prisma.$transaction(async (tx) => {
    await Promise.all([
      tx.project.updateMany({
        where: { org_id: orgId, assigned_to: userId },
        data: { assigned_to: null },
      }),
      tx.proj_member.deleteMany({
        where: { org_id: orgId, member_id: userId },
      }),
      tx.task_assignee.deleteMany({
        where: { org_id: orgId, user_id: userId },
      }),
      tx.teaminvitation.updateMany({
        where: {
          org_id: orgId,
          receiver_id: userId,
          status: "pending",
        },
        data: { status: "rejected" },
      }),
      tx.User.updateMany({
        where: { id: userId, activeorg: orgId },
        data: { activeorg: null },
      }),
    ]);

    await tx.org_member.delete({
      where: {
        member_id_org_id: {
          member_id: userId,
          org_id: orgId,
        },
      },
    });

    await tx.org.update({
      where: { id: orgId },
      data: { member_count: { decrement: 1 } },
    });

    await tx.auditLog.create({
      data: {
        orgId,
        userId,
        action: "DELETED",
        resourceType: "MEMBER",
        resourceId: String(userId),
        metadata: {
          reason: "Member left organization",
          ...meta(req),
        },
      },
    });
  });

  await Promise.all([
    bumpOrgDataVersion(orgId),
    bumpProjectListVersion(orgId),
    ...projectIds.map((projectId) => bumpProjectVersion(projectId)),
    redis.del(`user:${userId}:organizations`),
    redis.del(`user:${userId}:activeOrg`),
  ]);

  // These rooms must match the exact room names your Socket.IO server uses.
  const roomsToLeave = [
    `org_${orgId}`,
    ...projectIds.map((projectId) => `project_${projectId}`),
    ...taskIds.map((taskId) => `task_${taskId}`),
  ];

  io.in(`user:${userId}`).socketsLeave(roomsToLeave);

  io.to(`org_${orgId}`).emit("member left", {
    data: {
      userId,
      email: req.user.email,
      updatedProjects: projectIds,
      updatedTasks: taskIds,
      orgId,
    },
  });

  return res.status(200).json({
    message: "You have left the organization",
  });
});

/**
 * GET /orgs
 */
export const DataOrganization = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const cacheKey = `user:${userId}:organizations`;

  const cached = await redis.get(cacheKey);

  if (cached) {
    return res.status(200).json(JSON.parse(cached));
  }

  const organizations = await getUserOrganizations(userId);

  await redis.set(cacheKey, JSON.stringify(organizations), "EX", 60);

  return res.status(200).json(organizations);
});

/**
 * GET /orgs/:id/members
 *
 * Only accessible to users with access to the specified organization.
 * This endpoint returns invitations; it does not return all memberships.
 */
export const DataOrganizationMembers = asyncHandler(async (req, res) => {
  const orgId = parseId(req.params.id, "org_id");
  await getOrgAccess(req.user.id, orgId);

  const cacheKey = `org:${orgId}:members`;
  const cached = await redis.get(cacheKey);

  if (cached) {
    return res.status(200).json(JSON.parse(cached));
  }

  const data = await prisma.teaminvitation.findMany({
    where: { org_id: orgId },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      status: true,
      createdAt: true,
      org_id: true,
      message: true,
      sender_id: true,
      receiver_id: true,
      receiver_email: true,
    },
  });

  await redis.set(cacheKey, JSON.stringify(data), "EX", 60);

  return res.status(200).json(data);
});

/**
 * PUT /orgs/activeorgs/:id
 *
 * An organization must belong to or be shared with the current user.
 */
export const updateactiveOrgs = asyncHandler(async (req, res) => {
  const orgId = parseId(req.params.id, "org_id");
  const userId = req.user.id;

  await getOrgAccess(userId, orgId);

  const data = await prisma.user.update({
    where: { id: userId },
    data: { activeorg: orgId },
    select: {
      activeorg: true,
    },
  });

  await redis.del(`user:${userId}:activeOrg`);

  return res.status(200).json({
    activeorg: data.activeorg,
  });
});

/**
 * GET /orgs/activeorgs
 */
export const getActiveOrgs = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const cacheKey = `user:${userId}:activeOrg`;

  const cached = await redis.get(cacheKey);

  if (cached) {
    return res.status(200).json(JSON.parse(cached));
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      activeorg: true,
      org: {
        select: {
          id: true,
          name: true,
          userId: true,
          member_count: true,
          proj_count: true,
          createdAt: true,
        },
      },
    },
  });

  if (!user) {
    throw new AppError("User not found", 404, "USER_NOT_FOUND");
  }

  let org = user.org;

  if (org) {
    // activeorg is a foreign key but does not itself prove org membership.
    await getOrgAccess(userId, org.id);
  } else {
    const organizations = await getUserOrganizations(userId);

    if (organizations.length === 0) {
      throw new AppError(
        "No organization found",
        404,
        "ORG_NOT_FOUND",
      );
    }

    org = {
      id: organizations[0].id,
      name: organizations[0].name,
      member_count: organizations[0].member_count,
      proj_count: organizations[0].proj_count,
      createdAt: organizations[0].createdAt,
      userId,
    };

    await prisma.user.update({
      where: { id: userId },
      data: { activeorg: org.id },
    });
  }

  org.role = org.userId === userId ? "admin" : "member";

  await redis.set(cacheKey, JSON.stringify(org), "EX", 60);

  return res.status(200).json(org);
});

/**
 * GET /orgs/stats/:id
 *
 * Authorization must happen before cache lookup.
 */
export const StatsData = asyncHandler(async (req, res) => {
  const orgId = parseId(req.params.id, "org_id");
  const userId = req.user.id;
  const startedAt = perfNow();
  const stages = {};

  await getOrgAccess(userId, orgId);

  const version = await getOrgDataVersion(orgId);
  const cacheKey = `stats:${userId}:${orgId}:v${version}`;

  let stageStartedAt = perfNow();
  const cached = await redis.get(cacheKey);
  stages.redisGetMs = elapsedMs(stageStartedAt);

  if (cached) {
    logPerformance({
      req,
      endpoint: "GET /orgs/stats/:id",
      statusCode: 200,
      startedAt,
      stages,
      extra: { cacheHit: true },
    });

    return res.status(200).json(JSON.parse(cached));
  }

  const [projectCounts, taskCounts] = await Promise.all([
    prisma.project.groupBy({
      by: ["status"],
      where: {
        org_id: orgId,
      },
      _count: { _all: true },
    }),
    prisma.task.groupBy({
      by: ["Status"],
      where: {
        org_id: orgId,
        OR: [
          { project: { org_id: orgId } },
          { assignees: { some: { org_id: orgId, user_id: userId } } },
        ],
      },
      _count: { _all: true },
    }),
  ]);

  const totalProjects = projectCounts.reduce(
    (sum, item) => sum + item._count._all,
    0,
  );

  const completedProjects = projectCounts
    .filter((item) => String(item.status).toLowerCase() === "done")
    .reduce((sum, item) => sum + item._count._all, 0);

  const totalTasks = taskCounts.reduce(
    (sum, item) => sum + item._count._all,
    0,
  );

  const result = {
    total_proj: totalProjects,
    completed_projects: completedProjects,
    my_task: totalTasks,
    overdue_task: 0,
  };

  stageStartedAt = perfNow();

  const overdueTaskCount = await prisma.task.count({
    where: {
      org_id: orgId,
      dueDate: { lt: new Date() },
      Status: { not: "done" },
      OR: [
        { project: { org_id: orgId } },
        { assignees: { some: { org_id: orgId, user_id: userId } } },
      ],
    },
  });

  result.overdue_task = overdueTaskCount;

  await redis.set(cacheKey, JSON.stringify(result), "EX", 30);
  stages.redisSetMs = elapsedMs(stageStartedAt);

  logPerformance({
    req,
    endpoint: "GET /orgs/stats/:id",
    statusCode: 200,
    startedAt,
    stages,
    extra: { cacheHit: false },
  });

  return res.status(200).json(result);
});

/**
 * GET /orgs/:orgId/tasks
 */
export const getOrgTasks = asyncHandler(async (req, res) => {
  const orgId = parseId(req.params.orgId, "org_id");
  const userId = req.user.id;

  // Do this BEFORE reading the cache.
  const access = await getOrgAccess(userId, orgId);

  const limit = Math.min(
    Math.max(parseId(req.query.limit || 20, "limit"), 1),
    100,
  );

  const cursor = req.query.cursor
    ? parseId(req.query.cursor, "cursor")
    : null;

  const search =
    typeof req.query.search === "string" ? req.query.search.trim() : "";

  const status =
    typeof req.query.status === "string" ? req.query.status.trim() : "";

  const priority =
    typeof req.query.priority === "string" ? req.query.priority.trim() : "";

  const due =
    typeof req.query.due === "string" ? req.query.due.trim() : "";

  const version = await getOrgDataVersion(orgId);

  const cacheKey = [
    "orgTasks",
    orgId,
    `v${version}`,
    userId,
    cursor || 0,
    limit,
    search,
    status,
    priority,
    due,
  ].join(":");

  const cached = await redis.get(cacheKey);

  if (cached) {
    return res.status(200).json(JSON.parse(cached));
  }

  let where = { org_id: orgId };

  // Only admins/owners see all organization tasks.
  // Managers see tasks in projects where they are managers and tasks assigned
  // to them. Members see tasks assigned to them.
  if (access.role !== "admin") {
    const projectMemberships = await prisma.proj_member.findMany({
      where: {
        org_id: orgId,
        member_id: userId,
        role: "manager",
      },
      select: { proj_id: true },
    });

    const managedProjectIds = projectMemberships.map(
      (project) => project.proj_id,
    );

    where = {
      ...where,
      OR: [
        ...(access.role === "manager" && managedProjectIds.length
          ? [{ project_id: { in: managedProjectIds } }]
          : []),
        { assignees: { some: { user_id: userId, org_id: orgId } } },
      ],
    };
  }

  const extraFilters = [];

  if (search) {
    extraFilters.push({
      OR: [
        { name: { contains: search, mode: "insensitive" } },
        { Description: { contains: search, mode: "insensitive" } },
      ],
    });
  }

  if (status) extraFilters.push({ Status: status });
  if (priority) extraFilters.push({ priority });

  const now = new Date();

  if (due === "overdue") {
    extraFilters.push(
      { dueDate: { lt: now } },
      { Status: { not: "done" } },
    );
  } else if (due === "today" || due === "week") {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);

    const end = new Date(start);

    if (due === "today") {
      end.setHours(23, 59, 59, 999);
    } else {
      end.setDate(end.getDate() + 7);
    }

    extraFilters.push({
      dueDate: {
        gte: start,
        lte: end,
      },
    });
  } else if (due) {
    throw new AppError(
      "Invalid due filter",
      400,
      "INVALID_DUE_FILTER",
    );
  }

  if (extraFilters.length) {
    where = { AND: [where, ...extraFilters] };
  }

  const [tasks, total] = await Promise.all([
    prisma.task.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true,
        name: true,
        Description: true,
        Status: true,
        priority: true,
        dueDate: true,
        createdAt: true,
        project: {
          select: { id: true, name: true },
        },
        _count: {
          select: { assignees: true },
        },
      },
    }),
    prisma.task.count({ where }),
  ]);

  const hasNext = tasks.length > limit;
  const page = hasNext ? tasks.slice(0, limit) : tasks;

  const result = {
    formattedTasks: page.map((task) => ({
      id: task.id,
      name: task.name,
      Description: task.Description,
      Status: task.Status,
      priority: task.priority,
      dueDate: task.dueDate,
      createdAt: task.createdAt,
      project: task.project,
      assigneeCount: task._count.assignees,
    })),
    nextCursor: hasNext ? page[page.length - 1]?.id ?? null : null,
    total,
  };

  await redis.set(cacheKey, JSON.stringify(result), "EX", 60);

  return res.status(200).json(result);
});