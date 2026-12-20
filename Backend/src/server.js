
import "dotenv/config";

import { randomUUID } from "node:crypto";
import express from "express";
import http from "node:http";
import { Server } from "socket.io";
import cors from "cors";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";

import prisma from "./config/prisma.js";
import authMiddleware from "./middlewares/authMiddleware.js";
import { globalLimiter } from "./middlewares/RateLimiter.js";
import { userSockets } from "./utils/userSockets.js";
import { redis } from "./config/redis.js";
import { setIO } from "./utils/socket.js";
import { perfNow, logPerformance } from "./utils/performance.js";
import {
  notFoundHandler,
  errorMiddleware,
} from "./middlewares/errorMiddleware.js";
import { socketRateLimiter } from "./utils/socketRateLimiter.js";

import userRoute from "./routes/User/UserRoute.js";
import inviteRoute from "./routes/User/inviteRoute.js";
import TaskRoute from "./routes/Task/TaskRoute.js";
import projectTeamRoute from "./routes/ProjectTeam/projectTeamRoute.js";
import projectRoute from "./routes/Project/projectRoute.js";
import orgRoute from "./routes/Organization/OrgRoute.js";
import ChatRoute from "./routes/Chat/ChatRoute.js";
import AuditRoute from "./routes/Audit/AuditRoute.js";
import SettingRoute from "./routes/Setting/SettingRoute.js";


const app = express();
const port = Number(process.env.PORT) || 3000;

app.set("trust proxy", 1);

const allowedOrigins = (process.env.CLIENT_URL || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const corsOrigin =
  allowedOrigins.length === 0
    ? false
    : allowedOrigins.length === 1
      ? allowedOrigins[0]
      : allowedOrigins;

if (allowedOrigins.length === 0) {
  console.warn(
    "[Server] CLIENT_URL is not configured. Browser cross-origin requests will be blocked.",
  );
}

const corsOptions = {
  origin: corsOrigin,
  credentials: true,
  exposedHeaders: ["X-Request-Id"],
};

const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: corsOrigin,
    credentials: true,
  },
  maxHttpBufferSize: 1e6,
});

setIO(io);

app.use(cors(corsOptions));
app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());


const isStartupPerformanceRoute = (req) => {
  if (req.method === "POST" && req.path === "/user/refresh") {
    return true;
  }

  return (
    req.method === "GET" &&
    (
      req.path === "/orgs" ||
      req.path === "/orgs/activeorgs" ||
      /^\/orgs\/stats\/[^/]+$/.test(req.path) ||
      /^\/proj\/task\/stats\/[^/]+$/.test(req.path)
    )
  );
};

app.use((req, res, next) => {
  if (
    process.env.PERFORMANCE_LOGS !== "true" ||
    !isStartupPerformanceRoute(req)
  ) {
    return next();
  }

  const startedAt = perfNow();
  const requestId = randomUUID();

  req.performanceRequestId = requestId;
  res.setHeader("X-Request-Id", requestId);

  res.once("finish", () => {
    logPerformance({
      req,
      endpoint: `${req.method} ${req.path}`,
      statusCode: res.statusCode,
      startedAt,
    });
  });

  next();
});


app.get("/health", (req, res) => {
  return res.status(200).json({
    status: "ok",
  });
});

app.use(globalLimiter);


app.use("/user", userRoute);

app.use("/orgs", authMiddleware, orgRoute);
app.use("/invites", authMiddleware, inviteRoute);
app.use("/orgs/proj", authMiddleware, projectRoute);

app.use("/proj/task", authMiddleware, TaskRoute);
app.use("/proj/team", authMiddleware, projectTeamRoute);
app.use("/proj/task/chat", authMiddleware, ChatRoute);

app.use("/audit", authMiddleware, AuditRoute);
app.use("/setting", authMiddleware, SettingRoute);

app.use(notFoundHandler);
app.use(errorMiddleware);


const isValidId = (value) =>
  Number.isSafeInteger(value) && value > 0;

/**
 * Organization access:
 * - Organization owner: allowed.
 * - Any existing organization member: allowed.
 */
async function canAccessOrganization(userId, orgId) {
  if (!isValidId(userId) || !isValidId(orgId)) {
    return false;
  }

  const organization = await prisma.org.findUnique({
    where: { id: orgId },
    select: {
      id: true,
      userId: true,
    },
  });

  if (!organization) {
    return false;
  }

  if (organization.userId === userId) {
    return true;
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
    },
  });

  return Boolean(membership);
}

/**
 * Project access:
 * - Organization owner/admin: all projects in the organization.
 * - Project manager/admin/member: only projects with their membership.
 *
 * An organization-level manager is not automatically allowed into every
 * project; they must be assigned to that specific project.
 */
