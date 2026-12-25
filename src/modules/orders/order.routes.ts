import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { create, get, updateStatus } from "./order.controller";

export const orderRouter = Router();

orderRouter.post("/", authenticate, authorize("CUSTOMER"), create);
orderRouter.get("/:id", authenticate, get);
orderRouter.post("/:id/status", authenticate, updateStatus);
