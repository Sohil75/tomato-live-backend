import type { RequestHandler } from "express";
import { HttpError } from "../../middleware/http-error";
import { createEvalActors } from "./eval.service";
import { evalActorsRequestSchema } from "./eval.validation";

export const createActors: RequestHandler = async (req, res) => {
  const parsed = evalActorsRequestSchema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, "Invalid evaluation actor request");

  const actors = await createEvalActors(parsed.data);
  res.setHeader("Cache-Control", "no-store");
  res.status(201).json({
    success: true,
    counts: {
      customers: actors.customers.length,
      restaurants: actors.restaurants.length,
      riders: actors.riders.length,
    },
    actors,
  });
};
