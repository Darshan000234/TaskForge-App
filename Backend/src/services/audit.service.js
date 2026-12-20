import prisma from "../config/prisma.js";
import { AppError } from "../utils/AppError.js";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

const parseOptionalId = (value, field) => {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  const id = Number(value);

  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new AppError(`Invalid ${field}`, 400, "INVALID_AUDIT_FILTER");
  }

  return id;
};

const parseDate = (value, field) => {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    throw new AppError(`Invalid ${field} date`, 400, "INVALID_AUDIT_DATE");
  }

  return date;
};

const normalizeString = (value, field) => {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  if (typeof value !== "string") {
    throw new AppError(`Invalid ${field}`, 400, "INVALID_AUDIT_FILTER");
  }

  const normalized = value.trim();

  if (!normalized) {
    return undefined;
  }

  if (normalized.length > 200) {
    throw new AppError(`${field} is too long`, 400, "INVALID_AUDIT_FILTER");
  }

  return normalized;
};

export class AuditService {
  /**
   * Best-effort audit log.
   *
   * Existing calls remain compatible:
   * await auditService.log({ ... });
   *
   * Pass { client: tx, throwOnError: true } inside a transaction when
   * the audit record must succeed together with the business operation.
   */
  async log(
    {
      orgId = null,
      proj_id = null,
      userId = null,
      action,
      resourceType,
      resourceId = null,
      oldValue = null,
      newValue = null,
      metadata = null,
    },
    { client = prisma, throwOnError = false } = {},
  ) {
    try {
      if (typeof action !== "string" || !action.trim()) {
        throw new AppError(
          "Audit action is required",
          400,
          "INVALID_AUDIT_ACTION",
        );
      }

      if (typeof resourceType !== "string" || !resourceType.trim()) {
        throw new AppError(
          "Audit resourceType is required",
          400,
          "INVALID_AUDIT_RESOURCE",
        );
      }

      // Prisma exposes model AuditLog using the `auditLog` delegate.
      return await client.auditLog.create({
        data: {
          orgId,
          proj_id,
          userId,
          action: action.trim(),
          resourceType: resourceType.trim(),
          resourceId:
            resourceId === undefined || resourceId === null
              ? undefined
              : String(resourceId),
          oldValue: oldValue ?? undefined,
          newValue: newValue ?? undefined,
          metadata: metadata ?? undefined,
        },
      });
    } catch (error) {
      console.error("[AuditService] Failed to write log:", {
        message: error.message,
        orgId,
        proj_id,
        userId,
        action,
        resourceType,
        resourceId,
      });

      if (throwOnError) {
        throw error;
      }

      // Preserve best-effort behavior for existing callers.
      return null;
    }
  }

  /**
   * Query audit logs with validated filters and stable cursor pagination.
   */
  async query({
    orgId,
    proj_id,
    action,
    userId,
    resourceType,
    resourceId,
    from,
    to,
    cursor,
    limit = DEFAULT_LIMIT,
  }) {
    const safeOrgId = parseOptionalId(orgId, "orgId");
    const safeProjectId = parseOptionalId(proj_id, "proj_id");
    const safeUserId = parseOptionalId(userId, "userId");

    const safeLimitNumber = Number(limit);

    if (
      !Number.isSafeInteger(safeLimitNumber) ||
      safeLimitNumber < 1
    ) {
      throw new AppError(
        "Limit must be a positive integer",
        400,
        "INVALID_AUDIT_LIMIT",
      );
    }

    const safeLimit = Math.min(safeLimitNumber, MAX_LIMIT);

    const safeAction = normalizeString(action, "action");
    const safeResourceType = normalizeString(resourceType, "resourceType");
    const safeResourceId = normalizeString(resourceId, "resourceId");

    const startDate = parseDate(from, "from");
    const endDate = parseDate(to, "to");

    if (startDate && endDate && startDate > endDate) {
      throw new AppError(
        "'from' must be before or equal to 'to'",
        400,
        "INVALID_AUDIT_DATE_RANGE",
      );
    }

    let safeCursor;

    if (cursor !== undefined && cursor !== null && cursor !== "") {
      if (typeof cursor !== "string" || !cursor.trim()) {
        throw new AppError(
          "Invalid audit cursor",
          400,
          "INVALID_AUDIT_CURSOR",
        );
      }

      safeCursor = cursor.trim();
    }

    const where = {
      ...(safeOrgId !== undefined && { orgId: safeOrgId }),
      ...(safeProjectId !== undefined && { proj_id: safeProjectId }),
      ...(safeUserId !== undefined && { userId: safeUserId }),
      ...(safeAction && { action: safeAction }),
      ...(safeResourceType && { resourceType: safeResourceType }),
      ...(safeResourceId && { resourceId: safeResourceId }),
      ...((startDate || endDate) && {
        createdAt: {
          ...(startDate && { gte: startDate }),
          ...(endDate && { lte: endDate }),
        },
      }),
    };

    const logs = await prisma.auditLog.findMany({
      where,
      take: safeLimit + 1,
      ...(safeCursor && {
        skip: 1,
        cursor: { id: safeCursor },
      }),
      // id provides deterministic ordering when timestamps are equal.
      orderBy: [
        { createdAt: "desc" },
        { id: "desc" },
      ],
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });

    const hasMore = logs.length > safeLimit;
    const page = hasMore ? logs.slice(0, safeLimit) : logs;

    return {
      logs: page,
      nextCursor: hasMore ? page[page.length - 1].id : null,
      hasMore,
    };
  }
}

export const auditService = new AuditService();