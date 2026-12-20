// Backend/src/controllers/InviteController.js

import prisma from "../config/prisma.js";
import { getIO } from "../utils/socket.js";
import { auditService } from "../services/audit.service.js";
import { inviteQueue } from "../queue/inviteQueue.js";
import { redis } from "../config/redis.js";
import { userSockets } from "../utils/userSockets.js";
import { AppError } from "../utils/AppError.js";
import { asyncHandler } from "../middlewares/asyncHandler.js";
import { getOrganizationAccess } from "../middlewares/RBACMiddleware.js";

const RT = { MEMBER: "MEMBER" };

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

const normalizeEmail = (value) =>
  typeof value === "string" ? value.trim().toLowerCase() : "";

const requireOrgAdmin = async (userId, orgId) => {
  const access = await getOrganizationAccess(userId, orgId);

  if (access.role !== "admin") {
    throw new AppError(
      "Only organization admins can perform this action",
      403,
      "ORG_ADMIN_REQUIRED",
    );
  }

  return access;
};

/**
 * GET /invites/data
 * A user can see only their own received pending invitations.
 */
export const inviteData = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const cacheKey = `invites:${userId}`;

  const cached = await redis.get(cacheKey);
  if (cached) {
    return res.status(200).json({ data: JSON.parse(cached) });
  }

  const data = await prisma.teaminvitation.findMany({
    where: {
      receiver_id: userId,
      status: "pending",
    },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      org_id: true,
      sender_id: true,
      receiver_id: true,
      receiver_email: true,
      message: true,
      status: true,
      createdAt: true,
    },
  });

  await redis.set(cacheKey, JSON.stringify(data), "EX", 60);
  return res.status(200).json({ data });
});

/**
 * POST /invites
 * Only an organization admin/owner may send an invitation.
 */
export const sendInvite = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const orgId = parseId(req.body?.org_id, "org_id");
  const email = normalizeEmail(req.body?.email);

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new AppError("Valid email is required", 400, "INVALID_EMAIL");
  }

  await requireOrgAdmin(userId, orgId);

  if (email === normalizeEmail(req.user.email)) {
    throw new AppError("You cannot invite yourself", 400, "SELF_INVITE");
  }

  const [sender, receiver, org] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true },
    }),
    prisma.user.findUnique({
      where: { email },
      select: { id: true, name: true, email: true },
    }),
    prisma.org.findUnique({
      where: { id: orgId },
      select: { id: true, name: true },
    }),
  ]);

  if (!sender) {
    throw new AppError("User not found", 404, "USER_NOT_FOUND");
  }

  if (!org) {
    throw new AppError("Organization not found", 404, "ORG_NOT_FOUND");
  }

  if (!receiver) {
    throw new AppError(
      "This email is not registered",
      404,
      "INVITEE_NOT_FOUND",
    );
  }

  const existingInvite = await prisma.teaminvitation.findUnique({
    where: {
      receiver_id_org_id: {
        receiver_id: receiver.id,
        org_id: orgId,
      },
    },
    select: { id: true, status: true },
  });

  if (existingInvite?.status === "pending") {
    throw new AppError(
      "An invitation is already pending",
      409,
      "INVITE_ALREADY_PENDING",
    );
  }

  if (existingInvite?.status === "accepted") {
    throw new AppError(
      "This user is already a member",
      409,
      "USER_ALREADY_MEMBER",
    );
  }

  const message = `${sender.name} has invited you to join the organization`;

  let invite;

  if (existingInvite) {
    invite = await prisma.teaminvitation.update({
      where: { id: existingInvite.id },
      data: {
        sender_id: userId,
        receiver_email: receiver.email,
        status: "pending",
        message,
      },
    });
  } else {
    invite = await prisma.teaminvitation.create({
      data: {
        sender_id: userId,
        receiver_id: receiver.id,
        receiver_email: receiver.email,
        org_id: orgId,
        status: "pending",
        message,
      },
    });
  }

  // Post-commit side effects: queue/email/socket failures should not undo
  // a successfully created invitation in the database.
  await redis.del(`invites:${receiver.id}`);

  getIO().to(`user:${receiver.id}`).emit("invite_received", { invite });

  await auditService.log({
    orgId,
    userId,
    action: "CREATED",
    resourceType: RT.MEMBER,
    resourceId: invite.id,
    newValue: {
      invitedEmail: receiver.email,
      status: "pending",
    },
    metadata: meta(req),
  });

  await inviteQueue.add(
    "send_invite_email",
    {
      name: receiver.name,
      email: receiver.email,
      org_name: org.name,
    },
    {
      attempts: 3,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: true,
      removeOnFail: false,
    },
  );

  return res.status(202).json({ invite });
});

