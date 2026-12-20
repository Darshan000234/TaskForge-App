import { expect, it } from "vitest";
import request from "supertest";
import express from "express";

it("runs an Express request inside the test process", async () => {
  const app = express();
  app.get("/health", (_req, res) => res.json({ status: "ok" }));
  const response = await request(app).get("/health");
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ status: "ok" });
});
