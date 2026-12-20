// Backend/src/controllers/TaskController.js

import prisma from "../config/prisma.js";
import { getIO } from "../utils/socket.js";
import { userSockets } from "../utils/userSockets.js";
import { auditService } from "../services/audit.service.js";
import { diffObjects, diffAssignees } from "../utils/diff.js";
import { reminderQueue } from "../queue/reminderQueue.js";
import { redis } from "../config/redis.js";
import { buildDueWhere } from "../utils/taskDueFilter.js";
import { perfNow, elapsedMs, logPerformance } from "../utils/performance.js";
import { getOrganizationAccess, getProjectAccess } from "../middlewares/RBACMiddleware.js";
import { AppError } from "../utils/AppError.js";
import { asyncHandler } from "../middlewares/asyncHandler.js";
import {
  getOrgDataVersion,
  bumpOrgDataVersion,
  bumpProjectListVersion,
} from "../utils/cacheVersion.js";

const ACTION = {
  CREATED: "CREATED",
  UPDATED: "UPDATED",
  DELETED: "DELETED",
  ASSIGNED: "ASSIGNED",
  UNASSIGNED: "UNASSIGNED",
  STATUS_CHANGED: "STATUS_CHANGED",
  PRIORITY_CHANGED: "PRIORITY_CHANGED",
};

const RESOURCE = { TASK: "TASK" };

const REMINDER_OFFSET_MS = 60 * 60 * 1000;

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

const requireRole = (role, requiredRole) => {
  const allowed =
    role === "admin" ||
    role === requiredRole ||
    (requiredRole === "member" && role === "manager");

  if (!allowed) {
    throw new AppError("Forbidden", 403, "INSUFFICIENT_ROLE");
  }
};

// Reuse middleware-loaded access if it matches the resource; otherwise
// revalidate for defense in depth.
const authorizeProject = async (req, projectId) => {
  if (req.projectAccess?.projectId === projectId) {
    return req.projectAccess;
  }

  return getProjectAccess(req.user.id, projectId);
};

const authorizeTask = async (req, taskId) => {
  if (req.taskAccess?.taskId === taskId) {
    return req.taskAccess;
  }

  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { id: true, project_id: true, org_id: true },
  });

  if (!task) {
    throw new AppError("Task not found", 404, "TASK_NOT_FOUND");
  }

  const access = await getProjectAccess(req.user.id, task.project_id);

  if (access.orgId !== task.org_id) {
    throw new AppError("Task scope mismatch", 403, "TASK_SCOPE_MISMATCH");
  }

  if (access.role !== "admin" && access.role !== "manager") {
    const assignment = await prisma.task_assignee.findUnique({
      where: {
        task_id_user_id: { task_id: taskId, user_id: req.user.id },
      },
      select: { id: true },
    });

    if (!assignment) {
      throw new AppError("Forbidden", 403, "TASK_ACCESS_DENIED");
    }
  }

  return {
    taskId: task.id,
    projectId: task.project_id,
    orgId: task.org_id,
    role: access.role,
  };
};

const invalidateTaskCaches = async ({
  taskId,
  orgId,
  projectId,
  userIds = [],
}) => {
  const operations = [];

  if (taskId != null) {
    operations.push(
      redis.del(`task:${taskId}`, `taskAssignees:${taskId}`),
    );
  }

  // Advance the version rather than scanning Redis keys with KEYS in
  // production. Existing versioned dashboard/list caches become stale.
  if (orgId != null) {
    operations.push(bumpOrgDataVersion(orgId));
  }

  if (projectId != null && orgId != null) {
    operations.push(bumpProjectListVersion(orgId));
  }

  for (const userId of userIds) {
    if (projectId != null) {
      operations.push(redis.del(`memberTasks:${projectId}:${userId}`));
    }
  }

  await Promise.all(operations);
};

