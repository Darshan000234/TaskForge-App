// Backend/src/controllers/TeamController.js

import prisma from "../config/prisma.js";
import { getIO } from "../utils/socket.js";
import { userSockets } from "../utils/userSockets.js";
import { auditService } from "../services/audit.service.js";
import { redis } from "../config/redis.js";
import {
  bumpOrgDataVersion,
  bumpProjectListVersion,
} from "../utils/cacheVersion.js";
import { getProjectAccess } from "../middlewares/RBACMiddleware.js";
import { AppError } from "../utils/AppError.js";
import { asyncHandler } from "../middlewares/asyncHandler.js";

const ACTION = {
  DELETED: "DELETED",
  UNASSIGNED: "UNASSIGNED",
};

const RESOURCE = {
  TASK: "TASK",
  MEMBER: "MEMBER",
};

const meta = (req) => ({
  ip: req.ip,
  userAgent: req.headers["user-agent"] ?? null,
});

const parseId = (value, label = "ID") => {
  const id = Number(value);

  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new AppError(`Invalid ${label}`, 400, "INVALID_ID");
  }

  return id;
};

const authorizeProject = async (req, projectId) => {
  if (req.projectAccess?.projectId === projectId) {
    return req.projectAccess;
  }

  return getProjectAccess(req.user.id, projectId);
};

const requireManagerOrAdmin = (role) => {
  if (!["admin", "manager"].includes(String(role).toLowerCase())) {
    throw new AppError("Forbidden", 403, "INSUFFICIENT_PROJECT_ROLE");
  }
};

const removeUserFromProjectRooms = async (
  memberId,
  projectId,
  taskIds = [],
) => {
  const userData = userSockets.get(memberId);
  if (!userData) return;

  const io = getIO();

  for (const socketId of userData.sockets) {
    const socket = io.sockets.sockets.get(socketId);
    if (!socket) continue;

    await Promise.resolve(socket.leave(`project_${projectId}`));
    socket.data.joined?.projects?.delete(projectId);

    for (const taskId of taskIds) {
      await Promise.resolve(socket.leave(`task_${taskId}`));
      socket.data.joined?.tasks?.delete(taskId);
    }
  }

  userData.projects.delete(projectId);

  for (const taskId of taskIds) {
    userData.tasks.delete(taskId);
  }
};

const invalidateTeamCaches = async ({
  projectId,
  orgId,
  memberId,
  taskIds = [],
}) => {
  const operations = [
    bumpOrgDataVersion(orgId),
    bumpProjectListVersion(orgId),
    redis.del(`memberTasks:${projectId}:${memberId}`),
  ];

  // These keys are resource-specific; versioned list/stat caches become stale
  // through bumpOrgDataVersion.
  for (const taskId of taskIds) {
    operations.push(
      redis.del(`task:${taskId}`, `taskAssignees:${taskId}`),
    );
  }

  await Promise.all(operations);
};

const getTaskForRoomUpdate = async (taskId) =>
  prisma.task.findUnique({
    where: { id: taskId },
    select: {
      id: true,
      name: true,
      Description: true,
      Status: true,
      priority: true,
      dueDate: true,
      project_id: true,
      org_id: true,
      assignees: {
        select: {
          user: {
            select: { id: true, name: true, email: true },
          },
        },
      },
      project: { select: { name: true } },
    },
  });

const emitMemberRemoval = (projectId, memberId, taskIds = []) => {
  const io = getIO();

  io.to(`project_${projectId}`).emit("Member Deleted", {
    id: memberId,
  });

  for (const taskId of taskIds) {
    io.to(`task_${taskId}`).emit("updateTask", { taskId });
  }
};

const removeUserFromTaskRooms = (memberId, taskIds) => {
  const io = getIO();
  const socketData = userSockets.get(memberId);

  if (!socketData?.sockets) return;

  for (const socketId of socketData.sockets) {
    const socket = io.sockets.sockets.get(socketId);

    if (!socket) continue;

    for (const taskId of taskIds) {
      socket.leave(`task_${taskId}`);
    }
  }

  for (const taskId of taskIds) {
    socketData.tasks?.delete(taskId);
  }
};

