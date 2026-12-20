// Backend/src/routes/Organization/OrgRoute.js

import express from "express";
import {
  addOrganization,
  updateOrganization,
  deleteOrganization,
  DataOrganization,
  DataOrganizationMembers,
  updateactiveOrgs,
  getActiveOrgs,
  StatsData,
  getOrgTasks,
} from "../../controllers/OrgController.js";
import {
  OrgAccess,
  OrgRole,
} from "../../middlewares/RBACMiddleware.js";
import { methodLimiter } from "../../middlewares/RateLimiter.js";
import { asyncHandler } from "../../middlewares/asyncHandler.js";
import prisma from "../../config/prisma.js";
import { AppError } from "../../utils/AppError.js";

const router = express.Router();

router.use(methodLimiter);

// The current user's organizations.
router.get("/", DataOrganization);
router.get("/activeorgs", getActiveOrgs);

// Check access in the controller too.
router.put("/activeorgs/:id", OrgAccess(), updateactiveOrgs);
router.get("/stats/:id", OrgAccess(), StatsData);
router.get("/:id/members", OrgAccess(), DataOrganizationMembers);
router.get("/:orgId/tasks", OrgAccess(), getOrgTasks);

// Existing helper route: only the signed-in user's own organization.
router.get(
  "/mine",
  asyncHandler(async (req, res) => {
    const data = await prisma.org.findFirst({
      where: { userId: req.user.id },
      select: {
        id: true,
        name: true,
        userId: true,
        member_count: true,
        proj_count: true,
        createdAt: true,
      },
    });

    if (!data) {
      throw new AppError("Organization not found", 404, "ORG_NOT_FOUND");
    }

    return res.status(200).json(data);
  }),
);

// Authenticated users can create an organization; they become its owner/admin.
router.post("/add", addOrganization);

// Admin/owner can change organization settings.
router.patch("/update", OrgRole("admin"), updateOrganization);

// Admin/owner can delete the organization. Members use this endpoint to leave.
router.delete("/delete/:org_id", OrgAccess(), deleteOrganization);

export default router;