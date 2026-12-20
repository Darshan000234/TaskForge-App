// Backend/src/controllers/ProjController.js

import prisma from "../config/prisma.js";
import { getIO } from "../utils/socket.js";
import { userSockets } from "../utils/userSockets.js";
import { auditService } from "../services/audit.service.js";
import { diffObjects } from "../utils/diff.js";
import { redis } from "../config/redis.js";
import {
  getProjectListVersion,
  bumpOrgDataVersion,
  bumpProjectListVersion,
  getProjectVersion,
  bumpProjectVersion,
} from "../utils/cacheVersion.js";
import { AppError } from "../utils/AppError.js";
import { asyncHandler } from "../middlewares/asyncHandler.js";
import {
  getOrganizationAccess,
  getProjectAccess,
} from "../middlewares/RBACMiddleware.js";

const ACTION = {
  CREATED: "CREATED",
  UPDATED: "UPDATED",
  DELETED: "DELETED",
  ASSIGNED: "ASSIGNED",
};

const RESOURCE = {
  PROJECT: "PROJECT",
};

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

const parseLimit = (value, defaultValue = 12, max = 50) => {
  if (value === undefined || value === "") {
    return defaultValue;
  }

  const limit = Number(value);

  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new AppError("Invalid limit", 400, "INVALID_LIMIT");
  }

  return Math.min(limit, max);
};

const normalizeEmail = (value) =>
  typeof value === "string" ? value.trim().toLowerCase() : "";

const normalizeRole = (role) =>
  String(role || "").trim().toLowerCase();

const requireProjectRole = (access, requiredRole) => {
  const allowed =
    access.role === "admin" ||
    access.role === requiredRole ||
    (requiredRole === "member" &&
      ["manager", "member"].includes(access.role));

  if (!allowed) {
    throw new AppError(
      "You do not have permission to perform this action",
      403,
      "INSUFFICIENT_PROJECT_ROLE",
    );
  }
};

const getAuthorizedProject = async (req, projectId) => {
  // Reuse the role context already loaded by ProjectRole middleware.
  // When called outside that route, authorize here as well.
  if (req.projectAccess?.projectId === projectId) {
    return req.projectAccess;
  }

  return getProjectAccess(req.user.id, projectId);
};

const getAuthorizedOrganization = async (req, orgId) => {
  if (req.orgAccess?.orgId === orgId) {
    return req.orgAccess;
  }

  return getOrganizationAccess(req.user.id, orgId);
};

const invalidateProjectCaches = async ({
  orgId,
  projectId,
  memberIds = [],
  taskIds = [],
}) => {
  const operations = [
    bumpOrgDataVersion(orgId),
    bumpProjectListVersion(orgId),
    bumpProjectVersion(projectId),
    redis.del(`projectMembers:${projectId}:${orgId}`),
    redis.del(`managerData:${orgId}:${projectId}`),
  ];

  for (const memberId of memberIds) {
    operations.push(redis.del(`projectRole:${projectId}:${memberId}`));
  }

  for (const taskId of taskIds) {
    operations.push(
      redis.del(`task:${taskId}`),
      redis.del(`taskAssignees:${taskId}`),
      redis.del(`task:${taskId}:messages`),
    );
  }

  await Promise.all(operations);
};

const validateProjectInput = (input, { partial = false } = {}) => {
  const data = {};

  if (!partial || input.name !== undefined) {
    if (typeof input.name !== "string" || !input.name.trim()) {
      throw new AppError("Project name is required", 400, "INVALID_PROJECT_NAME");
    }

    if (input.name.trim().length > 150) {
      throw new AppError(
        "Project name is too long",
        400,
        "INVALID_PROJECT_NAME",
      );
    }

    data.name = input.name.trim();
  }

  if (!partial || input.Description !== undefined) {
    if (
      typeof input.Description !== "string" ||
      !input.Description.trim()
    ) {
      throw new AppError(
        "Project description is required",
        400,
        "INVALID_PROJECT_DESCRIPTION",
      );
    }

    data.Description = input.Description.trim();
  }

  if (!partial || input.endDate !== undefined) {
    const endDate = new Date(input.endDate);

    if (!input.endDate || Number.isNaN(endDate.getTime())) {
      throw new AppError("Invalid end date", 400, "INVALID_END_DATE");
    }

    data.endDate = endDate;
  }

  if (!partial || input.status !== undefined) {
    if (
      typeof input.status !== "string" ||
      !input.status.trim()
    ) {
      throw new AppError("Project status is required", 400, "INVALID_STATUS");
    }

    data.status = input.status.trim();
  }

  if (!partial || input.priority !== undefined) {
    if (
      typeof input.priority !== "string" ||
      !input.priority.trim()
    ) {
      throw new AppError(
        "Project priority is required",
        400,
        "INVALID_PRIORITY",
      );
    }

    data.priority = input.priority.trim();
  }

  return data;
};