/**
 * GET /ProjectTeam/:id
 * Paginated list of project members, excluding admin and manager roles.
 */
export const TeamData = asyncHandler(async (req, res) => {
  const projectId = parseId(req.params.id, "project ID");
  await authorizeProject(req, projectId);

  const requestedLimit =
    req.query.limit === undefined ? 10 : Number(req.query.limit);

  if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) {
    throw new AppError("Invalid limit", 400, "INVALID_LIMIT");
  }

  const limit = Math.min(requestedLimit, 50);
  const cursor = req.query.cursor
    ? parseId(req.query.cursor, "cursor")
    : null;
  const search =
    typeof req.query.search === "string" ? req.query.search.trim() : "";

  const members = await prisma.proj_member.findMany({
    where: {
      proj_id: projectId,
      role: { notIn: ["admin", "manager"] },
      ...(search && {
        member: {
          OR: [
            { name: { contains: search, mode: "insensitive" } },
            { email: { contains: search, mode: "insensitive" } },
          ],
        },
      }),
    },
    take: limit + 1,
    ...(cursor && {
      skip: 1,
      cursor: {
        proj_id_member_id: {
          proj_id: projectId,
          member_id: cursor,
        },
      },
    }),
    orderBy: { member_id: "asc" },
    select: {
      member_id: true,
      role: true,
      member: {
        select: {
          id: true,
          name: true,
          email: true,
          _count: {
            select: {
              task_assignee: {
                where: { proj_id: projectId },
              },
            },
          },
        },
      },
    },
  });

  const hasMore = members.length > limit;
  const page = hasMore ? members.slice(0, limit) : members;

  return res.status(200).json({
    result: page.map((item) => ({
      id: item.member.id,
      name: item.member.name,
      memberId: item.member_id,
      email: item.member.email,
      role: item.role,
      taskCount: item.member._count.task_assignee,
    })),
    nextCursor: hasMore ? page[page.length - 1].member_id : null,
    hasMore,
  });
});

/**
 * POST /ProjectTeam/:id/delete
 * Remove a member from a project and remove their task assignments in that
 * project, in a single transaction.
 */
export const DeleteMember = asyncHandler(async (req, res) => {
  const projectId = parseId(req.params.id, "project ID");
  const memberId = parseId(req.body?.user_id, "user ID");
  const actorId = req.user.id;

  const access = await authorizeProject(req, projectId);
  requireManagerOrAdmin(access.role);

  if (memberId === actorId) {
    throw new AppError(
      "You cannot remove yourself through this endpoint",
      400,
      "CANNOT_REMOVE_SELF",
    );
  }

  const [project, removedUser] = await Promise.all([
    prisma.project.findUnique({
      where: { id: projectId },
      select: {
        id: true,
        org_id: true,
        assigned_to: true,
      },
    }),
    prisma.proj_member.findUnique({
      where: {
        proj_id_member_id: {
          proj_id: projectId,
          member_id: memberId,
        },
      },
      select: {
        org_id: true,
        role: true,
        member: {
          select: { id: true, name: true, email: true },
        },
      },
    }),
  ]);

  if (!project) {
    throw new AppError("Project not found", 404, "PROJECT_NOT_FOUND");
  }

  if (!removedUser) {
    throw new AppError(
      "User is not a member of this project",
      404,
      "PROJECT_MEMBER_NOT_FOUND",
    );
  }

  if (removedUser.org_id !== project.org_id) {
    throw new AppError(
      "Membership scope mismatch",
      403,
      "PROJECT_MEMBER_SCOPE_MISMATCH",
    );
  }

  // Managers can manage tasks, but must not remove admins or other managers.
  if (access.role === "manager" && removedUser.role !== "member") {
    throw new AppError(
      "Managers can only remove regular project members",
      403,
      "CANNOT_REMOVE_PROJECT_ADMIN",
    );
  }

  // The designated manager must be changed through the project reassignment
  // endpoint first, so project.assigned_to never points to a removed member.
  if (project.assigned_to === memberId) {
    throw new AppError(
      "Reassign this project before removing its current manager",
      409,
      "REASSIGN_PROJECT_FIRST",
    );
  }

  const affectedAssignments = await prisma.task_assignee.findMany({
    where: {
      proj_id: projectId,
      user_id: memberId,
    },
    select: {
      task_id: true,
    },
  });

  const taskIds = [...new Set(affectedAssignments.map((row) => row.task_id))];

  await prisma.$transaction(async (tx) => {
    // Keep the audit record if the removal succeeds; roll back both if either
    // write fails.
    await tx.auditLog.create({
      data: {
        orgId: project.org_id,
        proj_id: projectId,
        userId: actorId,
        action: ACTION.DELETED,
        resourceType: RESOURCE.MEMBER,
        resourceId: String(memberId),
        oldValue: {
          removedUser: removedUser.member,
          role: removedUser.role,
          tasksUnassigned: affectedAssignments.length,
        },
        metadata: meta(req),
      },
    });

    await tx.task_assignee.deleteMany({
      where: {
        proj_id: projectId,
        user_id: memberId,
      },
    });

    await tx.proj_member.delete({
      where: {
        proj_id_member_id: {
          proj_id: projectId,
          member_id: memberId,
        },
      },
    });
  });

  await invalidateTeamCaches({
    projectId,
    orgId: project.org_id,
    memberId,
    taskIds,
  });

  removeUserFromTaskRooms(memberId, taskIds);
  emitMemberRemoval(projectId, memberId);
  await removeUserFromProjectRooms( memberId, projectId, taskIds);

  // Emit each changed task after the transaction succeeds.
  const updatedTasks = await Promise.all(taskIds.map(getTaskForRoomUpdate));

  for (const task of updatedTasks) {
    if (task) {
      getIO().to(`task_${task.id}`).emit("updateTask", task);
    }
  }

  return res.status(200).json({
    message: "Project member removed successfully",
    removedMemberId: memberId,
    tasksUnassigned: affectedAssignments.length,
  });
});

