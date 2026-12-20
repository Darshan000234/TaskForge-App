import prisma from "../config/prisma.js";
import { auditService } from "../services/audit.service.js";
import { AppError } from "../utils/AppError.js";
import { asyncHandler } from "../middlewares/asyncHandler.js";
import { getOrganizationAccess } from "../middlewares/RBACMiddleware.js";

const parseOptionalId = (value, field) => {
  if (value === undefined || value === "") return null;

  const id = Number(value);

  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new AppError(`Invalid ${field}`, 400, "INVALID_ID");
  }

  return id;
};

const validateDate = (value, field) => {
  if (!value) return undefined;

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    throw new AppError(`Invalid ${field} date`, 400, "INVALID_DATE");
  }

  return date;
};

export const AuditData = asyncHandler(async (req, res) => {
  const {
    orgId: rawOrgId,
    proj_id: rawProjectId,
    action,
    resourceType,
    resourceId,
    from,
    to,
    cursor,
    limit,
  } = req.query;

  const userId = req.user.id;
  let orgId = parseOptionalId(rawOrgId, "orgId");
  const proj_id = parseOptionalId(rawProjectId, "proj_id");

  if (orgId === null && proj_id === null) {
    throw new AppError(
      "Organization ID or project ID is required",
      400,
      "AUDIT_SCOPE_REQUIRED",
    );
  }

  // Resolve and authorize the actual project exactly once.
  if (proj_id === null) {
    const access = await getOrganizationAccess(userId, orgId);

    if (!access.isOwner && access.role !== "admin") {
      throw new AppError("Forbidden", 403, "AUDIT_ACCESS_DENIED");
    }
  }
  if (proj_id !== null) {
    const project = await prisma.project.findUnique({
      where: { id: proj_id },
      select: { id: true, org_id: true },
    });

    if (!project) {
      throw new AppError("Project not found", 404, "PROJECT_NOT_FOUND");
    }

    if (orgId !== null && orgId !== project.org_id) {
      throw new AppError(
        "Project does not belong to this organization",
        400,
        "PROJECT_ORG_MISMATCH",
      );
    }

    orgId = project.org_id;

    const [orgAccess, projectMembership] = await Promise.all([
      getOrganizationAccess(userId, orgId),
      prisma.proj_member.findUnique({
        where: {
          proj_id_member_id: {
            proj_id,
            member_id: userId,
          },
        },
        select: { role: true },
      }),
    ]);

    const canReadProjectAudit =
      orgAccess.isOwner ||
      orgAccess.role === "admin" ||
      ["admin", "manager"].includes(projectMembership?.role);

    if (!canReadProjectAudit) {
      throw new AppError(
        "You cannot view this project's audit logs",
        403,
        "AUDIT_ACCESS_DENIED",
      );
    }
  }

  const start = validateDate(from, "from");
  const end = validateDate(to, "to");

  if (start && end && start > end) {
    throw new AppError(
      "The from date must not be after the to date",
      400,
      "INVALID_DATE_RANGE",
    );
  }

  const parsedLimit = limit === undefined ? 20 : Number(limit);

  if (
    !Number.isSafeInteger(parsedLimit) ||
    parsedLimit < 1 ||
    parsedLimit > 100
  ) {
    throw new AppError("Limit must be between 1 and 100", 400, "INVALID_LIMIT");
  }

  const parsedCursor =
    typeof cursor === "string" && cursor.trim() ? cursor.trim() : undefined;

  const result = await auditService.query({
    orgId,
    proj_id,
    action,
    resourceType,
    resourceId,
    from: start,
    to: end,
    cursor: parsedCursor,
    limit: parsedLimit,
  });

  return res.status(200).json(result);
});
