import type { RequestHandler } from "express";
import { HttpError } from "../../middleware/http-error";
import { getUserProfile, loginUser, registerUser } from "./auth.service";
import { loginSchema, registerSchema } from "./auth.validation";

export const register: RequestHandler = async (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    throw new HttpError(400, "Invalid registration request");
  }

  const user = await registerUser(parsed.data);
  res.status(201).json({ success: true, user });
};

export const login: RequestHandler = async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    throw new HttpError(400, "Invalid login request");
  }

  const result = await loginUser(parsed.data);
  res.status(200).json({ success: true, ...result });
};

export const me: RequestHandler = async (req, res) => {
  if (!req.authUser) {
    throw new HttpError(401, "Authentication required");
  }

  const user = await getUserProfile(req.authUser.id);
  res.status(200).json({ success: true, user });
};
