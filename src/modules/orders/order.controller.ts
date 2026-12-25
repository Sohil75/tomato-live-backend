import type { RequestHandler } from "express";
import { HttpError } from "../../middleware/http-error";
import {
  createOrder,
  getOrder,
  updateOrderStatus,
} from "./order.service";
import {
  createOrderSchema,
  idempotencyKeySchema,
  orderIdSchema,
  orderStatusSchema,
} from "./order.validation";

const authenticatedUser = (req: Parameters<RequestHandler>[0]) => {
  if (!req.authUser) {
    throw new HttpError(401, "Authentication required");
  }
  return req.authUser;
};

const parseOrderId = (value: unknown) => {
  const parsed = orderIdSchema.safeParse(value);
  if (!parsed.success) {
    throw new HttpError(400, "Invalid order ID");
  }
  return parsed.data;
};

export const create: RequestHandler = async (req, res) => {
  const user = authenticatedUser(req);
  const parsedBody = createOrderSchema.safeParse(req.body);
  const parsedKey = idempotencyKeySchema.safeParse(
    req.header("Idempotency-Key"),
  );

  if (!parsedBody.success || !parsedKey.success) {
    throw new HttpError(400, "Invalid order creation request");
  }

  const order = await createOrder(user.id, parsedKey.data, parsedBody.data);
  res.status(201).json({
    success: true,
    order: {
      id: order.id,
      status: order.status,
      total: order.total.toFixed(2),
    },
  });
};

export const get: RequestHandler = async (req, res) => {
  const user = authenticatedUser(req);
  const order = await getOrder(parseOrderId(req.params.id), user);
  res.status(200).json({ success: true, order });
};

export const updateStatus: RequestHandler = async (req, res) => {
  const user = authenticatedUser(req);
  const orderId = parseOrderId(req.params.id);
  const parsedBody = orderStatusSchema.safeParse(req.body);

  if (!parsedBody.success) {
    throw new HttpError(400, "Invalid order status request");
  }

  const order = await updateOrderStatus(orderId, user, parsedBody.data.status);
  res.status(200).json({ success: true, order });
};