const scheduleReminder = async (taskId, dueDateValue) => {
  const dueDate = new Date(dueDateValue);

  if (Number.isNaN(dueDate.getTime())) {
    throw new AppError("Invalid task due date", 400, "INVALID_DUE_DATE");
  }

  const delay = Math.max(
    0,
    dueDate.getTime() - Date.now() - REMINDER_OFFSET_MS,
  );

  await reminderQueue.add(
    "task_reminder",
    { taskId },
    {
      delay,
      jobId: `task_reminder_${taskId}`,
      removeOnComplete: true,
    },
  );
};

const taskSelect = {
  id: true,
  name: true,
  Description: true,
  Status: true,
  priority: true,
  dueDate: true,
  project_id: true,
  org_id: true,
  createdAt: true,
};

const taskResponse = (task, assignees = []) => ({
  id: task.id,
  name: task.name,
  Description: task.Description,
  Status: task.Status,
  priority: task.priority,
  dueDate: task.dueDate,
  projectId: task.project_id,
  orgId: task.org_id,
  assignees,
});

const logAudit = (data) => auditService.log(data);

const uniquePositiveIds = (values, label = "user IDs") => {
  if (!Array.isArray(values)) {
    throw new AppError(`${label} must be an array`, 400, "INVALID_ARRAY");
  }

  const ids = values.map((value) => parseId(value, "user ID"));

  if (new Set(ids).size !== ids.length) {
    throw new AppError(`${label} must not contain duplicates`, 400, "DUPLICATE_IDS");
  }

  return ids;
};

const emitTaskUpdate = (projectId, taskId, payload) => {
  const io = getIO();
  io.to(`project_${projectId}`).emit("updateTask", payload);
  io.to(`task_${taskId}`).emit("updateTask", payload);
};

/**
 * GET /proj/task/:proj_id
 * Admin/manager sees all project tasks; members see only assigned tasks.
 */
export const TaskData = asyncHandler(async (req, res) => {
  const projectId = parseId(req.params.proj_id, "project ID");
  const access = await authorizeProject(req, projectId);

  const rawLimit = req.query.limit === undefined ? 10 : Number(req.query.limit);

  if (!Number.isSafeInteger(rawLimit) || rawLimit < 1) {
    throw new AppError("Invalid limit", 400, "INVALID_LIMIT");
  }

  const limit = Math.min(rawLimit, 50);
  const cursor = req.query.cursor
    ? parseId(req.query.cursor, "cursor")
    : null;
  const search =
    typeof req.query.search === "string" ? req.query.search.trim() : "";
  const dueWhere = buildDueWhere(req.query.due);

  const statuses = [];
  if (req.query.status) statuses.push({ Status: String(req.query.status) });
  if (dueWhere.Status) statuses.push({ Status: dueWhere.Status });

  const where = {
    project_id: projectId,
    ...(access.role === "member" && {
      assignees: { some: { user_id: req.user.id } },
    }),
    ...(req.query.priority && { priority: String(req.query.priority) }),
    ...(dueWhere.dueDate && { dueDate: dueWhere.dueDate }),
    ...(search && {
      OR: [
        { name: { contains: search, mode: "insensitive" } },
        { Description: { contains: search, mode: "insensitive" } },
      ],
    }),
    ...(statuses.length === 1 && statuses[0]),
    ...(statuses.length > 1 && { AND: statuses }),
  };

  const tasks = await prisma.task.findMany({
    where,
    take: limit + 1,
    ...(cursor && { cursor: { id: cursor }, skip: 1 }),
    orderBy: { id: "desc" },
    select: {
      ...taskSelect,
      _count: { select: { assignees: true } },
    },
  });

  const hasMore = tasks.length > limit;
  if (hasMore) tasks.pop();

  return res.status(200).json({
    result: tasks.map((task) => ({
      ...task,
      assigneeCount: task._count.assignees,
      _count: undefined,
    })),
    nextCursor: hasMore ? tasks[tasks.length - 1]?.id ?? null : null,
    hasMore,
  });
});

/**
 * GET /proj/task/:id/one
 */
