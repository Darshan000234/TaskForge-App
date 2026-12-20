// Backend/src/utils/generateTokens.js

import jwt from "jsonwebtoken";
import { v4 as uuidv4 } from "uuid";
import crypto from "crypto";
import { redis } from "../config/redis.js";
import { refreshCookieOptions } from "./authCookies.js";
import { AppError } from "./AppError.js";
import { asyncHandler } from "../middlewares/asyncHandler.js";

const ACCESS_EXPIRY = "15m";
const REFRESH_EXPIRY = 7 * 24 * 60 * 60;

export const generateAccessToken = (user) =>
  jwt.sign(
    { id: user.id, email: user.email },
    process.env.JWT_ACCESS_TOKEN,
    { expiresIn: ACCESS_EXPIRY },
  );

export const generateRefreshToken = async (user) => {
  const jti = uuidv4();

  const token = jwt.sign(
    { id: user.id, email: user.email, jti },
    process.env.JWT_REFRESH_TOKEN,
    { expiresIn: "7d" },
  );

  const key = crypto.createHash("sha256").update(jti).digest("hex");

  await redis.set(key, String(user.id), "EX", REFRESH_EXPIRY);

  return token;
};

export const refreshToken = asyncHandler(async (req, res) => {
  const token = req.cookies?.refreshToken;

  if (!token) {
    throw new AppError("Refresh token required", 401, "REFRESH_REQUIRED");
  }

  let decoded;

  try {
    decoded = jwt.verify(token, process.env.JWT_REFRESH_TOKEN);
  } catch {
    throw new AppError(
      "Invalid or expired refresh token",
      401,
      "INVALID_REFRESH_TOKEN",
    );
  }

  if (
    !decoded ||
    typeof decoded.id !== "number" ||
    typeof decoded.jti !== "string"
  ) {
    throw new AppError(
      "Invalid refresh token",
      401,
      "INVALID_REFRESH_TOKEN",
    );
  }

  const key = crypto.createHash("sha256").update(decoded.jti).digest("hex");

  // Lua makes "check token exists and consume it" atomic in Redis.
  const consumed = await redis.eval(
    `
      if redis.call("EXISTS", KEYS[1]) == 1 then
        return redis.call("DEL", KEYS[1])
      end
      return 0
    `,
    1,
    key,
  );

  if (consumed !== 1) {
    throw new AppError(
      "Refresh token has already been used or revoked",
      401,
      "REFRESH_TOKEN_REUSED",
    );
  }

  // Confirm the token is still associated with an existing account.
  const userId = Number(decoded.id);

  const user = await (await import("../config/prisma.js")).default.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true },
  });

  if (!user || user.email !== decoded.email) {
    throw new AppError("User no longer exists", 401, "USER_NOT_FOUND");
  }

  const accessToken = generateAccessToken(user);
  const newRefreshToken = await generateRefreshToken(user);

  res.cookie("refreshToken", newRefreshToken, refreshCookieOptions);

  return res.status(200).json({ accesstoken: accessToken });
});