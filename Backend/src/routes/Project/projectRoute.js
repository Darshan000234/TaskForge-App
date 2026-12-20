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
  TaskRole,
} from "../../middlewares/RBACMiddleware.js";
import { methodLimiter } from "../../middlewares/RateLimiter.js";

const router = express.Router();

router.use(methodLimiter);

// Team list: any project member with access.
router.get("/:id", ProjectRole("member"), TeamData);

// This response includes other members' assigned tasks.
// Limit viewing these lists to project admins/managers.
router.get("/:id/members", ProjectRole("manager"), manyTeamData);

// Remove project membership.
router.post("/:id/delete", ProjectRole("manager"), DeleteMember);

// Remove one user's assignment from a specific task.
// The controller receives task_id, so authorize by task ID.
router.post("/delete/task", TaskRole("manager"), deleteTask);

// View tasks for a member; controller checks whether the caller
// can view that member's task list.
router.get(
  "/member/:proj_id/:member_id",
  ProjectRole("member"),
  teamTaskData,
);

export default router;