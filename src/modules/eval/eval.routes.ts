import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { createActors } from "./eval.controller";

const createEvalRateLimit = () => rateLimit({
  windowMs: 60_000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => {
    res.status(429).json({
      success: false,
      error: { code: "RATE_LIMITED", message: "Too many evaluation requests" },
    });
  },
});

export const createEvalRouter = (enabled: boolean): Router => {
  const router = Router();
  if (enabled) router.post("/actors", createEvalRateLimit(), createActors);
  return router;
};
