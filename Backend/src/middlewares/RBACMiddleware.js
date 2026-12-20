
import prisma from "../config/prisma.js";
import { AppError } from "../utils/AppError.js";
import { asyncHandler } from "./asyncHandler.js";

const parseId = (value) => {
  if (
    value === undefined ||
    value === null ||
    value === ""
  ) {
    return null;
  }

  const id = Number(value);

  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const getId = (...values) => {
  for (const value of values) {
    const id = parseId(value);
    if (id !== null) return id;
  }

  return null;
};

const normalizeRole = (role) =>
  String(role || "").trim().toLowerCase();

export async function getOrganizationAccess(userId, orgId) {
  const org = await prisma.org.findUnique({
    where: { id: orgId },
    select: {
      id: true,
      userId: true,
    },
  });

  if (!org) {
    throw new AppError("Organization not found", 404, "ORG_NOT_FOUND");
  }

  if (org.userId === userId) {
    return {
      orgId,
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
    },
  });

  if (!membership) {
    throw new AppError("Forbidden", 403, "ORG_ACCESS_DENIED");
  }

  return {
    orgId,
    isOwner: false,
    role: normalizeRole(membership.role),
    membership,
  };
}

// Backend/src/middlewares/RBACMiddleware.js

export async function getProjectAccess(userId, projectId) {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      id: true,
      org_id: true,
    },
  });

  if (!project) {
    throw new AppError("Project not found", 404, "PROJECT_NOT_FOUND");
  }

  const orgAccess = await getOrganizationAccess(userId, project.org_id);

  // The owner and organization admin can access every project.
  if (orgAccess.isOwner || orgAccess.role === "admin") {
    return {
      projectId: project.id,
      orgId: project.org_id,
      role: "admin",
      isOwner: orgAccess.isOwner,
    };
  }

  // Other users must have membership in this specific project.
  const projectMembership = await prisma.proj_member.findUnique({
    where: {
      proj_id_member_id: {
        proj_id: project.id,
        member_id: userId,
      },
    },
    select: {
      id: true,
      role: true,
    },
  });

  if (!projectMembership) {
    throw new AppError("Forbidden", 403, "PROJECT_ACCESS_DENIED");
  }

  return {
    projectId: project.id,
    orgId: project.org_id,
    role: String(projectMembership.role).toLowerCase(),
    isOwner: false,
  };
}

const resolveOrgId = (req) =>
  getId(
    req.params.org_id,
    req.params.orgId,
    req.params.id,
    req.body?.org_id,
    req.body?.orgId,
    req.body?.org?.id,
    req.query?.org_id,
    req.query?.orgId,
  );

const resolveProjectId = (req) =>
  getId(
    req.params.proj_id,
    req.params.projectId,
    req.params.id,
    req.body?.proj_id,
    req.body?.project_id,
    req.body?.projectId,
    req.body?.proj?.id,
    req.query?.proj_id,
    req.query?.project_id,
  );

const resolveTaskId = (req) =>
  getId(
    req.params.task_id,
    req.params.taskId,
    req.params.id,
    req.body?.task_id,
    req.body?.taskId,
  );

export const OrgAccess = () =>
  asyncHandler(async (req, res, next) => {
    const orgId = resolveOrgId(req);

    if (!orgId) {
      throw new AppError("Invalid org_id", 400, "INVALID_ORG_ID");
    }

    req.orgAccess = await getOrganizationAccess(req.user.id, orgId);
    next();
  });

export const OrgRole = (requiredRole = "member") =>
  asyncHandler(async (req, res, next) => {
    const orgId = resolveOrgId(req);

    if (!orgId) {
      throw new AppError("Invalid org_id", 400, "INVALID_ORG_ID");
    }

    const access = await getOrganizationAccess(req.user.id, orgId);

    const allowed =
      access.role === "admin" ||
      access.role === requiredRole ||
      requiredRole === "member";

    if (!allowed) {
      throw new AppError("Forbidden", 403, "INSUFFICIENT_ORG_ROLE");
    }

    req.orgAccess = access;
    next();
  });


export const ProjectRole = (requiredRole = "member") =>
  asyncHandler(async (req, res, next) => {
    const projectId = resolveProjectId(req);

    if (!projectId) {
      throw new AppError("Invalid project ID", 400, "INVALID_PROJECT_ID");
    }

    const access = await getProjectAccess(req.user.id, projectId);

    const allowed =
      access.role === "admin" ||
      access.role === requiredRole ||
      (
        requiredRole === "member" &&
        ["manager", "member"].includes(access.role)
      );

    if (!allowed) {
      throw new AppError("Forbidden", 403, "INSUFFICIENT_PROJECT_ROLE");
    }

    req.projectAccess = access;
    next();
  });

export const TaskRole = (requiredRole = "member",idFrom = resolveTaskId) =>
  asyncHandler(async (req, res, next) => {
    const taskId = parseId(idFrom(req));

    if (!taskId) {
      throw new AppError("Invalid task ID", 400, "INVALID_TASK_ID");
    }

    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: {
        id: true,
        project_id: true,
        org_id: true,
      },
    });

    if (!task) {
      throw new AppError("Task not found", 404, "TASK_NOT_FOUND");
    }

    const access = await getProjectAccess(req.user.id, task.project_id);

    if (access.orgId !== task.org_id) {
      throw new AppError("Task scope mismatch", 403, "TASK_SCOPE_MISMATCH");
    }

    let allowed = access.role === "admin" || access.role === "manager";

    if (requiredRole === "manager") {
      allowed = access.role === "admin" || access.role === "manager";
    } else if (!allowed) {
      const assignment = await prisma.task_assignee.findUnique({
        where: {
          task_id_user_id: {
            task_id: task.id,
            user_id: req.user.id,
          },
        },
        select: { id: true },
      });

      allowed = Boolean(assignment);
    }

    if (!allowed) {
      throw new AppError("Forbidden", 403, "TASK_ACCESS_DENIED");
    }

    req.taskAccess = {
      taskId: task.id,
      projectId: task.project_id,
      orgId: task.org_id,
      role: access.role,
    };

    next();
  });

export const OrgcheckRole = () => OrgRole("admin");
export const ProjCheckRole = () => ProjectRole("manager");
export const TaskCheckRole = () => TaskRole("member");