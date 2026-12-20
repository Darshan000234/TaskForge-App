import prisma from "../config/prisma.js";
import { redis } from "../config/redis.js";
import { AppError } from "../utils/AppError.js";
import { asyncHandler } from "../middlewares/asyncHandler.js";

export const EditUsername = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const username =
    typeof req.body?.username === "string"
      ? req.body.username.trim()
      : "";

  if (!username) {
    throw new AppError(
      "Username is required",
      400,
      "USERNAME_REQUIRED",
    );
  }

  if (username.length > 20) {
    throw new AppError(
      "Username must be 20 characters or fewer",
      400,
      "USERNAME_TOO_LONG",
    );
  }

  // Avoid returning fields not needed by this endpoint.
  const existingUser = await prisma.user.findUnique({
    where: { name: username },
    select: { id: true },
  });

  if (existingUser && existingUser.id !== userId) {
    throw new AppError(
      "Username already exists",
      409,
      "USERNAME_EXISTS",
    );
  }

  let user;

  try {
    user = await prisma.user.update({
      where: { id: userId },
      data: { name: username },
      select: {
        id: true,
        name: true,
        email: true,
      },
    });
  } catch (error) {
    // The pre-check alone does not prevent two concurrent requests from
    // choosing the same name. The database unique constraint does.
    if (error.code === "P2002") {
      throw new AppError(
        "Username already exists",
        409,
        "USERNAME_EXISTS",
      );
    }

    throw error;
  }

  await redis.del(`user:${userId}`);

  return res.status(200).json({
    message: "Username updated successfully",
    data: user,
  });
});