export const OneTaskData = asyncHandler(async (req, res) => {
  const taskId = parseId(req.params.id, "task ID");
  const access = await authorizeTask(req, taskId);

  // Cache is checked only after permission verification. A cache hit never
  // substitutes for authorization.
  const cacheKey = `task:${taskId}`;
  const cached = await redis.get(cacheKey);

  if (cached) {
    return res.status(200).json({ result: JSON.parse(cached) });
  }

  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      ...taskSelect,
      assignees: {
        select: {
          user: { select: { id: true, name: true, email: true } },
        },
      },
      project: { select: { name: true } },
    },
  });

  if (!task) {
    throw new AppError("Task not found", 404, "TASK_NOT_FOUND");
  }

  if (task.project_id !== access.projectId || task.org_id !== access.orgId) {
    throw new AppError("Task scope mismatch", 403, "TASK_SCOPE_MISMATCH");
  }

  const result = {
    ...taskResponse(
      task,
      task.assignees.map((entry) => entry.user),
    ),
    proj_name: task.project.name,
  };

  await redis.set(cacheKey, JSON.stringify(result), "EX", 60);

  return res.status(200).json({ result });
});

/**
 * GET /proj/task/:id/addmemberdata/:proj_id/:org_id
 * Admin/manager only.
 */
export const addmemberData = asyncHandler(async (req, res) => {
  const taskId = parseId(req.params.id, "task ID");
  const projectId = parseId(req.params.proj_id, "project ID");
  const orgId = parseId(req.params.org_id, "org ID");

  const [access, task, project] = await Promise.all([
    authorizeProject(req, projectId),
    prisma.task.findUnique({
      where: { id: taskId },
      select: { id: true, project_id: true, org_id: true },
    }),
    prisma.project.findUnique({
      where: { id: projectId },
      select: { id: true, org_id: true, assigned_to: true },
    }),
  ]);

  requireRole(access.role, "manager");

  if (!task || task.project_id !== projectId || task.org_id !== orgId) {
    throw new AppError("Task not found in this project", 404, "TASK_NOT_FOUND");
  }

  if (!project || project.org_id !== orgId) {
    throw new AppError("Project not found in this organization", 404, "PROJECT_NOT_FOUND");
  }

  const assigned = await prisma.task_assignee.findMany({
    where: { task_id: taskId },
    select: { user_id: true },
  });

  const excludedIds = new Set(assigned.map((item) => item.user_id));
  if (project.assigned_to) excludedIds.add(project.assigned_to);

  const users = await prisma.org_member.findMany({
    where: {
      org_id: orgId,
      role: { not: "admin" },
      ...(excludedIds.size > 0 && {
        member_id: { notIn: [...excludedIds] },
      }),
    },
    select: {
      member_id: true,
      member_email: true,
    },
    orderBy: { member_id: "asc" },
  });

  return res.status(200).json({
    member: users.map((user) => ({
      receiver_id: user.member_id,
      receiver_email: user.member_email,
    })),
  });
});

/**
 * POST /proj/task/add
 * Admin/manager only. New task + assignees + any missing project memberships
 * are created atomically.
 */
