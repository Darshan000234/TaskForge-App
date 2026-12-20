// Backend/src/middlewares/authMiddleware.js

import jwt from "jsonwebtoken";
import { AppError } from "../utils/AppError.js";
import { asyncHandler } from "./asyncHandler.js";

const authMiddleware = asyncHandler(async (req, res, next) => {
  const header = req.headers.authorization;
  const [scheme, token] = header?.split(" ") ?? [];

  if (scheme !== "Bearer" || !token) {
    throw new AppError("Unauthorized", 401, "UNAUTHORIZED");
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_ACCESS_TOKEN);

    if (!Number.isSafeInteger(decoded.id) || decoded.id <= 0) {
      throw new Error("Invalid user ID in token");
    }

    req.user = {
      id: decoded.id,
      email: decoded.email,
    };

    next();
  } catch {
    throw new AppError("Invalid or expired token", 401, "INVALID_TOKEN");
  }
});

export default authMiddleware;