async function canAccessProject(userId, projectId) {
  if (!isValidId(userId) || !isValidId(projectId)) {
    return false;
  }

  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      id: true,
      org_id: true,
      org: {
        select: {
          userId: true,
        },
      },
    },
  });

  if (!project) {
    return false;
  }

  if (project.org.userId === userId) {
    return true;
  }

  const [orgMembership, projectMembership] = await Promise.all([
    prisma.org_member.findUnique({
      where: {
        member_id_org_id: {
          member_id: userId,
          org_id: project.org_id,
        },
      },
      select: {
        role: true,
      },
    }),

    prisma.proj_member.findUnique({
      where: {
        proj_id_member_id: {
          proj_id: projectId,
          member_id: userId,
        },
      },
      select: {
        role: true,
      },
    }),
  ]);

  if (!orgMembership) {
    return false;
  }

  if (orgMembership.role.toLowerCase() === "admin") {
    return true;
  }

  return Boolean(projectMembership);
}

/**
 * Task-room access:
 * - Organization owner/admin: all tasks.
 * - Project admin/manager: all tasks in their project.
 * - Project member: only tasks assigned to them.
 *
 * This restriction matters because task rooms also broadcast task events.
 */
async function canAccessTask(userId, taskId) {
  if (!isValidId(userId) || !isValidId(taskId)) {
    return false;
  }

  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      id: true,
      org_id: true,
      project_id: true,
      project: {
        select: {
          org_id: true,
          org: {
            select: {
              userId: true,
            },
          },
        },
      },
    },
  });

  if (!task) {
    return false;
  }

  if (task.project.org_id !== task.org_id) {
    return false;
  }

  if (task.project.org.userId === userId) {
    return true;
  }

  const [orgMembership, projectMembership, assignment] =
    await Promise.all([
      prisma.org_member.findUnique({
        where: {
          member_id_org_id: {
            member_id: userId,
            org_id: task.org_id,
          },
        },
        select: {
          role: true,
        },
      }),

      prisma.proj_member.findUnique({
        where: {
          proj_id_member_id: {
            proj_id: task.project_id,
            member_id: userId,
          },
        },
        select: {
          role: true,
        },
      }),

      prisma.task_assignee.findUnique({
        where: {
          task_id_user_id: {
            task_id: taskId,
            user_id: userId,
          },
        },
        select: {
          id: true,
        },
      }),
    ]);

  if (!orgMembership) {
    return false;
  }

  if (orgMembership.role.toLowerCase() === "admin") {
    return true;
  }

  if (!projectMembership) {
    return false;
  }

  const projectRole = String(projectMembership.role).toLowerCase();

  if (projectRole === "admin" || projectRole === "manager") {
    return true;
  }

  return Boolean(assignment);
}


const trackedRoomTypes = [
  "orgs",
  "orgMembers",
  "projects",
  "tasks",
];

function createJoinedRooms() {
  return {
    orgs: new Set(),
    orgMembers: new Set(),
    projects: new Set(),
    tasks: new Set(),
  };
}

/**
 * userSockets contains aggregate sets across all sockets belonging to a user.
 * A socket separately records its own joined rooms in socket.data.joined.
 */
function syncUserRoomSets(userData) {
  for (const key of trackedRoomTypes) {
    userData[key].clear();
  }

  for (const socketId of userData.sockets) {
    const activeSocket = io.sockets.sockets.get(socketId);
    const joinedRooms = activeSocket?.data?.joined;

    if (!joinedRooms) {
      continue;
    }

    for (const key of trackedRoomTypes) {
      for (const id of joinedRooms[key]) {
        userData[key].add(id);
      }
    }
  }
}

function emitSocketError(socket, message) {
  socket.emit("socket_error", { message });
}

async function isSocketJoinRateLimited(
  socket,
  userId,
  keySuffix,
  limit,
  message,
) {
  const limited = await socketRateLimiter({
    redis,
    key: `rate:socket:${keySuffix}:user:${userId}`,
    limit,
    windowSec: 60,
  });

  if (limited) {
    socket.emit("rate_limited", { message });
  }

  return limited;
}


io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth?.token;

    if (typeof token !== "string" || !token) {
      return next(new Error("Unauthorized"));
    }

    const decoded = jwt.verify(
      token,
      process.env.JWT_ACCESS_TOKEN,
    );

    if (
      !decoded ||
      typeof decoded !== "object" ||
      typeof decoded.email !== "string"
    ) {
      return next(new Error("Invalid token"));
    }

    const user = await prisma.user.findUnique({
      where: { email: decoded.email },
      select: {
        id: true,
        name: true,
        email: true,
      },
    });

    if (!user) {
      return next(new Error("User not found"));
    }

    socket.user = {
      id: user.id,
      name: user.name,
      email: user.email,
    };

    next();
  } catch (error) {
    next(new Error("Invalid token"));
  }
});