/**
 * POST /invites/:id/accept
 * Only the invite receiver can accept.
 */
export const acceptInvite = asyncHandler(async (req, res) => {
  const inviteId = parseId(req.params.id, "invitation ID");
  const userId = req.user.id;

  const { invite, org } = await prisma.$transaction(async (tx) => {
    const invite = await tx.teaminvitation.findUnique({
      where: { id: inviteId },
    });

    if (!invite) {
      throw new AppError("Invitation not found", 404, "INVITE_NOT_FOUND");
    }

    if (invite.receiver_id !== userId) {
      throw new AppError(
        "You cannot accept another user's invitation",
        403,
        "INVITE_RECIPIENT_MISMATCH",
      );
    }

    if (invite.status !== "pending") {
      throw new AppError(
        "Invitation has already been processed",
        409,
        "INVITE_ALREADY_PROCESSED",
      );
    }

    // Atomic conditional update prevents duplicate accepts.
    const updated = await tx.teaminvitation.updateMany({
      where: {
        id: inviteId,
        receiver_id: userId,
        status: "pending",
      },
      data: { status: "accepted" },
    });

    if (updated.count !== 1) {
      throw new AppError(
        "Invitation has already been processed",
        409,
        "INVITE_ALREADY_PROCESSED",
      );
    }

    await tx.org_member.create({
      data: {
        org_id: invite.org_id,
        member_id: userId,
        member_email: invite.receiver_email,
        role: "member",
      },
    });

    const org = await tx.org.update({
      where: { id: invite.org_id },
      data: { member_count: { increment: 1 } },
      select: {
        id: true,
        name: true,
        userId: true,
        member_count: true,
        proj_count: true,
      },
    });

    return { invite, org };
  });

  const io = getIO();

  io.to(`org_${org.id}`).emit("invite_accepted", {
    id: inviteId,
    status: "accepted",
  });

  io.to(`user:${userId}`).emit("joined_org", {
    org: { ...org, role: "member" },
  });

  await Promise.all([
    redis.del(`invites:${userId}`),
    redis.del(`user:${userId}:organizations`),
    redis.del(`user:${userId}:activeOrg`),
  ]);

  await auditService.log({
    orgId: invite.org_id,
    userId,
    action: "CREATED",
    resourceType: RT.MEMBER,
    resourceId: userId,
    newValue: {
      joinedEmail: invite.receiver_email,
      role: "member",
    },
    metadata: {
      inviteId,
      ...meta(req),
    },
  });

  return res.status(200).json({ message: "Successfully joined" });
});

/**
 * POST /invites/:id/reject
 * Only the pending invitation receiver can reject.
 */
export const rejectInvite = asyncHandler(async (req, res) => {
  const inviteId = parseId(req.params.id, "invitation ID");
  const userId = req.user.id;

  const invite = await prisma.teaminvitation.findUnique({
    where: { id: inviteId },
    select: {
      id: true,
      org_id: true,
      sender_id: true,
      receiver_id: true,
      status: true,
    },
  });

  if (!invite) {
    throw new AppError("Invitation not found", 404, "INVITE_NOT_FOUND");
  }

  if (invite.receiver_id !== userId) {
    throw new AppError(
      "You cannot reject another user's invitation",
      403,
      "INVITE_RECIPIENT_MISMATCH",
    );
  }

  if (invite.status !== "pending") {
    throw new AppError(
      "Invitation has already been processed",
      409,
      "INVITE_ALREADY_PROCESSED",
    );
  }

  const result = await prisma.teaminvitation.updateMany({
    where: {
      id: inviteId,
      receiver_id: userId,
      status: "pending",
    },
    data: { status: "rejected" },
  });

  if (result.count !== 1) {
    throw new AppError(
      "Invitation has already been processed",
      409,
      "INVITE_ALREADY_PROCESSED",
    );
  }

  await redis.del(`invites:${userId}`);

  getIO().to(`user:${invite.sender_id}`).emit("invite_rejected", {
    id: inviteId,
    status: "rejected",
  });

  await auditService.log({
    orgId: invite.org_id,
    userId,
    action: "UPDATED",
    resourceType: RT.MEMBER,
    resourceId: inviteId,
    oldValue: { status: "pending" },
    newValue: { status: "rejected" },
    metadata: { inviteId, ...meta(req) },
  });

  return res.status(200).json({
    message: "Invitation rejected",
  });
});

/**
 * DELETE /invites/delete/:id
 * Preserves your current behavior:
 * - deletes pending/rejected invitation
 * - removes an accepted member from the organization
 *
 * Organization admin/owner only.
 */
