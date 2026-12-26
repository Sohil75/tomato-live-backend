import { createHmac, timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";
import { env } from "../../config/env";
import { HttpError } from "../../middleware/http-error";
import {
  paymentWebhookPayloadSchema,
  type PaymentWebhookPayload,
} from "./payment.validation";
import { processPaymentSucceeded } from "./payment.service";

export const WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 5 * 60;

const parseSignatureHeader = (
  signatureHeader: string | undefined,
): { timestamp: string; signature: Buffer } => {
  const match = signatureHeader?.match(/^\s*t=(\d+),\s*v1=([a-fA-F0-9]{64})\s*$/);
  if (!match) throw new HttpError(401, "Invalid webhook signature");

  const timestampSeconds = Number(match[1]);
  if (!Number.isSafeInteger(timestampSeconds)) {
    throw new HttpError(401, "Invalid webhook signature");
  }
  if (
    Math.abs(Math.floor(Date.now() / 1000) - timestampSeconds) >
    WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS
  ) {
    throw new HttpError(401, "Webhook signature timestamp expired");
  }

  return {
    timestamp: match[1],
    signature: Buffer.from(match[2], "hex"),
  };
};

export const verifyWebhookSignature = (
  signatureHeader: string | undefined,
  rawBody: Buffer,
): boolean => {
  const { timestamp, signature } = parseSignatureHeader(signatureHeader);
  const expectedSignature = createHmac("sha256", env.WEBHOOK_SECRET)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest();
  return signature.length === expectedSignature.length &&
    timingSafeEqual(signature, expectedSignature);
};

const parseWebhookPayload = (rawBody: unknown): PaymentWebhookPayload => {
  if (!Buffer.isBuffer(rawBody)) {
    throw new HttpError(400, "Webhook body must be JSON");
  }

  let json: unknown;
  try {
    json = JSON.parse(rawBody.toString("utf8"));
  } catch {
    throw new HttpError(400, "Invalid webhook JSON");
  }

  const parsed = paymentWebhookPayloadSchema.safeParse(json);
  if (!parsed.success) {
    throw new HttpError(400, "Invalid payment webhook payload");
  }
  return parsed.data;
};

export const paymentWebhook: RequestHandler = async (req, res) => {
  const signatureHeader = req.header("X-Signature");
  if (!signatureHeader) throw new HttpError(401, "Webhook signature required");
  if (!Buffer.isBuffer(req.body)) {
    throw new HttpError(400, "Webhook body must be JSON");
  }

  if (!verifyWebhookSignature(signatureHeader, req.body)) {
    throw new HttpError(401, "Invalid webhook signature");
  }

  const payload = parseWebhookPayload(req.body);
  const result = await processPaymentSucceeded(payload);
  res.status(200).json({
    success: true,
    duplicate: result.duplicate,
    payment: {
      eventId: result.eventId,
      orderId: result.orderId,
      status: result.status,
    },
  });
};
