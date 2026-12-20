// Backend/src/routes/User/inviteRoute.js
import express from "express";
import {
  inviteData,
  sendInvite,
  acceptInvite,
  rejectInvite,
  DeleteInvite,
} from "../../controllers/InviteController.js";
import { OrgRole } from "../../middlewares/RBACMiddleware.js";
import {
  methodLimiter,
  sensitiveLimiter,
  readLimiter,
} from "../../middlewares/RateLimiter.js";

const router = express.Router();

// Organization admin / owner can invite users.
// The controller also validates the target organization.
router.post("/", methodLimiter, sendInvite);

// A user can read only their own received invitations.
router.get("/data", readLimiter, inviteData);

// Only the addressed recipient can accept or reject.
router.post("/:id/accept", sensitiveLimiter, acceptInvite);
router.post("/:id/reject", sensitiveLimiter, rejectInvite);

// Only organization admin / owner can delete a pending invitation
// or remove an existing member using this endpoint.
router.delete("/delete/:id", methodLimiter, DeleteInvite);

export default router;