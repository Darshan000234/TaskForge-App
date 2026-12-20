import bcrypt from "bcrypt";
import axios from "axios";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import prisma from "../config/prisma.js";
import {
  generateAccessToken,
  generateRefreshToken,
} from "../utils/generateTokens.js";
import { getIO } from "../utils/socket.js";
import { redis } from "../config/redis.js";
import {
  refreshCookieOptions,
  clearRefreshCookieOptions,
} from "../utils/authCookies.js";
import { AppError } from "../utils/AppError.js";
import { asyncHandler } from "../middlewares/asyncHandler.js";

const GOOGLE_URL = process.env.GOOGLE_URL;

const normalizeEmail = (value) =>
  typeof value === "string" ? value.trim().toLowerCase() : "";

const normalizeUsername = (value) =>
  typeof value === "string" ? value.trim() : "";

const safeUserSelect = {
  id: true,
  name: true,
  email: true,
};

const hashRefreshJti = (jti) =>
  crypto.createHash("sha256").update(jti).digest("hex");

const setRefreshCookie = (res, token) => {
  res.cookie("refreshToken", token, refreshCookieOptions);
};

const clearRefreshCookie = (res) => {
  res.clearCookie("refreshToken", clearRefreshCookieOptions);
};

const validateRegistration = ({ Username, email, password }) => {
  const name = normalizeUsername(Username);
  const normalizedEmail = normalizeEmail(email);

  if (!name || name.length > 20) {
    throw new AppError(
      "Username must contain 1–20 characters",
      400,
      "INVALID_USERNAME",
    );
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    throw new AppError("Invalid email address", 400, "INVALID_EMAIL");
  }

  if (
    typeof password !== "string" ||
    password.length < 8 ||
    password.length > 128
  ) {
    throw new AppError(
      "Password must contain 8–128 characters",
      400,
      "INVALID_PASSWORD",
    );
  }

  return { name, email: normalizedEmail };
};

const createAuthResponse = async (user, res) => {
  const accessToken = generateAccessToken(user);
  const refreshToken = await generateRefreshToken(user);

  setRefreshCookie(res, refreshToken);

  return { accesstoken: accessToken };
};

/**
 * POST /user/signup
 */
export const registerUser = asyncHandler(async (req, res) => {
  const { Username, email, password } = req.body ?? {};
  const input = validateRegistration({ Username, email, password });

  const [emailExists, usernameExists] = await Promise.all([
    prisma.user.findUnique({
      where: { email: input.email },
      select: { id: true },
    }),
    prisma.user.findUnique({
      where: { name: input.name },
      select: { id: true },
    }),
  ]);

  if (emailExists) {
    throw new AppError("Email already exists", 409, "EMAIL_EXISTS");
  }

  if (usernameExists) {
    throw new AppError(
      "Username already exists",
      409,
      "USERNAME_EXISTS",
    );
  }

  const hashedPassword = await bcrypt.hash(password, 12);

  let user;

  try {
    user = await prisma.user.create({
      data: {
        name: input.name,
        email: input.email,
        password: hashedPassword,
        authProvider: "local",
      },
      select: safeUserSelect,
    });
  } catch (error) {
    // Handle concurrent signup requests without leaking database details.
    if (error.code === "P2002") {
      const fields = error.meta?.target ?? [];
      const field = fields.includes("email") ? "email" : "username";

      throw new AppError(
        field === "email" ? "Email already exists" : "Username already exists",
        409,
        field === "email" ? "EMAIL_EXISTS" : "USERNAME_EXISTS",
      );
    }

    throw error;
  }

  const response = await createAuthResponse(user, res);

  return res.status(201).json(response);
});

/**
 * POST /user/login
 */
export const LoginUser = asyncHandler(async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const password = req.body?.password;

  if (!email || typeof password !== "string" || !password) {
    throw new AppError(
      "Email and password are required",
      400,
      "INVALID_LOGIN_INPUT",
    );
  }

  const user = await prisma.user.findUnique({
    where: { email },
    select: {
      ...safeUserSelect,
      password: true,
    },
  });

  // Same response for unknown user and incorrect password.
  const valid =
    user?.password
      ? await bcrypt.compare(password, user.password)
      : false;

  if (!user || !valid) {
    throw new AppError(
      "Invalid email or password",
      401,
      "INVALID_CREDENTIALS",
    );
  }

  const publicUser = {
    id: user.id,
    name: user.name,
    email: user.email,
  };

  const response = await createAuthResponse(publicUser, res);

  return res.status(200).json(response);
});

/**
 * POST /user/googleauth
 */