/**
 * POST /ProjectTeam/delete/task
 * Remove one specific user's assignment from a task.
 */
export const deleteTask = asyncHandler(async (req, res) => {
  const taskId = parseId(req.body?.task_id, "task ID");
  const memberId = parseId(req.body?.user_id, "user ID");
  const actorId = req.user.id;

  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      id: true,
      name: true,
      org_id: true,
      project_id: true,
    },
  });

  if (!task) {
    throw new AppError("Task not found", 404, "TASK_NOT_FOUND");
  }

  // The route's ProjectRole resolves IDs from params/body. Explicitly
  // authorize the actual project that contains this task as well.
  const access = await authorizeProject(req, task.project_id);
  requireManagerOrAdmin(access.role);

  const [removedUser, assignment] = await Promise.all([
    prisma.user.findUnique({
      where: { id: memberId },
      select: { id: true, name: true, email: true },
    }),
    prisma.task_assignee.findUnique({
      where: {
        task_id_user_id: {
          task_id: taskId,
          user_id: memberId,
        },
      },
      select: {
        id: true,
        org_id: true,
        proj_id: true,
      },
    }),
  ]);

  if (!removedUser || !assignment) {
    throw new AppError(
      "User is not assigned to this task",
      404,
      "TASK_ASSIGNMENT_NOT_FOUND",
    );
  }

  if (
    assignment.proj_id !== task.project_id ||
    assignment.org_id !== task.org_id
  ) {
    throw new AppError(
      "Task assignment scope mismatch",
      403,
      "TASK_SCOPE_MISMATCH",
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.auditLog.create({
      data: {
        orgId: task.org_id,
        proj_id: task.project_id,
        userId: actorId,
        action: ACTION.UNASSIGNED,
        resourceType: RESOURCE.TASK,
        resourceId: String(taskId),
        oldValue: {
          removedAssignee: removedUser,
          taskName: task.name,
        },
        metadata: {
          diff: { removed: [removedUser] },
          ...meta(req),
        },
      },
    });

    await tx.task_assignee.delete({
      where: {
        task_id_user_id: {
          task_id: taskId,
          user_id: memberId,
        },
      },
    });
  });

  await invalidateTeamCaches({
    projectId: task.project_id,
    orgId: task.org_id,
    memberId,
    taskIds: [taskId],
  });

  const updatedTask = await getTaskForRoomUpdate(taskId);

  getIO().to(`project_${task.project_id}`).emit("removed member", {
    task_id: taskId,
    user_id: memberId,
  });
  getIO().to(`task_${taskId}`).emit("updateTask", updatedTask);

  return res.status(200).json({
    message: "Task assignee removed successfully",
  });
});