export const AddTask = asyncHandler(async (req, res) => {
  const input = req.body?.task;
  const projectId = parseId(req.body?.proj_id, "project ID");

  if (!input || typeof input !== "object") {
    throw new AppError("Task data is required", 400, "TASK_DATA_REQUIRED");
  }

  const access = await authorizeProject(req, projectId);
  requireRole(access.role, "manager");

  const name = typeof input.name === "string" ? input.name.trim() : "";
  const description =
    typeof input.Description === "string" ? input.Description.trim() : "";
  const status = typeof input.Status === "string" ? input.Status.trim() : "";
  const priority = typeof input.priority === "string" ? input.priority.trim() : "";
  const dueDate = new Date(input.dueDate);
  const userIds = uniquePositiveIds(input.assignees ?? [], "assignees");

  if (!name || !description || !status || !priority) {
    throw new AppError(
      "name, Description, Status and priority are required",
      400,
      "INVALID_TASK_DATA",
    );
  }

  if (Number.isNaN(dueDate.getTime())) {
    throw new AppError("Invalid due date", 400, "INVALID_DUE_DATE");
  }

  // The project ID determines the organization; do not trust a client-sent
  // orgId when assigning task members.
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, org_id: true },
  });

  if (!project || project.org_id !== access.orgId) {
    throw new AppError("Project not found", 404, "PROJECT_NOT_FOUND");
  }

  const validMembers = userIds.length
    ? await prisma.org_member.findMany({
        where: {
          org_id: project.org_id,
          member_id: { in: userIds },
        },
        select: { member_id: true },
      })
    : [];

  if (validMembers.length !== userIds.length) {
    throw new AppError(
      "Every assignee must be a member of this organization",
      400,
      "INVALID_ASSIGNEE",
    );
  }

  const created = await prisma.$transaction(async (tx) => {
    const task = await tx.task.create({
      data: {
        name,
        Description: description,
        Status: status,
        priority,
        dueDate,
        project_id: projectId,
        org_id: project.org_id,
        created_by: req.user.id,
      },
    });

    if (userIds.length) {
      await tx.proj_member.createMany({
        data: userIds.map((memberId) => ({
          proj_id: projectId,
          org_id: project.org_id,
          member_id: memberId,
          role: "member",
        })),
        skipDuplicates: true,
      });

      await tx.task_assignee.createMany({
        data: userIds.map((userId) => ({
          task_id: task.id,
          user_id: userId,
          proj_id: projectId,
          org_id: project.org_id,
        })),
        skipDuplicates: true,
      });
    }

    return task;
  });

  const assignedUsers = userIds.length
    ? await prisma.user.findMany({
        where: { id: { in: userIds } },
        select: { id: true, name: true, email: true },
      })
    : [];

  const result = taskResponse(created, assignedUsers);

  // The database operation is complete before socket/cache/queue work.
  await Promise.all([
    invalidateTaskCaches({
      taskId: created.id,
      orgId: project.org_id,
      projectId,
      userIds,
    }),
    logAudit({
      orgId: project.org_id,
      proj_id: projectId,
      userId: req.user.id,
      action: ACTION.CREATED,
      resourceType: RESOURCE.TASK,
      resourceId: String(created.id),
      newValue: {
        name,
        Status: status,
        priority,
        dueDate,
        assignees: assignedUsers.map(({ id, name }) => ({ id, name })),
      },
      metadata: meta(req),
    }),
    scheduleReminder(created.id, dueDate),
  ]);

  const io = getIO();
  io.to(`project_${projectId}`).emit("add_task", { task: result });
  io.to(`project_${projectId}`).emit("add task", { memberIds: userIds });

  for (const memberId of userIds) {
    const userSocketData = userSockets.get(memberId);
    if (!userSocketData) continue;

    // Keep the existing userSockets data shape compatible.
    const socketIds = userSocketData.sockets ?? userSocketData;
    for (const socketId of socketIds) {
      io.to(socketId).emit("add_proj", { projectId });
    }
  }

  return res.status(201).json({ task: result });
});

/**
 * POST /proj/task/delete
 */