/**
 * GET /orgs/proj/data/:orgId
 *
 * Admin/owner: all projects in the organization.
 * Other roles: only projects they are members of.
 *
 * Authorize before cache access because cached data must not bypass RBAC.
 */
export const projData = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const orgId = parseId(req.params.orgId, "org_id");

  const access = await getAuthorizedOrganization(req, orgId);

  const limit = parseLimit(req.query.limit, 12, 50);
  const cursor = req.query.cursor
    ? parseId(req.query.cursor, "cursor")
    : null;

  const search =
    typeof req.query.search === "string"
      ? req.query.search.trim()
      : "";

  const status =
    typeof req.query.status === "string" ? req.query.status : "";

  const priority =
    typeof req.query.priority === "string" ? req.query.priority : "";

  const projectWhere = {
    org_id: orgId,
    ...(search && {
      name: {
        contains: search,
        mode: "insensitive",
      },
    }),
    ...(status && status !== "all" && { status }),
    ...(priority && priority !== "all" && { priority }),
    ...(
      access.role !== "admin"
        ? { members: { some: { member_id: userId } } }
        : {}
    ),
  };

  const version = await getProjectListVersion(orgId);
  const cacheKey = [
    "projectList",
    orgId,
    `v${version}`,
    userId,
    cursor ?? 0,
    limit,
    search,
    status,
    priority,
  ].join(":");

  const cached = await redis.get(cacheKey);

  if (cached) {
    return res.status(200).json(JSON.parse(cached));
  }

  const [projects, total] = await Promise.all([
    prisma.project.findMany({
      where: projectWhere,
      take: limit + 1,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      orderBy: { id: "asc" },
      select: {
        id: true,
        name: true,
        org_id: true,
        Description: true,
        status: true,
        priority: true,
        endDate: true,
        createdAt: true,
        assigned_to: true,
        member: {
          select: { email: true },
        },
      },
    }),
    prisma.project.count({ where: projectWhere }),
  ]);

  const hasMore = projects.length > limit;
  const page = hasMore ? projects.slice(0, limit) : projects;

  const result = {
    result: page.map((project) => ({
      ...project,
      email: project.member?.email ?? null,
      member: undefined,
    })),
    nextCursor: hasMore ? page[page.length - 1]?.id ?? null : null,
    hasMore,
    total,
  };

  await redis.set(cacheKey, JSON.stringify(result), "EX", 60);

  return res.status(200).json(result);
});

/**
 * GET /orgs/proj/one/:id
 */
export const OneProjData = asyncHandler(async (req, res) => {
  const projectId = parseId(req.params.id, "project ID");
  const access = await getAuthorizedProject(req, projectId);

  const version = await getProjectVersion(projectId);
  const cacheKey = `project:${projectId}:v${version}:user:${req.user.id}`;

  const cached = await redis.get(cacheKey);

  if (cached) {
    return res.status(200).json(JSON.parse(cached));
  }

  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      id: true,
      name: true,
      org_id: true,
      Description: true,
      status: true,
      priority: true,
      endDate: true,
      createdAt: true,
      last_update: true,
      assigned_to: true,
      member: {
        select: { email: true },
      },
    },
  });

  if (!project) {
    throw new AppError("Project not found", 404, "PROJECT_NOT_FOUND");
  }

  const data = {
    ...project,
    email: project.member?.email ?? null,
    member: undefined,
    org: {
      role: access.role,
      isOwner: access.isOwner,
    },
  };

  const result = { data };

  await redis.set(cacheKey, JSON.stringify(result), "EX", 60);

  return res.status(200).json(result);
});

/**
 * POST /orgs/proj
 *
 * Only an organization owner/admin may create a project.
 * Creation, manager membership, creator membership, and project count
 * are committed together.
 */