export const DeleteInvite = asyncHandler(async (req, res) => {
  const inviteId = parseId(req.params.id, "invitation ID");
  const userId = req.user.id;

  const invite = await prisma.teaminvitation.findUnique({
    where: { id: inviteId },
  });

  if (!invite) {
    throw new AppError("Invitation not found", 404, "INVITE_NOT_FOUND");
  }

  await requireOrgAdmin(userId, invite.org_id);

  const isAccepted = invite.status === "accepted";

  let projectIds = [];
  let taskIds = [];
  let orgMemberId = null;

  if (isAccepted) {
    const [projectMemberships, taskAssignments, membership] =
      await Promise.all([
        prisma.proj_member.findMany({
          where: {
            org_id: invite.org_id,
            member_id: invite.receiver_id,
          },
          select: { proj_id: true },
        }),
        prisma.task_assignee.findMany({
          where: {
            org_id: invite.org_id,
            user_id: invite.receiver_id,
          },
          select: { task_id: true },
        }),
        prisma.org_member.findUnique({
          where: {
            member_id_org_id: {
              member_id: invite.receiver_id,
              org_id: invite.org_id,
            },
          },
          select: { id: true },
        }),
      ]);

    projectIds = projectMemberships.map((item) => item.proj_id);
    taskIds = taskAssignments.map((item) => item.task_id);
    orgMemberId = membership?.id ?? null;
  }

  await prisma.$transaction(async (tx) => {
    if (isAccepted) {
      await Promise.all([
        tx.project.updateMany({
          where: {
            org_id: invite.org_id,
            assigned_to: invite.receiver_id,
          },
          data: { assigned_to: null },
        }),
        tx.proj_member.deleteMany({
          where: {
            org_id: invite.org_id,
            member_id: invite.receiver_id,
          },
        }),
        tx.task_assignee.deleteMany({
          where: {
            org_id: invite.org_id,
            user_id: invite.receiver_id,
          },
        }),
        tx.org_member.deleteMany({
          where: {
            org_id: invite.org_id,
            member_id: invite.receiver_id,
          },
        }),
        tx.org.update({
          where: { id: invite.org_id },
          data: { member_count: { decrement: 1 } },
        }),
        tx.User.updateMany({
          where: {
            id: invite.receiver_id,
            activeorg: invite.org_id,
          },
          data: { activeorg: null },
        }),
      ]);
    }

    await tx.teaminvitation.delete({
      where: { id: inviteId },
    });

    await tx.auditLog.create({
      data: {
        orgId: invite.org_id,
        userId,
        action: "DELETED",
        resourceType: isAccepted ? "MEMBER" : RT.MEMBER,
        resourceId: String(isAccepted ? invite.receiver_id : inviteId),
        oldValue: {
          email: invite.receiver_email,
          status: invite.status,
        },
        metadata: {
          ...meta(req),
          operation: isAccepted ? "member_removed" : "invite_deleted",
        },
      },
    });
  });

  const io = getIO();

  const cacheTasks = [
    redis.del(`invites:${invite.receiver_id}`),
  ];

  if (isAccepted) {
    cacheTasks.push(
      redis.del(`user:${invite.receiver_id}:organizations`),
      redis.del(`user:${invite.receiver_id}:activeOrg`),
      redis.del(`org:${invite.org_id}:members`),
    );
  }

  await Promise.all(cacheTasks);

  if (isAccepted) {
    io.to(`org_${invite.org_id}`).emit("member left", {
      data: {
        userId: invite.receiver_id,
        email: invite.receiver_email,
        updatedProjects: projectIds,
        updatedTasks: taskIds,
        orgId: invite.org_id,
      },
    });

    io.to(`user:${invite.receiver_id}`).emit("member left", {
      orgId: invite.org_id,
    });

    const socketData = userSockets.get(invite.receiver_id);

    if (socketData) {
      for (const socketId of socketData.sockets) {
        const socket = io.sockets.sockets.get(socketId);
        if (!socket) continue;

        socket.leave(`org_${invite.org_id}`);

        // org_member rooms are keyed by org_member.id in server.js.
        if (orgMemberId !== null) {
          socket.leave(`org_member_${orgMemberId}`);
          socketData.orgMembers.delete(orgMemberId);
        }

        for (const projectId of projectIds) {
          socket.leave(`project_${projectId}`);
          socketData.projects.delete(projectId);
        }

        for (const taskId of taskIds) {
          socket.leave(`task_${taskId}`);
          socketData.tasks.delete(taskId);
        }
      }

      socketData.orgs.delete(invite.org_id);
    }
  } else {
    io.to(`org_${invite.org_id}`).emit("invite Deleted", { id: inviteId });
    io.to(`user:${invite.receiver_id}`).emit("invite Deleted", { id: inviteId });
  }

  return res.status(200).json({
    message: isAccepted
      ? "Member removed from organization"
      : "Invitation deleted",
  });
});