export const DeleteTask = asyncHandler(async (req, res) => {
  const taskId = parseId(req.body?.id, "task ID");
  const access = await authorizeTask(req, taskId);
  requireRole(access.role, "manager");

  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: taskSelect,
  });

  if (!task) {
    throw new AppError("Task not found", 404, "TASK_NOT_FOUND");
  }

  const assigneeRows = await prisma.task_assignee.findMany({
    where: { task_id: taskId },
    select: { user_id: true },
  });

  const memberIds = assigneeRows.map((row) => row.user_id);

  await prisma.$transaction(async (tx) => {
    await tx.auditLog.create({
      data: {
        orgId: task.org_id,
        proj_id: task.project_id,
        userId: req.user.id,
        action: ACTION.DELETED,
        resourceType: RESOURCE.TASK,
        resourceId: String(taskId),
        oldValue: {
          name: task.name,
          Status: task.Status,
          priority: task.priority,
          dueDate: task.dueDate,
        },
        metadata: meta(req),
      },
    });

    await tx.task.delete({ where: { id: taskId } });
  });

  await Promise.all([
    invalidateTaskCaches({
      taskId,
      orgId: task.org_id,
      projectId: task.project_id,
      userIds: memberIds,
    }),
    reminderQueue.remove(`task_reminder_${taskId}`),
  ]);

  const io = getIO();
  io.to(`project_${task.project_id}`).emit("task_deleted", {
    taskId,
    memberIds,
  });
  io.to(`task_${taskId}`).emit("deleteTask", { pid: task.project_id });

  return res.status(200).json({ message: "Task deleted successfully" });
});

/**
 * POST /proj/task/:id/removemember
 * Admin/manager only. Delete assignment atomically and preserve the project
 * membership; a user can still be a project member without task assignment.
 */
export const RemoveMemeber = asyncHandler(async (req, res) => {
  const taskId = parseId(req.params.id, "task ID");
  const memberId = parseId(req.body?.user_id, "user ID");
  const access = await authorizeTask(req, taskId);
  requireRole(access.role, "manager");

  const [task, assignment] = await Promise.all([
    prisma.task.findUnique({
      where: { id: taskId },
      select: taskSelect,
    }),
    prisma.task_assignee.findUnique({
      where: {
        task_id_user_id: { task_id: taskId, user_id: memberId },
      },
      select: {
        id: true,
        user_id: true,
        org_id: true,
        proj_id: true,
      },
    }),
  ]);

  if (!task) throw new AppError("Task not found", 404, "TASK_NOT_FOUND");
  if (!assignment) {
    throw new AppError(
      "User is not assigned to this task",
      404,
      "ASSIGNMENT_NOT_FOUND",
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.auditLog.create({
      data: {
        orgId: task.org_id,
        proj_id: task.project_id,
        userId: req.user.id,
        action: ACTION.UNASSIGNED,
        resourceType: RESOURCE.TASK,
        resourceId: String(taskId),
        oldValue: { removedAssignee: memberId },
        metadata: meta(req),
      },
    });

    await tx.task_assignee.delete({
      where: {
        task_id_user_id: { task_id: taskId, user_id: memberId },
      },
    });
  });

  await invalidateTaskCaches({
    taskId,
    orgId: task.org_id,
    projectId: task.project_id,
    userIds: [memberId],
  });

  const io = getIO();
  const userSocketData = userSockets.get(memberId);
  if (userSocketData) {
    const socketIds = userSocketData.sockets ?? userSocketData;
    for (const socketId of socketIds) {
      const socket = io.sockets.sockets.get(socketId);
      socket?.leave(`task_${taskId}`);
    }
  }

  io.to(`project_${task.project_id}`).emit("removed member", {
    task_id: taskId,
    user_id: memberId,
  });

  // Send an update without leaking unneeded fields.
  io.to(`task_${taskId}`).emit("updateTask", {
    id: task.id,
    projectId: task.project_id,
  });

  return res.status(200).json({ message: "Assignee removed successfully" });
});

/**
 * POST /proj/task/:id/addmember
 */