/**
 * GET /ProjectTeam/:id/members?memberIds=1&memberIds=2
 * Retrieves requested members and their assigned tasks within one project.
 */
export const manyTeamData = asyncHandler(async (req, res) => {
  const projectId = parseId(req.params.id, "project ID");
  await authorizeProject(req, projectId);

  let rawIds = req.query.memberIds ?? [];
  if (!Array.isArray(rawIds)) rawIds = [rawIds];

  if (rawIds.length === 0) {
    throw new AppError(
      "memberIds must be a non-empty array",
      400,
      "MEMBER_IDS_REQUIRED",
    );
  }

  const memberIds = rawIds.map((value) => parseId(value, "member ID"));

  if (new Set(memberIds).size !== memberIds.length) {
    throw new AppError(
      "memberIds must not contain duplicates",
      400,
      "DUPLICATE_MEMBER_IDS",
    );
  }

  if (memberIds.length > 100) {
    throw new AppError(
      "At most 100 member IDs may be requested",
      400,
      "TOO_MANY_MEMBER_IDS",
    );
  }

  const members = await prisma.proj_member.findMany({
    where: {
      proj_id: projectId,
      member_id: { in: memberIds },
      role: { not: "manager" },
    },
    select: {
      member_id: true,
      role: true,
      member: {
        select: {
          id: true,
          name: true,
          email: true,
          task_assignee: {
            where: { proj_id: projectId },
            select: {
              task: {
                select: {
                  id: true,
                  name: true,
                  Status: true,
                  priority: true,
                  dueDate: true,
                },
              },
            },
          },
        },
      },
    },
  });

  return res.status(200).json({
    result: members.map((member) => ({
      name: member.member.name,
      memberId: member.member_id,
      email: member.member.email,
      role: member.role,
      tasks: member.member.task_assignee.map((assignment) => assignment.task),
    })),
  });
});

/**
 * GET /ProjectTeam/member/:proj_id/:member_id
 * A user may see their own task list. Admin/manager may inspect another
 * project member's task list.
 */
export const teamTaskData = asyncHandler(async (req, res) => {
  const projectId = parseId(req.params.proj_id, "project ID");
  const memberId = parseId(req.params.member_id, "member ID");
  const actorId = req.user.id;

  const access = await authorizeProject(req, projectId);

  if (
    memberId !== actorId &&
    !["admin", "manager"].includes(access.role)
  ) {
    throw new AppError(
      "You may only view your own task list",
      403,
      "MEMBER_TASK_LIST_DENIED",
    );
  }

  // Ensure the target is actually a member of the project. This also prevents
  // returning cached data after a member is removed.
  const targetMembership = await prisma.proj_member.findUnique({
    where: {
      proj_id_member_id: {
        proj_id: projectId,
        member_id: memberId,
      },
    },
    select: { member_id: true },
  });

  if (!targetMembership) {
    throw new AppError(
      "User is not a member of this project",
      404,
      "PROJECT_MEMBER_NOT_FOUND",
    );
  }

  const cacheKey = `memberTasks:${projectId}:${memberId}`;
  const cached = await redis.get(cacheKey);

  if (cached) {
    return res.status(200).json(JSON.parse(cached));
  }

  const assignments = await prisma.task_assignee.findMany({
    where: {
      proj_id: projectId,
      user_id: memberId,
    },
    orderBy: { task_id: "desc" },
    select: {
      task_id: true,
      task: {
        select: {
          name: true,
          priority: true,
          Status: true,
        },
      },
    },
  });

  const result = assignments.map((assignment) => ({
    id: assignment.task_id,
    name: assignment.task.name,
    priority: assignment.task.priority,
    Status: assignment.task.Status,
  }));

  const response = { result };

  await redis.set(cacheKey, JSON.stringify(response), "EX", 60);

  return res.status(200).json(response);
});