export const addProject = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const orgId = parseId(req.body?.org_id, "org_id");
  const input = req.body?.proj;

  if (!input || typeof input !== "object") {
    throw new AppError("Project data is required", 400, "PROJECT_DATA_REQUIRED");
  }

  const access = await getAuthorizedOrganization(req, orgId);
  requireProjectRole(
    { role: access.role },
    "admin",
  );

  const managerEmail = normalizeEmail(input.managerEmail);

  if (!managerEmail) {
    throw new AppError(
      "Manager email is required",
      400,
      "MANAGER_EMAIL_REQUIRED",
    );
  }

  const projectData = validateProjectInput(input);

  const [manager, organization] = await Promise.all([
    prisma.user.findUnique({
      where: { email: managerEmail },
      select: {
        id: true,
        name: true,
        email: true,
      },
    }),
    prisma.org.findUnique({
      where: { id: orgId },
      select: { id: true, userId: true },
    }),
  ]);

  if (!manager) {
    throw new AppError("Manager not found", 404, "MANAGER_NOT_FOUND");
  }

  if (!organization) {
    throw new AppError("Organization not found", 404, "ORG_NOT_FOUND");
  }

  const managerMembership =
    manager.id === organization.userId
      ? null
      : await prisma.org_member.findUnique({
          where: {
            member_id_org_id: {
              member_id: manager.id,
              org_id: orgId,
            },
          },
          select: { id: true },
        });

  if (manager.id !== organization.userId && !managerMembership) {
    throw new AppError(
      "The selected manager must be a member of the organization",
      400,
      "MANAGER_NOT_IN_ORG",
    );
  }

  const project = await prisma.$transaction(async (tx) => {
    const created = await tx.project.create({
      data: {
        ...projectData,
        org_id: orgId,
        assigned_to: manager.id,
      },
    });

    // Avoid duplicate (proj_id, member_id) records if creator is also manager.
    if (manager.id === userId) {
      await tx.proj_member.create({
        data: {
          proj_id: created.id,
          org_id: orgId,
          member_id: userId,
          role: "admin",
        },
      });
    } else {
      await tx.proj_member.create({
        data: {
          proj_id: created.id,
          org_id: orgId,
          member_id: manager.id,
          role: "manager",
        },
      });

      await tx.proj_member.create({
        data: {
          proj_id: created.id,
          org_id: orgId,
          member_id: userId,
          role: "admin",
        },
      });
    }

    await tx.org.update({
      where: { id: orgId },
      data: { proj_count: { increment: 1 } },
    });

    return created;
  });

  const result = {
    ...project,
    email: manager.email,
  };

  await Promise.all([
    bumpOrgDataVersion(orgId),
    bumpProjectListVersion(orgId),
    auditService.log({
      orgId,
      proj_id: project.id,
      userId,
      action: ACTION.CREATED,
      resourceType: RESOURCE.PROJECT,
      resourceId: project.id,
      newValue: {
        name: project.name,
        status: project.status,
        priority: project.priority,
        endDate: project.endDate,
        assignedTo: manager.email,
      },
      metadata: meta(req),
    }),
  ]);

  getIO().to(`org_${orgId}`).emit("project_created", { project: result });

  return res.status(201).json({ project: result });
});

/**
 * PATCH /orgs/proj/:id/reassign
 *
 * A project admin or organization owner/admin only.
 * Managers cannot reassign projects.
 */