export const addmember = asyncHandler(async (req, res) => {
  const taskId = parseId(req.params.id, "task ID");
  const access = await authorizeTask(req, taskId);
  requireRole(access.role, "manager");

  let users = req.body?.users;
  if (!users) {
    throw new AppError("users is required", 400, "USERS_REQUIRED");
  }

  users = Array.isArray(users) ? users : [users];

  const userIds = uniquePositiveIds(
    users.map((user) => user?.receiver_id),
    "users.receiver_id",
  );

  if (userIds.length === 0) {
    throw new AppError("users array cannot be empty", 400, "EMPTY_USERS");
  }

  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: taskSelect,
  });

  if (!task) {
    throw new AppError("Task not found", 404, "TASK_NOT_FOUND");
  }

  const validMembers = await prisma.org_member.findMany({
    where: {
      org_id: task.org_id,
      member_id: { in: userIds },
    },
    select: { member_id: true },
  });

  if (validMembers.length !== userIds.length) {
    throw new AppError(
      "Every assignee must be a member of this organization",
      400,
      "INVALID_ASSIGNEE",
    );
  }

  const oldAssigneeRows = await prisma.task_assignee.findMany({
    where: { task_id: taskId },
    select: { user: { select: { id: true, name: true, email: true } } },
  });

  const oldAssignees = oldAssigneeRows.map((row) => row.user);

  await prisma.$transaction(async (tx) => {
    await tx.proj_member.createMany({
      data: userIds.map((userId) => ({
        proj_id: task.project_id,
        org_id: task.org_id,
        member_id: userId,
        role: "member",
      })),
      skipDuplicates: true,
    });

    await tx.task_assignee.createMany({
      data: userIds.map((userId) => ({
        task_id: taskId,
        user_id: userId,
        proj_id: task.project_id,
        org_id: task.org_id,
      })),
      skipDuplicates: true,
    });
  });

  const [allAssignees, allUsers] = await Promise.all([
    prisma.task_assignee.findMany({
      where: { task_id: taskId },
      select: { user: { select: { id: true, name: true, email: true } } },
    }),
    prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, email: true, name: true },
    }),
  ]);

  const assigneeList = allAssignees.map((row) => row.user);

  await Promise.all([
    invalidateTaskCaches({
      taskId,
      orgId: task.org_id,
      projectId: task.project_id,
      userIds,
    }),
    logAudit({
      orgId: task.org_id,
      proj_id: task.project_id,
      userId: req.user.id,
      action: ACTION.ASSIGNED,
      resourceType: RESOURCE.TASK,
      resourceId: String(taskId),
      oldValue: { assignees: oldAssignees },
      newValue: { assignees: assigneeList },
      metadata: {
        diff: diffAssignees(oldAssignees, assigneeList),
        ...meta(req),
      },
    }),
  ]);

  const io = getIO();
  io.to(`project_${task.project_id}`).emit("member_added", {
    members: allUsers,
  });
  io.to(`project_${task.project_id}`).emit(
    "Add member",
    allUsers.map((user) => ({ id: user.id })),
  );
  io.to(`task_${taskId}`).emit("updateTask", {
    ...taskResponse(task, assigneeList),
  });

  return res.status(200).json({
    result: { taskId, members: allUsers },
  });
});

/**
 * POST /proj/task/update
 *
 * An assigned member may submit { data: { id, Status } }.
 * Admin/manager may additionally update name, description, priority, dueDate.
 * Never trust a client-supplied role or org/project ID.
 */
