import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { authenticate } from "../../middleware/authenticate";
import { chat } from "./support.controller";

export const supportRouter = Router();

const supportRateLimit = rateLimit({
  windowMs: 60_000,
  limit: 15,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => {
    res.status(429).json({
      success: false,
      error: { code: "RATE_LIMITED", message: "Too many support requests" },
    });
  },
});

supportRouter.post("/chat", authenticate, supportRateLimit, chat);