export const reassignProject = asyncHandler(async (req, res) => {
  const projectId = parseId(req.params.id, "project ID");
  const userId = req.user.id;
  const email = normalizeEmail(req.body?.email);

  if (!email) {
    throw new AppError("Manager email is required", 400, "INVALID_EMAIL");
  }

  const [project, nextManager] = await Promise.all([
    prisma.project.findUnique({
      where: { id: projectId },
      select: {
        id: true,
        org_id: true,
        name: true,
        assigned_to: true,
      },
    }),
    prisma.user.findUnique({
      where: { email },
      select: { id: true, name: true, email: true },
    }),
  ]);

  if (!project) {
    throw new AppError("Project not found", 404, "PROJECT_NOT_FOUND");
  }

  const access = await getAuthorizedProject(req, projectId);
  requireProjectRole(access, "admin");

  if (!nextManager) {
    throw new AppError("User not found", 404, "USER_NOT_FOUND");
  }

  const [organization, nextOrgMembership, nextProjectMembership, previousManager] =
    await Promise.all([
      prisma.org.findUnique({
        where: { id: project.org_id },
        select: { userId: true },
      }),
      prisma.org_member.findUnique({
        where: {
          member_id_org_id: {
            member_id: nextManager.id,
            org_id: project.org_id,
          },
        },
        select: { id: true },
      }),
      prisma.proj_member.findUnique({
        where: {
          proj_id_member_id: {
            proj_id: projectId,
            member_id: nextManager.id,
          },
        },
        select: { id: true, role: true },
      }),
      project.assigned_to
        ? prisma.user.findUnique({
            where: { id: project.assigned_to },
            select: { id: true, name: true, email: true },
          })
        : Promise.resolve(null),
    ]);

  if (
    nextManager.id !== organization?.userId &&
    !nextOrgMembership
  ) {
    throw new AppError(
      "The selected manager must be a member of this organization",
      400,
      "MANAGER_NOT_IN_ORG",
    );
  }

  if (project.assigned_to === nextManager.id) {
    return res.status(200).json({
      message: "This user is already the project manager",
    });
  }

  const previousProjectMembership = project.assigned_to
    ? await prisma.proj_member.findUnique({
        where: {
          proj_id_member_id: {
            proj_id: projectId,
            member_id: project.assigned_to,
          },
        },
        select: { role: true },
      })
    : null;

  const updatedProject = await prisma.$transaction(async (tx) => {
    // Preserve the previous manager's project membership, but downgrade
    // their role from manager to member if they were only a manager.
    if (
      project.assigned_to &&
      previousProjectMembership?.role === "manager"
    ) {
      await tx.proj_member.update({
        where: {
          proj_id_member_id: {
            proj_id: projectId,
            member_id: project.assigned_to,
          },
        },
        data: { role: "member" },
      });
    }

    await tx.proj_member.upsert({
      where: {
        proj_id_member_id: {
          proj_id: projectId,
          member_id: nextManager.id,
        },
      },
      create: {
        proj_id: projectId,
        org_id: project.org_id,
        member_id: nextManager.id,
        role: "manager",
      },
      // Never downgrade a project admin just because they're now assigned.
      update: {
        role: nextProjectMembership?.role === "admin"
          ? "admin"
          : "manager",
      },
    });

    return tx.project.update({
      where: { id: projectId },
      data: {
        assigned_to: nextManager.id,
        last_update: new Date(),
      },
    });
  });

  const result = {
    ...updatedProject,
    email: nextManager.email,
  };

  await invalidateProjectCaches({
    orgId: project.org_id,
    projectId,
    memberIds: [
      userId,
      nextManager.id,
      ...(project.assigned_to ? [project.assigned_to] : []),
    ],
  });

  await auditService.log({
    orgId: project.org_id,
    proj_id: projectId,
    userId,
    action: ACTION.ASSIGNED,
    resourceType: RESOURCE.PROJECT,
    resourceId: projectId,
    oldValue: {
      assignedTo: previousManager
        ? {
            id: previousManager.id,
            name: previousManager.name,
            email: previousManager.email,
          }
        : null,
    },
    newValue: {
      assignedTo: {
        id: nextManager.id,
        name: nextManager.name,
        email: nextManager.email,
      },
    },
    metadata: {
      diff: {
        assignedTo: {
          from: previousManager?.email ?? null,
          to: nextManager.email,
        },
      },
      ...meta(req),
    },
  });

  const io = getIO();

  io.to(`project_${projectId}`).emit("project_Update", { proj: result });
  io.to(`org_${project.org_id}`).emit("project_Update", { proj: result });

  return res.status(200).json({
    message: "Project manager reassigned successfully",
    proj: result,
  });
});

/**
 * PUT /orgs/proj/update
 *
 * Managers may update project details, but cannot reassign the project,
 * change its organization, or edit membership through this endpoint.
 */
