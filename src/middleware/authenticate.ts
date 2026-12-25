import type { UserRole } from "@prisma/client";
import type { RequestHandler } from "express";
import jwt from "jsonwebtoken";
import { env } from "../config/env";

export interface AuthenticatedUser {
  id: string;
  role: UserRole;
}

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthenticatedUser;
    }
  }
}

const userRoles = new Set(["CUSTOMER", "RESTAURANT", "RIDER", "ADMIN"]);

const isUserRole = (role: unknown): role is UserRole =>
  typeof role === "string" && userRoles.has(role);

const unauthorized = (
  res: Parameters<RequestHandler>[1],
  message: string,
): void => {
  res.status(401).json({
    success: false,
    error: { code: "UNAUTHORIZED", message },
  });
};

export const authenticate: RequestHandler = (req, res, next) => {
  const authorization = req.header("Authorization");
  const match = authorization?.match(/^Bearer\s+(\S+)$/i);

  if (!match) {
    unauthorized(res, "Authentication required");
    return;
  }

  try {
    const payload = jwt.verify(match[1], env.JWT_SECRET, {
      algorithms: ["HS256"],
    });

    if (
      typeof payload === "string" ||
      typeof payload.sub !== "string" ||
      !isUserRole(payload.role)
    ) {
      unauthorized(res, "Invalid or expired token");
      return;
    }

    req.authUser = { id: payload.sub, role: payload.role };
    next();
  } catch {
    unauthorized(res, "Invalid or expired token");
  }
};
