import { PaymentStatus, Prisma } from "@prisma/client";
import { prisma } from "../../config/database";
import { HttpError } from "../../middleware/http-error";
import type { PaymentWebhookPayload } from "./payment.validation";

interface PaymentEventResult {
  eventId: string;
  orderId: string;
  status: PaymentStatus;
  duplicate: boolean;
}

const isSamePaymentEvent = (
  payment: { orderId: string; amount: Prisma.Decimal; status: PaymentStatus },
  payload: PaymentWebhookPayload,
): boolean =>
  payment.orderId === payload.data.order_id &&
  payment.amount.equals(new Prisma.Decimal(payload.data.amount.toString())) &&
  payment.status === PaymentStatus.SUCCEEDED;

export const processPaymentSucceeded = async (
  payload: PaymentWebhookPayload,
): Promise<PaymentEventResult> => {
  try {
    return await prisma.$transaction(async (transaction) => {
      const lockedOrders = await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT "id"
        FROM "Order"
        WHERE "id" = ${payload.data.order_id}::uuid
        FOR UPDATE
      `;
      if (lockedOrders.length === 0) {
        throw new HttpError(404, "Order not found");
      }

      const order = await transaction.order.findUnique({
        where: { id: payload.data.order_id },
        select: { id: true, total: true },
      });
      if (!order) throw new HttpError(404, "Order not found");

      const existingEvent = await transaction.payment.findUnique({
        where: { providerEventId: payload.id },
        select: {
          orderId: true,
          amount: true,
          status: true,
        },
      });
      if (existingEvent) {
        if (!isSamePaymentEvent(existingEvent, payload)) {
          throw new HttpError(409, "Payment event ID was already used");
        }
        return {
          eventId: payload.id,
          orderId: payload.data.order_id,
          status: existingEvent.status,
          duplicate: true,
        };
      }

      const amount = new Prisma.Decimal(payload.data.amount.toString());
      if (!amount.equals(order.total)) {
        throw new HttpError(422, "Payment amount does not match order total");
      }

      const alreadyPaid = await transaction.payment.findFirst({
        where: {
          orderId: payload.data.order_id,
          status: PaymentStatus.SUCCEEDED,
        },
        select: { providerEventId: true },
      });
      if (alreadyPaid) {
        throw new HttpError(409, "Order has already been paid");
      }

      await transaction.payment.create({
        data: {
          orderId: payload.data.order_id,
          providerEventId: payload.id,
          amount,
          status: PaymentStatus.SUCCEEDED,
        },
      });

      return {
        eventId: payload.id,
        orderId: payload.data.order_id,
        status: PaymentStatus.SUCCEEDED,
        duplicate: false,
      };
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      const existingEvent = await prisma.payment.findUnique({
        where: { providerEventId: payload.id },
        select: {
          orderId: true,
          amount: true,
          status: true,
        },
      });
      if (existingEvent && isSamePaymentEvent(existingEvent, payload)) {
        return {
          eventId: payload.id,
          orderId: payload.data.order_id,
          status: existingEvent.status,
          duplicate: true,
        };
      }
      if (existingEvent) {
        throw new HttpError(409, "Payment event ID was already used");
      }
    }
    throw error;
  }
};
