import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import auth from "../../src/middlewares/authMiddleware.js";
import chat from "../../src/routes/Chat/ChatRoute.js";
import audit from "../../src/routes/Audit/AuditRoute.js";
import tasks from "../../src/routes/Task/TaskRoute.js";
import teams from "../../src/routes/ProjectTeam/projectTeamRoute.js";
import projects from "../../src/routes/Project/projectRoute.js";
import { refreshToken } from "../../src/utils/generateTokens.js";
import db from "../../src/config/prisma.js";
import { redis } from "../../src/config/redis.js";
import { getIO } from "../../src/utils/socket.js";
import { uploadToCloudinary } from "../../src/utils/upload.js";

// Only synthetic fixtures. The test app never imports server.js or starts workers.
vi.mock("../../src/config/prisma.js", () => ({
  default: {
    task: { findUnique: vi.fn(), update: vi.fn() },
    user: { findUnique: vi.fn() },
    project: { findUnique: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    org: { findUnique: vi.fn() },
    org_member: { findUnique: vi.fn() },
    proj_member: { findUnique: vi.fn(), findMany: vi.fn() },
    task_assignee: { findUnique: vi.fn() },
    message: { findMany: vi.fn(), create: vi.fn() },
    auditLog: { findMany: vi.fn(), create: vi.fn() },
  },
}));

vi.mock("../../src/config/redis.js", () => ({
  redis: {
    get: vi.fn(),
    set: vi.fn(),
    del: vi.fn(),
    incr: vi.fn(),
    eval: vi.fn(),
  },
}));

vi.mock("../../src/queue/reminderQueue.js", () => ({
  reminderQueue: { add: vi.fn() },
}));

vi.mock("../../src/utils/upload.js", () => ({ uploadToCloudinary: vi.fn() }));
vi.mock("../../src/utils/socket.js", () => ({ getIO: vi.fn() }));
vi.mock("../../src/middlewares/RateLimiter.js", () => {
  const pass = (_req, _res, next) => next();
  return { readLimiter: pass, chatLimiter: pass, methodLimiter: pass };
});

const app = express();
app.use(express.json());
app.use("/orgs/proj", auth, projects);
app.use("/proj/team", auth, teams);
app.use("/proj/task/chat", auth, chat);
app.use("/proj/task", auth, tasks);
app.use("/audit", auth, audit);
const accessSecret = randomBytes(32).toString("hex");
const refreshSecret = randomBytes(32).toString("hex");

vi.stubEnv("JWT_ACCESS_TOKEN", accessSecret);
vi.stubEnv("JWT_REFRESH_TOKEN", refreshSecret);
afterAll(() => vi.unstubAllEnvs());

const user = (id) => ({ id, email: id + "@example.test" });
const token = (id) =>
  "Bearer " + jwt.sign(user(id), accessSecret, { expiresIn: 120 });
const get = (path, id) =>
  request(app).get(path).set("Authorization", token(id));
const post = (path, id) =>
  request(app).post(path).set("Authorization", token(id));

app.post(
  "/user/refresh",
  (req, _res, next) => {
    req.cookies = {
      refreshToken: jwt.sign({ ...user(1), jti: "fixture" }, refreshSecret, {
        expiresIn: 60,
      }),
    };
    next();
  },
  refreshToken,
);
// A minimal adapter exposes a thrown AppError status without importing a real Prisma runtime.
app.use((err, _req, res, _next) =>
  res
    .status(err.statusCode || 500)
    .json({ code: err.code, message: err.message }),
);

// 1 assigned, 2 unassigned, 3 project manager, 4 outsider, 5 organization owner.
// 6 is an organization manager with no membership in this specific project.
const example = {
  id: 11,
  name: "Sample",
  Status: "Open",
  org_id: 3,
  project_id: 7,
  dueDate: new Date("2030-06-01"),
};
const emit = vi.fn();
const rooms = [];
beforeEach(() => {
  vi.resetAllMocks();
  rooms.length = 0;
  db.org.findUnique.mockResolvedValue({ id: 3, userId: 5 });
  db.project.findUnique.mockResolvedValue({ id: 7, org_id: 3 });
  db.project.findMany.mockResolvedValue([{ id: 7, name: "Fixture" }]);
  db.project.count.mockResolvedValue(1);
  db.user.findUnique.mockResolvedValue(user(1));
  db.task.findUnique.mockResolvedValue(example);
  db.task.update.mockImplementation(async ({ data }) => ({
    ...example,
    ...data,
  }));
  db.org_member.findUnique.mockImplementation(async ({ where }) => {
    const id = where.member_id_org_id.member_id;
    if (id === 4) return null;
    return { id, role: id === 6 ? "manager" : "member" };
  });
  db.proj_member.findUnique.mockImplementation(async ({ where }) => {
    const id = where.proj_id_member_id.member_id;
    if (![1, 2, 3].includes(id)) return null;
    return { id, org_id: 3, role: id === 3 ? "manager" : "member" };
  });
  db.proj_member.findMany.mockResolvedValue([]);
  db.task_assignee.findUnique.mockImplementation(async ({ where }) =>
    where.task_id_user_id.user_id === 1
      ? { id: 12, org_id: 3, proj_id: 7 }
      : null,
  );
  db.auditLog.findMany.mockResolvedValue([]);
  db.message.findMany.mockResolvedValue([{ id: 19 }]);
  db.message.create.mockResolvedValue({ id: 20 });
  redis.get.mockResolvedValue(null);
  redis.eval.mockResolvedValue(1);
  getIO.mockReturnValue({
    to(room) {
      rooms.push(room);
      return { emit };
    },
  });
  uploadToCloudinary.mockResolvedValue({
    secure_url: "https://example.test/fixture",
  });
});

it("returns the project list to its owner through the correct router", async () => {
  const r = await get("/orgs/proj/data/3", 5);
  expect(r.status).toBe(200);
  expect(r.body.result[0].id).toBe(7);
});

it("refresh returns the accessToken property used by App.jsx and api.js", async () => {
  const r = await request(app).post("/user/refresh");
  expect(r.status).toBe(200);
  expect(typeof r.body.accessToken).toBe("string");
  expect(jwt.verify(r.body.accessToken, accessSecret).id).toBe(1);
});

it("an assigned user can update just Status using the frontend's nested id", async () => {
  const r = await post("/proj/task/update", 1).send({
    data: { id: 11, Status: "Done" },
    proj_id: 7,
  });
  expect(r.status).toBe(200);
  expect(db.task.update.mock.calls[0][0].data).toEqual({ Status: "Done" });
});

it("returns no task details to the whole project on update", async () => {
  const r = await post("/proj/task/update", 3).send({
    task_id: 11,
    data: { id: 11, Status: "Done" },
  });
  expect(r.status).toBe(200);
  // This case assumes the sample implementation uses io.to(room).emit().
  const privateProjectEvents = emit.mock.calls.filter(
    ([event], i) => rooms[i] === "project_7" && event === "updateTask",
  );
  expect(privateProjectEvents).toHaveLength(0);
});

it("the project manager can read the project's audit log", async () => {
  const r = await get("/audit?proj_id=7", 3);
  expect(r.status).toBe(200);
  expect(db.auditLog.findMany.mock.calls[0][0].where).toMatchObject({
    orgId: 3,
    proj_id: 7,
  });
});

it("the owner can read the organization audit log", async () => {
  expect((await get("/audit?orgId=3", 5)).status).toBe(200);
});

for (const [label, url, id] of [
  ["outsider reading an organization audit", "/audit?orgId=3", 4],
  ["regular member reading an organization audit", "/audit?orgId=3", 1],
  ["regular member reading a project audit", "/audit?proj_id=7", 1],
  [
    "unrelated organization manager reading a project audit",
    "/audit?proj_id=7",
    6,
  ],
]) {
  it("denies " + label + " before fetching logs", async () => {
    const r = await get(url, id);
    expect([403, 404]).toContain(r.status);
    expect(db.auditLog.findMany).not.toHaveBeenCalled();
  });
}

it("checks organization access before returning a cached task dashboard", async () => {
  redis.get.mockImplementation(async (key) =>
    key.startsWith("taskStats:") ? '{"tasks":[]}' : "0",
  );
  const r = await get("/proj/task/stats/3", 4);
  expect([403, 404]).toContain(r.status);
  expect(
    redis.get.mock.calls.some(([key]) => key.startsWith("taskStats:")),
  ).toBe(false);
});

it("an assigned member can send a discussion message", async () => {
  const r = await post("/proj/task/chat/message/sent", 1)
    .field("task_id", "11")
    .field("type", "TEXT")
    .field("content", "Fixture");
  expect(r.status).toBe(201);
  expect(db.message.create).toHaveBeenCalledTimes(1);
});

it("denies unassigned members before a discussion attachment is uploaded", async () => {
  const r = await post("/proj/task/chat/message/sent", 2)
    .field("task_id", "11")
    .field("type", "FILE")
    .attach("file", Buffer.from("fixture"), "note.txt");
  expect([403, 404]).toContain(r.status);
  expect(uploadToCloudinary).not.toHaveBeenCalled();
  expect(db.message.create).not.toHaveBeenCalled();
  expect(emit).not.toHaveBeenCalled();
});

it("regular members cannot inspect another person's task list through the bulk team route", async () => {
  const r = await get("/proj/team/7/members?memberIds=1", 2);
  expect([403, 404]).toContain(r.status);
  expect(db.proj_member.findMany).not.toHaveBeenCalled();
});
