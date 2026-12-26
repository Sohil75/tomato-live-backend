import type { RequestHandler } from "express";
import { HttpError } from "../../middleware/http-error";
import {
  acceptDispatchOffer,
  getRiderOffers,
  rejectDispatchOffer,
  updateRiderLocation,
} from "../dispatch/dispatch.service";
import { publishRiderLocationUpdate } from "../orders/order-tracking.service";
import { offerIdSchema, riderIdSchema, riderLocationSchema } from "./rider.validation";

const authenticatedUser = (req: Parameters<RequestHandler>[0]) => {
  if (!req.authUser) throw new HttpError(401, "Authentication required");
  return req.authUser;
};

const parseRiderId = (value: unknown) => {
  const parsed = riderIdSchema.safeParse(value);
  if (!parsed.success) throw new HttpError(400, "Invalid rider ID");
  return parsed.data;
};

const parseOfferId = (value: unknown) => {
  const parsed = offerIdSchema.safeParse(value);
  if (!parsed.success) throw new HttpError(400, "Invalid offer ID");
  return parsed.data;
};

export const updateLocation: RequestHandler = async (req, res) => {
  const user = authenticatedUser(req);
  const riderId = parseRiderId(req.params.id);
  const parsed = riderLocationSchema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, "Invalid location");
  const location = await updateRiderLocation(
    user.id,
    riderId,
    parsed.data.latitude,
    parsed.data.longitude,
  );
  await publishRiderLocationUpdate(
    riderId,
    parsed.data.latitude,
    parsed.data.longitude,
    location.lastSeenAt,
  );
  res.status(200).json({ success: true, location });
};

export const acceptOffer: RequestHandler = async (req, res) => {
  const user = authenticatedUser(req);
  const riderId = parseRiderId(req.params.id);
  const offerId = parseOfferId(req.params.offerId);
  const accepted = await acceptDispatchOffer(user.id, riderId, offerId);
  res.status(200).json({ success: true, offer: accepted });
};

export const rejectOffer: RequestHandler = async (req, res) => {
  const user = authenticatedUser(req);
  const riderId = parseRiderId(req.params.id);
  const offerId = parseOfferId(req.params.offerId);
  const rejected = await rejectDispatchOffer(user.id, riderId, offerId);
  res.status(200).json({ success: true, offer: rejected });
};

export const listOffers: RequestHandler = async (req, res) => {
  const user = authenticatedUser(req);
  const riderId = parseRiderId(req.params.id);
  const offers = await getRiderOffers(user.id, riderId);
  res.status(200).json({
    offers: offers.map((offer) => ({
      offer_id: offer.id,
      order_id: offer.orderId,
    })),
  });
};