export const UpdateProject = asyncHandler(async (req, res) => {
  const input = req.body?.proj;

  if (!input || typeof input !== "object") {
    throw new AppError("Project data is required", 400, "PROJECT_DATA_REQUIRED");
  }

  const projectId = parseId(input.id, "project ID");
  const access = await getAuthorizedProject(req, projectId);
  requireProjectRole(access, "manager");

  const oldProject = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      id: true,
      name: true,
      Description: true,
      endDate: true,
      status: true,
      priority: true,
      org_id: true,
    },
  });

  if (!oldProject) {
    throw new AppError("Project not found", 404, "PROJECT_NOT_FOUND");
  }

  // Whitelist editable project fields. No assigned_to, org_id, or membership.
  const updateData = validateProjectInput(input, { partial: true });

  if (Object.keys(updateData).length === 0) {
    throw new AppError(
      "No valid project fields provided",
      400,
      "NO_UPDATE_FIELDS",
    );
  }

  const project = await prisma.project.update({
    where: { id: projectId },
    data: {
      ...updateData,
      last_update: new Date(),
    },
  });

  const diff = diffObjects(oldProject, project, ["id", "org_id"]);

  await Promise.all([
    bumpOrgDataVersion(oldProject.org_id),
    bumpProjectListVersion(oldProject.org_id),
    bumpProjectVersion(projectId),
    auditService.log({
      orgId: oldProject.org_id,
      proj_id: projectId,
      userId: req.user.id,
      action: ACTION.UPDATED,
      resourceType: RESOURCE.PROJECT,
      resourceId: projectId,
      oldValue: {
        name: oldProject.name,
        Description: oldProject.Description,
        endDate: oldProject.endDate,
        status: oldProject.status,
        priority: oldProject.priority,
      },
      newValue: {
        name: project.name,
        Description: project.Description,
        endDate: project.endDate,
        status: project.status,
        priority: project.priority,
      },
      metadata: { diff, ...meta(req) },
    }),
  ]);

  getIO().to(`project_${projectId}`).emit("project_Update", { proj: project });
  getIO().to(`org_${oldProject.org_id}`).emit("project_Update", { proj: project });

  return res.status(200).json({ data: project });
});

/**
 * GET /orgs/proj/members/:id/:org_id
 *
 * Returns accepted organization invitations for users not already assigned
 * to this project. Authorization is checked against the real project.
 */
export const getMember = asyncHandler(async (req, res) => {
  const projectId = parseId(req.params.id, "project ID");
  const orgId = parseId(req.params.org_id, "org_id");

  const access = await getAuthorizedProject(req, projectId);
  requireProjectRole(access, "admin");

  if (access.orgId !== orgId) {
    throw new AppError(
      "Project does not belong to this organization",
      400,
      "PROJECT_ORG_MISMATCH",
    );
  }

  const cacheKey = `projectMembers:${projectId}:${orgId}`;
  const cached = await redis.get(cacheKey);

  if (cached) {
    return res.status(200).json(JSON.parse(cached));
  }

  const [project, existingMemberships] = await Promise.all([
    prisma.project.findUnique({
      where: { id: projectId },
      select: { assigned_to: true },
    }),
    prisma.proj_member.findMany({
      where: { proj_id: projectId },
      select: { member_id: true },
    }),
  ]);

  if (!project) {
    throw new AppError("Project not found", 404, "PROJECT_NOT_FOUND");
  }

  const excludedIds = new Set(existingMemberships.map((item) => item.member_id));

  if (project.assigned_to) {
    excludedIds.add(project.assigned_to);
  }

  const data = await prisma.teaminvitation.findMany({
    where: {
      org_id: orgId,
      status: "accepted",
      ...(excludedIds.size > 0
        ? { receiver_id: { notIn: [...excludedIds] } }
        : {}),
    },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      receiver_id: true,
      receiver_email: true,
      status: true,
      createdAt: true,
    },
  });

  const result = { data };

  await redis.set(cacheKey, JSON.stringify(result), "EX", 60);

  return res.status(200).json(result);
});

/**
 * DELETE /orgs/proj/:id
 *
 * Only an administrator may delete a project.
 */