io.on("connection", async (socket) => {
  const userId = socket.user.id;
  if (!userSockets.has(userId)) {
    userSockets.set(userId, {
      sockets: new Set(),
      ...createJoinedRooms(),
    });
  }

  const userData = userSockets.get(userId);

  if (userData.sockets.size >= 5) {
    socket.disconnect(true);
    return;
  }

  userData.sockets.add(socket.id);

  socket.data.joined = createJoinedRooms();

  await socket.join(`user:${userId}`);


  socket.on("join_org", async ({ id } = {}) => {
    const orgId = Number(id);

    if (!isValidId(orgId)) {
      return emitSocketError(socket, "Invalid organization ID");
    }

    const room = `org_${orgId}`;

    if (socket.rooms.has(room)) {
      return;
    }

    try {
      if (!(await canAccessOrganization(userId, orgId))) {
        return emitSocketError(
          socket,
          "You do not have access to this organization",
        );
      }

      const limited = await isSocketJoinRateLimited(
        socket,
        userId,
        "join_org",
        10,
        "Too many organization joins.",
      );

      if (limited) {
        return;
      }

      await socket.join(room);

      socket.data.joined.orgs.add(orgId);
      userData.orgs.add(orgId);
    } catch (error) {
      console.error("[Socket] join_org failed:", error.message);

      emitSocketError(
        socket,
        "Unable to join the organization room right now",
      );
    }
  });


  socket.on("join_org_member", async ({ id } = {}) => {
    const orgId = Number(id);

    if (!isValidId(orgId)) {
      return emitSocketError(socket, "Invalid organization ID");
    }

    try {
      if (!(await canAccessOrganization(userId, orgId))) {
        return emitSocketError(
          socket,
          "You do not have access to this organization",
        );
      }

      const limited = await isSocketJoinRateLimited(
        socket,
        userId,
        "join_org_member",
        20,
        "Too many organization-member joins.",
      );

      if (limited) {
        return;
      }

      const orgMembership = await prisma.org_member.findUnique({
        where: {
          member_id_org_id: {
            member_id: userId,
            org_id: orgId,
          },
        },
        select: {
          id: true,
        },
      });

      if (!orgMembership) {
        return emitSocketError(
          socket,
          "You do not have membership access to this organization",
        );
      }

      const membershipRoom = `org_member_${orgMembership.id}`;

      if (socket.rooms.has(membershipRoom)) {
        return;
      }

      await socket.join(membershipRoom);

      socket.data.joined.orgMembers.add(orgMembership.id);
      userData.orgMembers.add(orgMembership.id);
    } catch (error) {
      console.error("[Socket] join_org_member failed:", error.message);

      emitSocketError(
        socket,
        "Unable to join the organization-member room right now",
      );
    }
  });


  socket.on("join_proj", async ({ id } = {}) => {
    const projectId = Number(id);

    if (!isValidId(projectId)) {
      return emitSocketError(socket, "Invalid project ID");
    }

    const room = `project_${projectId}`;

    if (socket.rooms.has(room)) {
      return;
    }

    try {
      if (!(await canAccessProject(userId, projectId))) {
        return emitSocketError(
          socket,
          "You do not have access to this project",
        );
      }

      const limited = await isSocketJoinRateLimited(
        socket,
        userId,
        "join_project",
        30,
        "Too many project joins.",
      );

      if (limited) {
        return;
      }

      await socket.join(room);

      socket.data.joined.projects.add(projectId);
      userData.projects.add(projectId);
    } catch (error) {
      console.error("[Socket] join_proj failed:", error.message);

      emitSocketError(
        socket,
        "Unable to join the project room right now",
      );
    }
  });


  socket.on("join_task", async ({ id } = {}) => {
    const taskId = Number(id);

    if (!isValidId(taskId)) {
      return emitSocketError(socket, "Invalid task ID");
    }

    const room = `task_${taskId}`;

    if (socket.rooms.has(room)) {
      return;
    }

    try {
      if (!(await canAccessTask(userId, taskId))) {
        return emitSocketError(
          socket,
          "You do not have access to this task",
        );
      }

      const limited = await isSocketJoinRateLimited(
        socket,
        userId,
        "join_task",
        50,
        "Too many task joins.",
      );

      if (limited) {
        return;
      }

      await socket.join(room);

      socket.data.joined.tasks.add(taskId);
      userData.tasks.add(taskId);
    } catch (error) {
      console.error("[Socket] join_task failed:", error.message);

      emitSocketError(
        socket,
        "Unable to join the task room right now",
      );
    }
  });


  socket.on("disconnect", () => {
    const currentUserData = userSockets.get(userId);

    if (!currentUserData) {
      return;
    }

    currentUserData.sockets.delete(socket.id);

    if (currentUserData.sockets.size === 0) {
      userSockets.delete(userId);
      return;
    }

    syncUserRoomSets(currentUserData);
  });
});


server.listen(port, "0.0.0.0", () => {
  console.log(`Server running on port ${port}`);
});

export { io };