export const UpdateTask = asyncHandler(async (req, res) => {
  const input = req.body?.data;

  if (!input || typeof input !== "object") {
    throw new AppError("Task data is required", 400, "TASK_DATA_REQUIRED");
  }

  const taskId = parseId(input.id, "task ID");
  const access = await authorizeTask(req, taskId);

  const allowedFields =
    access.role === "admin" || access.role === "manager"
      ? new Set(["id", "name", "Description", "Status", "priority", "dueDate"])
      : new Set(["id", "Status"]);

  const forbiddenFields = Object.keys(input).filter(
    (key) => !allowedFields.has(key),
  );

  if (forbiddenFields.length) {
    throw new AppError(
      "Members can only update task status",
      403,
      "TASK_FIELD_UPDATE_DENIED",
    );
  }

  const updateData = {};

  if ("Status" in input) {
    if (typeof input.Status !== "string" || !input.Status.trim()) {
      throw new AppError("Invalid task status", 400, "INVALID_STATUS");
    }

    updateData.Status = input.Status.trim();
  }

  if (access.role === "admin" || access.role === "manager") {
    if ("name" in input) {
      if (typeof input.name !== "string" || !input.name.trim()) {
        throw new AppError("Task name is required", 400, "INVALID_TASK_NAME");
      }
      updateData.name = input.name.trim();
    }

    if ("Description" in input) {
      if (typeof input.Description !== "string") {
        throw new AppError(
          "Task Description must be text",
          400,
          "INVALID_DESCRIPTION",
        );
      }
      updateData.Description = input.Description.trim();
    }

    if ("priority" in input) {
      if (typeof input.priority !== "string" || !input.priority.trim()) {
        throw new AppError("Invalid priority", 400, "INVALID_PRIORITY");
      }
      updateData.priority = input.priority.trim();
    }

    if ("dueDate" in input) {
      const dueDate = new Date(input.dueDate);
      if (!input.dueDate || Number.isNaN(dueDate.getTime())) {
        throw new AppError("Invalid due date", 400, "INVALID_DUE_DATE");
      }
      updateData.dueDate = dueDate;
    }
  }

  if (Object.keys(updateData).length === 0) {
    throw new AppError("No editable fields provided", 400, "NO_UPDATE_FIELDS");
  }

  const oldTask = await prisma.task.findUnique({
    where: { id: taskId },
    select: taskSelect,
  });

  if (!oldTask) throw new AppError("Task not found", 404, "TASK_NOT_FOUND");

  const updated = await prisma.task.update({
    where: { id: taskId },
    data: updateData,
    select: taskSelect,
  });

  const diff = diffObjects(oldTask, updated, [
    "id",
    "project_id",
    "org_id",
    "createdAt",
  ]);

  const changedKeys = Object.keys(diff);
  let action = ACTION.UPDATED;

  if (changedKeys.length === 1 && changedKeys[0] === "Status") {
    action = ACTION.STATUS_CHANGED;
  } else if (changedKeys.length === 1 && changedKeys[0] === "priority") {
    action = ACTION.PRIORITY_CHANGED;
  }

  await Promise.all([
    invalidateTaskCaches({
      taskId,
      orgId: oldTask.org_id,
      projectId: oldTask.project_id,
    }),
    logAudit({
      orgId: oldTask.org_id,
      proj_id: oldTask.project_id,
      userId: req.user.id,
      action,
      resourceType: RESOURCE.TASK,
      resourceId: String(taskId),
      oldValue: {
        name: oldTask.name,
        Description: oldTask.Description,
        Status: oldTask.Status,
        priority: oldTask.priority,
        dueDate: oldTask.dueDate,
      },
      newValue: {
        name: updated.name,
        Description: updated.Description,
        Status: updated.Status,
        priority: updated.priority,
        dueDate: updated.dueDate,
      },
      metadata: { diff, ...meta(req) },
    }),
  ]);

  if (updated.dueDate.getTime() !== oldTask.dueDate.getTime()) {
    await scheduleReminder(taskId, updated.dueDate);
  }

  emitTaskUpdate(updated.project_id, taskId, taskResponse(updated));

  return res.status(200).json({
    message: "Task updated successfully",
    task: taskResponse(updated),
  });
});

/**
 * GET /proj/task/stats/:id
 * In this route, :id is org_id (not project_id).
 */
