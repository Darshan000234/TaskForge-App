import express from "express";
import multer from "multer";
import { MessageData, sentMessage } from "../../controllers/ChatController.js";
import { TaskRole } from "../../middlewares/RBACMiddleware.js";
import { chatLimiter, readLimiter } from "../../middlewares/RateLimiter.js";

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10 MB
    files: 1,
  },
});

router.get(
  "/messageData/:id",
  readLimiter,
  TaskRole("member"),
  MessageData,
);

// task_id is required in the multipart body; controller validates the real task.
router.post(
  "/message/sent",
  chatLimiter,
  TaskRole("member", req => req.body?.task_id),
  upload.single("file"),
  sentMessage,
);

export default router;