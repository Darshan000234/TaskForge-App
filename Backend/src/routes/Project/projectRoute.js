import express from "express";

import {
  projData,
  addProject,
  projectDelete,
  reassignProject,
  OneProjData,
  getMember,
  UpdateProject,
  userData,
  ManagerData,
} from "../../controllers/ProjController.js";

import {
  OrgRole,
  ProjectRole,
} from "../../middlewares/RBACMiddleware.js";

import {
  methodLimiter,
} from "../../middlewares/RateLimiter.js";

const router = express.Router();

router.use(methodLimiter);

// Create a project
router.post("/", OrgRole("admin"), addProject);

// Update a project
router.put("/update", ProjectRole("manager"), UpdateProject);

// Reassign a project
router.patch("/:id/reassign", ProjectRole("admin"), reassignProject);

// Delete a project
router.delete("/:id", ProjectRole("admin"), projectDelete);

// Get a single project
router.get("/one/:id", ProjectRole("member"), OneProjData);

// Get current user's project membership
router.get("/user/:id", ProjectRole("member"), userData);

// Get organization's accessible projects
router.get("/data/:orgId", OrgRole("member"), projData);

// Get project members
router.get("/members/:id/:org_id", ProjectRole("admin"), getMember);

// Get manager data
router.get(
  "/managerData/:proj_id/:org_id",
  ProjectRole("admin"),
  ManagerData,
);

export default router;