export const StatsData = asyncHandler(async (req, res) => {
  const orgId = parseId(req.params.id, "org ID");
  const userId = req.user.id;
  const startedAt = perfNow();
  const stages = {};

  let stageStartedAt = perfNow();
  const version = await getOrgDataVersion(orgId);
  const cacheKey = `taskStats:${orgId}:${userId}:v${version}`;
  const cached = await redis.get(cacheKey);
  stages.redisGetMs = elapsedMs(stageStartedAt);

  if (cached) {
    logPerformance({
      req,
      endpoint: "GET /proj/task/stats/:id",
      statusCode: 200,
      startedAt,
      stages,
      extra: { cacheHit: true },
    });
    return res.status(200).json(JSON.parse(cached));
  }

  stageStartedAt = perfNow();

  // Authorization happens before any cached organization data is returned.
  const orgAccess = await getOrganizationAccess(userId, orgId);

  const projectMemberships = await prisma.proj_member.findMany({
    where: { org_id: orgId, member_id: userId },
    select: { proj_id: true, role: true },
  });

  stages.membershipQueriesMs = elapsedMs(stageStartedAt);

  const isOrgAdmin = orgAccess.isOwner || orgAccess.role === "admin";
  const managedProjectIds = projectMemberships
    .filter((membership) => membership.role === "manager")
    .map((membership) => membership.proj_id);

  const assignedFilter = {
    org_id: orgId,
    assignees: { some: { user_id: userId } },
  };

  const taskSelectStats = {
    id: true,
    name: true,
    Status: true,
    dueDate: true,
  };

  const getTasks = (extraWhere, orderBy) => {
    let visibilityWhere;

    if (isOrgAdmin) {
      visibilityWhere = { org_id: orgId };
    } else {
      const visibility = [
        { assignees: { some: { user_id: userId } } },
      ];

      if (managedProjectIds.length) {
        visibility.push({ project_id: { in: managedProjectIds } });
      }

      visibilityWhere = {
        org_id: orgId,
        OR: visibility,
      };
    }

    return prisma.task.findMany({
      where: { ...visibilityWhere, ...extraWhere },
      orderBy,
      take: 7,
      select: taskSelectStats,
    });
  };

  stageStartedAt = perfNow();

  const now = new Date();
  const [myTasks, overdueTasks, inProgressTasks, projectRows] = await Promise.all([
    getTasks(
      { Status: { not: "done" } },
      [{ dueDate: "asc" }, { createdAt: "desc" }],
    ),
    getTasks(
      {
        Status: { not: "done" },
        dueDate: { lt: now },
      },
      { dueDate: "asc" },
    ),
    getTasks({ Status: "inprogress" }, { dueDate: "asc" }),
    prisma.proj_member.findMany({
      where: { org_id: orgId, member_id: userId },
      take: 8,
      orderBy: { project: { createdAt: "desc" } },
      select: {
        role: true,
        project: {
          select: {
            name: true,
            Description: true,
            status: true,
            priority: true,
            endDate: true,
            member: { select: { name: true } },
          },
        },
      },
    }),
  ]);

  stages.dashboardQueriesMs = elapsedMs(stageStartedAt);

  const projData = projectRows.map((row) => ({
    name: row.project.name,
    role: row.role,
    Description: row.project.Description,
    status: row.project.status,
    priority: row.project.priority,
    endDate: row.project.endDate,
    username: row.project.member?.name ?? null,
  }));

  const result = {
    tasks: {
      my: myTasks,
      overdue: overdueTasks,
      inProgress: inProgressTasks,
    },
    projData,
  };

  stageStartedAt = perfNow();
  await redis.set(cacheKey, JSON.stringify(result), "EX", 30);
  stages.redisSetMs = elapsedMs(stageStartedAt);

  logPerformance({
    req,
    endpoint: "GET /proj/task/stats/:id",
    statusCode: 200,
    startedAt,
    stages,
    extra: { cacheHit: false },
  });

  return res.status(200).json(result);
});

/**
 * GET /proj/task/:id/assignees
 */
export const getTaskAssignees = asyncHandler(async (req, res) => {
  const taskId = parseId(req.params.id, "task ID");
  await authorizeTask(req, taskId);

  const cacheKey = `taskAssignees:${taskId}`;
  const cached = await redis.get(cacheKey);

  if (cached) {
    return res.status(200).json({ users: JSON.parse(cached) });
  }

  const rows = await prisma.task_assignee.findMany({
    where: { task_id: taskId },
    select: {
      user: {
        select: { id: true, name: true, email: true },
      },
    },
  });

  const users = rows.map((row) => row.user);

  await redis.set(cacheKey, JSON.stringify(users), "EX", 60);

  return res.status(200).json({ users });
});