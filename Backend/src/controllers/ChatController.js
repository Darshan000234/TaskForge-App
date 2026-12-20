import prisma from "../config/prisma.js";
import { getIO } from "../utils/socket.js";
import { uploadToCloudinary } from "../utils/upload.js";
import { redis } from "../config/redis.js";
import { AppError } from "../utils/AppError.js";
import { asyncHandler } from "../middlewares/asyncHandler.js";
import { getProjectAccess } from "../middlewares/RBACMiddleware.js";

const allowedTypes = new Set(["TEXT", "IMAGE", "FILE"]);

const validateTaskId = (value) => {
  const taskId = Number(value);

  if (!Number.isSafeInteger(taskId) || taskId <= 0) {
    throw new AppError("Invalid task ID", 400, "INVALID_TASK_ID");
  }

  return taskId;
};

const getAuthorizedTask = async (userId, taskId) => {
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

  const access = await getProjectAccess(userId, task.project_id);

  if (access.orgId !== task.org_id) {
    throw new AppError("Forbidden", 403, "TASK_ACCESS_DENIED");
  }

  return { task, access };
};

/**
 * GET /proj/task/chat/messageData/:id
 */
export const MessageData = asyncHandler(async (req, res) => {
  const taskId = validateTaskId(req.params.id);

  // Must happen before checking the cache.
  await getAuthorizedTask(req.user.id, taskId);

  const cacheKey = `task:${taskId}:messages`;
  const cached = await redis.get(cacheKey);

  if (cached) {
    return res.status(200).json({
      result: JSON.parse(cached),
      cache: true,
    });
  }

  const result = await prisma.message.findMany({
    where: { task_id: taskId },
    select: {
      id: true,
      task_id: true,
      user_id: true,
      type: true,
      content: true,
      fileUrl: true,
      fileName: true,
      mimeType: true,
      createdAt: true,
      user: {
        select: { id: true, name: true },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  await redis.set(cacheKey, JSON.stringify(result), "EX", 300);

  return res.status(200).json({
    result,
    cache: false,
  });
});

/**
 * POST /proj/task/chat/message/sent
 * Any authorized project member can send messages.
 */
export const sentMessage = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const taskId = validateTaskId(req.body?.task_id);
  const { type, content } = req.body ?? {};
  const file = req.file;

  if (!allowedTypes.has(type)) {
    throw new AppError("Invalid message type", 400, "INVALID_MESSAGE_TYPE");
  }

  const trimmedContent =
    typeof content === "string" ? content.trim() : "";

  if (!file && !trimmedContent) {
    throw new AppError(
      "Message content or file is required",
      400,
      "EMPTY_MESSAGE",
    );
  }

  // If a file is attached, ensure the type declared by the client matches
  // what was detected by uploadToCloudinary's allowlist.
  if (file) {
    const isImage = file.mimetype.startsWith("image/");

    if (type === "IMAGE" && !isImage) {
      throw new AppError(
        "IMAGE messages require an image file",
        400,
        "FILE_TYPE_MISMATCH",
      );
    }
  }

  const { task, access } = await getAuthorizedTask(userId, taskId);

  // Role nuance:
  // - Admin/manager can message in any task in their accessible project.
  // - Members must actually be a project member (not necessarily assigned
  //   to this specific task), consistent with your "member can chat" rule.
  if (access.role === "member") {
    const membership = await prisma.proj_member.findUnique({
      where: {
        proj_id_member_id: {
          proj_id: task.project_id,
          member_id: userId,
        },
      },
      select: { id: true },
    });

    if (!membership) {
      throw new AppError(
        "Project membership required to send a message",
        403,
        "PROJECT_MEMBERSHIP_REQUIRED",
      );
    }
  }

  let fileUrl = null;
  let fileName = null;
  let mimeType = null;

  if (file) {
    const upload = await uploadToCloudinary(file);
    fileUrl = upload.secure_url;
    fileName = file.originalname;
    mimeType = file.mimetype;
  }

  // Return the related user in the same round-trip as creation.
  const message = await prisma.message.create({
    data: {
      task_id: taskId,
      user_id: userId,
      type,
      content: trimmedContent || null,
      fileUrl,
      fileName,
      mimeType,
    },
    select: {
      id: true,
      task_id: true,
      user_id: true,
      type: true,
      content: true,
      fileUrl: true,
      fileName: true,
      mimeType: true,
      createdAt: true,
      user: {
        select: { id: true, name: true },
      },
    },
  });

  // Redis and Socket.IO run after the successful DB insert.
  await redis.del(`task:${taskId}:messages`);

  getIO().to(`task_${taskId}`).emit("message", message);

  return res.status(201).json({ result: message });
});