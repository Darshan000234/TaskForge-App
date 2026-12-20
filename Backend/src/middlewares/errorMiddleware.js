import { Prisma } from "@prisma/client";
import { AppError } from "../utils/AppError.js";

export const notFoundHandler = (req, res, next) => {
  next(
    new AppError(
      `Route not found: ${req.method} ${req.originalUrl}`,
      404,
      "ROUTE_NOT_FOUND",
    ),
  );
};

export const errorMiddleware = (error, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }

  let statusCode = error.statusCode || 500;
  let message = error.message || "Internal server error";
  let code = error.code || "INTERNAL_ERROR";

  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === "P2002") {
      statusCode = 409;
      message = "A record with this value already exists";
      code = "DUPLICATE_RECORD";
    } else if (error.code === "P2025") {
      statusCode = 404;
      message = "Requested record was not found";
      code = "RECORD_NOT_FOUND";
    } else {
      statusCode = 400;
      message = "Database operation failed";
      code = "DATABASE_ERROR";
    }
  }

  if (statusCode >= 500) {
    console.error("Request failed:", {
      method: req.method,
      path: req.originalUrl,
      error: error.message,
      stack: process.env.NODE_ENV !== "production"
        ? error.stack
        : undefined,
    });

    message = "Internal server error";
    code = "INTERNAL_ERROR";
  }

  return res.status(statusCode).json({
    success: false,
    message,
    code,
    ...(process.env.NODE_ENV !== "production" && statusCode >= 500
      ? { debugMessage: error.message }
      : {}),
  });
};