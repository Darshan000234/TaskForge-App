// Tests only the backend's account selection and response to simulated provider data.
// No Google, database or Redis connections are made.
import { beforeEach, afterAll, vi, it, expect } from "vitest";
import express from "express";
import request from "supertest";
import axios from "axios";
import db from "../../src/config/prisma.js";

vi.mock("axios", () => ({ default: { get: vi.fn() } }));
vi.mock("bcrypt", () => ({ default: {} }));
vi.mock("../../src/config/redis.js", () => ({ redis: {} }));
vi.mock("../../src/config/prisma.js", () => ({
  default: { user: { findUnique: vi.fn(), create: vi.fn() } },
}));
vi.mock("../../src/utils/generateTokens.js", () => ({
  generateAccessToken: () => "fixture",
  generateRefreshToken: async () => "fixture",
}));
vi.stubEnv("GOOGLE_URL", "https://example.invalid/profile");

afterAll(() => vi.unstubAllEnvs());

const { google } = await import("../../src/controllers/UserController.js");
const app = express();
app.use(express.json());
app.post("/user/googleauth", google);
app.use((err, _req, res, _next) =>
  res.status(err.statusCode || 500).json({ code: err.code }),
);

const requestLogin = () =>
  request(app).post("/user/googleauth").send({ token: "fixture" });

const profile = {
  email: "a@example.test",
  name: "Alex",
  sub: "test-account",
  email_verified: true,
};

const account = {
  id: 3,
  email: profile.email,
  name: profile.name,
  googleId: profile.sub,
  authProvider: "google",
};

function selectFields(row, select) {
  return Object.fromEntries(
    Object.entries(row).filter(([key]) => !select || select[key]),
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  axios.get.mockResolvedValue({ data: profile });
  db.user.findUnique.mockImplementation(async ({ select }) =>
    selectFields(account, select),
  );
});

it("a returning Google user can log in", async () => {
  const result = await requestLogin();
  expect(result.status).toBe(200);
  expect(result.body.googleId).toBeUndefined();
});

it("a different linked Google identity is rejected when a concurrent signup wins", async () => {
  db.user.findUnique
    .mockResolvedValueOnce(null)
    .mockImplementation(async ({ select }) =>
      selectFields({ ...account, googleId: "other" }, select),
    );
  db.user.create.mockRejectedValueOnce(
    Object.assign(new Error("fixture"), { code: "P2002" }),
  );
  const result = await requestLogin();
  expect([401, 403, 409]).toContain(result.status);
  expect(result.headers["set-cookie"]).toBeUndefined();
});

it("missing email verification is rejected before account lookup for this provider contract", async () => {
  axios.get.mockResolvedValueOnce({
    data: { email: profile.email, name: profile.name, sub: profile.sub },
  });
  const result = await requestLogin();
  expect([401, 403]).toContain(result.status);
  expect(db.user.findUnique).not.toHaveBeenCalled();
});
