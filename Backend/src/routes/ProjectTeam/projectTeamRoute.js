import express from "express";
import {
  TeamData,
  DeleteMember,
  deleteTask,
  manyTeamData,
  teamTaskData,
} from "../../controllers/TeamController.js";
import {
  ProjectRole,
} from "../../middlewares/RBACMiddleware.js";
import { methodLimiter } from "../../middlewares/RateLimiter.js";

const router = express.Router();

router.use(methodLimiter);

// Project team data: all project members with access can view.
router.get("/:id", ProjectRole("member"), TeamData);
router.get("/:id/members", ProjectRole("manager"), manyTeamData);

// Remove a project member or remove an assignee from a task:
// admin/manager only.
router.post("/:id/delete", ProjectRole("manager"), DeleteMember);
router.post("/delete/task", ProjectRole("manager"), deleteTask);

// Task assignments for a particular project member.
// Controller validates both project access and the requested member.
router.get("/member/:proj_id/:member_id", ProjectRole("member"), teamTaskData);

export default router;