export const google = asyncHandler(async (req, res) => {
  const { token } = req.body ?? {};

  if (typeof token !== "string" || !token) {
    throw new AppError(
      "Google token is required",
      400,
      "GOOGLE_TOKEN_REQUIRED",
    );
  }

  if (!GOOGLE_URL) {
    throw new AppError(
      "Google authentication is not configured",
      500,
      "GOOGLE_AUTH_NOT_CONFIGURED",
    );
  }

  let googleResponse;

  try {
    googleResponse = await axios.get(GOOGLE_URL, {
      headers: { Authorization: `Bearer ${token}` },
      timeout: 5000,
    });
  } catch {
    throw new AppError(
      "Invalid Google token",
      401,
      "INVALID_GOOGLE_TOKEN",
    );
  }

  const { sub, email: rawEmail, name: rawName, email_verified } =
    googleResponse.data ?? {};

  const email = normalizeEmail(rawEmail);
  const name = typeof rawName === "string" ? rawName.trim() : "";

  // Only accept profiles verified by the trusted Google user-info endpoint.
  if (!sub || !email || email_verified === false) {
    throw new AppError(
      "Google account could not be verified",
      401,
      "GOOGLE_ACCOUNT_NOT_VERIFIED",
    );
  }

  let user = await prisma.user.findUnique({
    where: { email },
    select: safeUserSelect,
  });

  if (!user) {
    const baseUsername =
      name.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12) ||
      "user";

    for (let attempt = 0; attempt < 5 && !user; attempt++) {
      const username =
        `${baseUsername}_${crypto.randomBytes(4).toString("hex")}`;

      try {
        user = await prisma.user.create({
          data: {
            name: username,
            email,
            googleId: sub,
            authProvider: "google",
            password: null,
          },
          select: safeUserSelect,
        });
      } catch (error) {
        if (error.code !== "P2002") throw error;

        // Re-check email in case another request created the user first.
        user = await prisma.user.findUnique({
          where: { email },
          select: safeUserSelect,
        });
      }
    }

    if (!user) {
      throw new AppError(
        "Unable to create the Google account",
        409,
        "GOOGLE_ACCOUNT_CREATION_CONFLICT",
      );
    }
  } else if (user.googleId && user.googleId !== sub) {
    throw new AppError(
      "Google identity does not match this account",
      409,
      "GOOGLE_ID_MISMATCH",
    );
  } else if (!user.googleId) {
    // Linking an existing email must follow your account-linking policy.
    // Do not silently attach Google identity to an unverified local account.
    throw new AppError(
      "Sign in using your existing account before linking Google",
      409,
      "ACCOUNT_LINKING_REQUIRED",
    );
  }

  const response = await createAuthResponse(user, res);

  return res.status(200).json(response);
});

/**
 * GET /user/logout
 * Logout is idempotent: an expired/missing refresh token still logs out.
 */
export const LogoutUser = asyncHandler(async (req, res) => {
  const token = req.cookies?.refreshToken;

  if (token) {
    try {
      const decoded = jwt.verify(
        token,
        process.env.JWT_REFRESH_TOKEN,
      );

      if (decoded.jti) {
        await redis.del(hashRefreshJti(decoded.jti));
      }
    } catch {
      // An invalid or expired token is already unusable.
    }
  }

  clearRefreshCookie(res);

  return res.status(200).json({ message: "Logged out" });
});

/**
 * GET /user/userdata
 */
export const userData = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const cacheKey = `user:${userId}`;

  const cached = await redis.get(cacheKey);

  if (cached) {
    return res.status(200).json({ data: JSON.parse(cached) });
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: safeUserSelect,
  });

  if (!user) {
    throw new AppError("User not found", 404, "USER_NOT_FOUND");
  }

  await redis.set(cacheKey, JSON.stringify(user), "EX", 60);

  return res.status(200).json({ data: user });
});

/**
 * DELETE /user/delete-account
 */
export const DeleteAccount = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const io = getIO();

  // Collect notification information before deletion. These queries do not
  // modify data and can safely run in parallel.
  const [user, orgMemberships, ownedOrganizations] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: safeUserSelect,
    }),
    prisma.org_member.findMany({
      where: { member_id: userId },
      select: {
        id: true,
        org_id: true,
      },
    }),
    prisma.org.findMany({
      where: { userId },
      select: { id: true },
    }),
  ]);

  if (!user) {
    throw new AppError("User not found", 404, "USER_NOT_FOUND");
  }

  // The schema cascades membership/project/task relations, but an owned
  // organization has related data and must not be deleted accidentally.
  if (ownedOrganizations.length > 0) {
    throw new AppError(
      "Transfer ownership or delete your organizations before deleting your account",
      409,
      "OWNED_ORGANIZATIONS_EXIST",
    );
  }

  await prisma.$transaction(async (tx) => {
    // Remove the user's cached active organization reference.
    await tx.user.update({
      where: { id: userId },
      data: { activeorg: null },
    });

    // Delete performs the configured onDelete cascades.
    await tx.user.delete({ where: { id: userId } });
  });

  // Redis and Socket.IO are external systems, so they cannot participate in
  // the Prisma database transaction. Perform these operations after commit.
  await redis.del(`user:${userId}`);

  for (const membership of orgMemberships) {
    io.to(`org_${membership.org_id}`).emit("member left", {
      data: {
        id: userId,
        email: user.email,
      },
    });

    io.to(`org_member_${membership.id}`).emit("member left", {
      data: {
        id: userId,
        email: user.email,
      },
    });
  }

  io.in(`user:${userId}`).disconnectSockets(true);

  clearRefreshCookie(res);

  return res.status(200).json({
    message: "Account deleted successfully",
  });
});