import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { create, get, updateStatus } from "./order.controller";
import { trackOrder } from "./order-tracking.controller";

export const orderRouter = Router();

orderRouter.post("/", authenticate, authorize("CUSTOMER"), create);
orderRouter.get("/:id", authenticate, get);
orderRouter.get("/:id/track", authenticate, trackOrder);
orderRouter.post("/:id/status", authenticate, updateStatus);
