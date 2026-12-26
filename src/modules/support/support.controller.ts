import type { RequestHandler } from "express";
import { HttpError } from "../../middleware/http-error";
import { supportService } from "./support.service";
import { supportChatRequestSchema } from "./support.validation";

export const chat: RequestHandler = async (req, res) => {
  if (!req.authUser) throw new HttpError(401, "Authentication required");
  const parsed = supportChatRequestSchema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, "Invalid support request");

  const response = await supportService.answer(parsed.data, req.authUser);
  res.status(200).json({ success: true, ...response });
};
