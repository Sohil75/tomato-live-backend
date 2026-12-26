import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { acceptOffer, listOffers, rejectOffer, updateLocation } from "./rider.controller";

export const riderRouter = Router();

riderRouter.post("/:id/location", authenticate, authorize("RIDER"), updateLocation);
riderRouter.post("/:id/offers/:offerId/accept", authenticate, authorize("RIDER"), acceptOffer);
riderRouter.post("/:id/offers/:offerId/reject", authenticate, authorize("RIDER"), rejectOffer);
riderRouter.get("/:id/offers", authenticate, authorize("RIDER"), listOffers);
