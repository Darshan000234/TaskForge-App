import express from "express";
import {
  TaskData,
  AddTask,
  DeleteTask,
  OneTaskData,
  RemoveMemeber,
  addmember,
  addmemberData,
  UpdateTask,
  StatsData,
  getTaskAssignees,
} from "../../controllers/TaskController.js";
import {
  ProjectRole,
  TaskRole,
} from "../../middlewares/RBACMiddleware.js";
import { methodLimiter } from "../../middlewares/RateLimiter.js";

const router = express.Router();

router.use(methodLimiter);

// Project ID routes
router.get("/stats/:id", StatsData); // id is org_id; controller validates membership
router.get("/:proj_id", ProjectRole("member"), TaskData);

// Task-specific reads
router.get("/:id/one", TaskRole("member"), OneTaskData);
router.get("/:id/assignees", TaskRole("member"), getTaskAssignees);

// Project-level creation: admin/manager only
router.post("/add", ProjectRole("manager"), AddTask);

// Task-level destructive and assignment operations: admin/manager only
router.post("/delete",  TaskRole("member", req => req.body?.data?.id), DeleteTask);
router.get(
  "/:id/addmemberdata/:proj_id/:org_id",
  ProjectRole("manager"),
  addmemberData,
);
router.post("/:id/addmember", TaskRole("manager"), addmember);
router.post("/:id/removemember", TaskRole("manager"), RemoveMemeber);

// Manager/admin may edit all task fields.
// A regular member may change only Status; controller enforces the whitelist.
router.post("/update",  TaskRole("member", req => req.body?.data?.id), UpdateTask);

export default router;