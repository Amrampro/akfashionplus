import { query } from "../config/database.js";
import { fail } from "../utils/apiResponse.js";

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return fail(res, 401, "Authentication required");
    if (!roles.includes(req.user.role))
      return fail(res, 403, "Insufficient permissions");
    return next();
  };
}

// Use after requireAuth on commercial routes. An absent grant denies access.
export function requireCommercialPermission(permission) {
  return async (req, res, next) => {
    if (!req.user) return fail(res, 401, "Authentication required");
    const [grant] = await query(
      `SELECT 1 FROM commercial_role_permissions
       WHERE role = :role AND permission = :permission`,
      { role: req.user.role, permission },
    );
    if (!grant) return fail(res, 403, "Insufficient permissions");
    return next();
  };
}