export const projectDelete = asyncHandler(async (req, res) => {
  const projectId = parseId(req.params.id, "project ID");
  const userId = req.user.id;

  const access = await getAuthorizedProject(req, projectId);
  requireProjectRole(access, "admin");

  const [project, tasks, members, assignments] = await Promise.all([
    prisma.project.findUnique({
      where: { id: projectId },
      select: {
        id: true,
        name: true,
        status: true,
        priority: true,
        org_id: true,
        assigned_to: true,
      },
    }),
    prisma.task.findMany({
      where: { project_id: projectId },
      select: { id: true },
    }),
    prisma.proj_member.findMany({
      where: { proj_id: projectId },
      select: { member_id: true },
    }),
    prisma.task_assignee.findMany({
      where: { proj_id: projectId },
      select: { user_id: true, task_id: true },
    }),
  ]);

  if (!project) {
    throw new AppError("Project not found", 404, "PROJECT_NOT_FOUND");
  }

  const taskIds = tasks.map((task) => task.id);
  const memberIds = [
    ...new Set([
      ...members.map((member) => member.member_id),
      ...assignments.map((assignment) => assignment.user_id),
      ...(project.assigned_to ? [project.assigned_to] : []),
    ]),
  ];

  // Audit and delete are committed together. AuditLog.proj_id is indexed
  // but is not a Prisma relation, so the log survives project deletion.
  await prisma.$transaction(async (tx) => {
    await tx.auditLog.create({
      data: {
        orgId: project.org_id,
        proj_id: projectId,
        userId,
        action: ACTION.DELETED,
        resourceType: RESOURCE.PROJECT,
        resourceId: String(projectId),
        oldValue: {
          name: project.name,
          status: project.status,
          priority: project.priority,
        },
        metadata: meta(req),
      },
    });

    await tx.project.delete({
      where: { id: projectId },
    });

    await tx.org.update({
      where: { id: project.org_id },
      data: { proj_count: { decrement: 1 } },
    });
  });

  await invalidateProjectCaches({
    orgId: project.org_id,
    projectId,
    memberIds,
    taskIds,
  });

  const io = getIO();

  io.to(`project_${projectId}`).emit("project_deleted", { id: projectId });
  io.to(`org_${project.org_id}`).emit("project_deleted", { id: projectId });

  // Remove deleted-project rooms from sockets that joined them.
  for (const memberId of memberIds) {
    const socketData = userSockets.get(memberId);
    if (!socketData) continue;

    for (const socketId of socketData.sockets) {
      const socket = io.sockets.sockets.get(socketId);
      if (!socket) continue;

      socket.leave(`project_${projectId}`);

      for (const taskId of taskIds) {
        socket.leave(`task_${taskId}`);
      }
    }

    socketData.projects.delete(projectId);

    for (const taskId of taskIds) {
      socketData.tasks.delete(taskId);
    }
  }

  return res.status(200).json({
    message: "Project deleted successfully",
  });
});

/**
 * GET /orgs/proj/user/:id
 *
 * Returns the current user's role in the requested project.
 */
export const userData = asyncHandler(async (req, res) => {
  const projectId = parseId(req.params.id, "project ID");
  const userId = req.user.id;
  const access = await getAuthorizedProject(req, projectId);

  const cacheKey = `projectRole:${projectId}:${userId}`;
  const cached = await redis.get(cacheKey);

  if (cached) {
    return res.status(200).json(JSON.parse(cached));
  }

  const membership = await prisma.proj_member.findUnique({
    where: {
      proj_id_member_id: {
        proj_id: projectId,
        member_id: userId,
      },
    },
    select: {
      id: true,
      proj_id: true,
      org_id: true,
      member_id: true,
      role: true,
    },
  });

  const result = membership ?? {
    proj_id: projectId,
    org_id: access.orgId,
    member_id: userId,
    role: access.role,
  };

  await redis.set(cacheKey, JSON.stringify(result), "EX", 60);

  return res.status(200).json(result);
});

/**
 * GET /orgs/proj/ManagerData/:proj_id/:org_id
 *
 * Candidate organization members who are not yet project members.
 * The route should use ProjectRole("admin").
 */
export const ManagerData = asyncHandler(async (req, res) => {
  const projectId = parseId(req.params.proj_id, "project ID");
  const orgId = parseId(req.params.org_id, "org_id");

  const access = await getAuthorizedProject(req, projectId);
  requireProjectRole(access, "admin");

  if (access.orgId !== orgId) {
    throw new AppError(
      "Project does not belong to this organization",
      400,
      "PROJECT_ORG_MISMATCH",
    );
  }

  const cacheKey = `managerData:${orgId}:${projectId}`;
  const cached = await redis.get(cacheKey);

  if (cached) {
    return res.status(200).json(JSON.parse(cached));
  }

  const projectMembers = await prisma.proj_member.findMany({
    where: { proj_id: projectId },
    select: { member_id: true },
  });

  const excludedIds = projectMembers.map((item) => item.member_id);

  const data = await prisma.org_member.findMany({
    where: {
      org_id: orgId,
      ...(excludedIds.length
        ? { member_id: { notIn: excludedIds } }
        : {}),
    },
    select: {
      member_id: true,
      role: true,
      user: {
        select: {
          id: true,
          name: true,
          email: true,
        },
      },
    },
    orderBy: { member_id: "asc" },
  });

  const result = { data };

  await redis.set(cacheKey, JSON.stringify(result), "EX", 60);

  return res.status(200).json(result);
});