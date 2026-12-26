import type { RequestHandler, Response } from "express";
import { OrderStatus } from "@prisma/client";
import type { AuthenticatedUser } from "../../middleware/authenticate";
import { HttpError } from "../../middleware/http-error";
import { getVisibleOrder } from "./order-access";
import {
  getOrderTrackingSnapshot,
  subscribeToOrderTracking,
  TRACKING_HEARTBEAT_MS,
  type TrackingEvent,
} from "./order-tracking.service";
import { orderIdSchema } from "./order.validation";

const terminalStatuses = new Set<OrderStatus>([
  OrderStatus.DELIVERED,
  OrderStatus.CANCELLED,
]);
const isTerminalStatus = (status: unknown): boolean =>
  status === OrderStatus.DELIVERED || status === OrderStatus.CANCELLED;

const writeEvent = (
  response: Response,
  eventName: string,
  data: Record<string, unknown>,
): boolean =>
  response.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);

const isTrackingEvent = (event: TrackingEvent): boolean =>
  event.event === "status" ||
  event.event === "location" ||
  event.event === "tracking-error";

export const trackOrder: RequestHandler = async (req, res) => {
  const requester: AuthenticatedUser | undefined = req.authUser;
  if (!requester) throw new HttpError(401, "Authentication required");
  const parsedOrderId = orderIdSchema.safeParse(req.params.id);
  if (!parsedOrderId.success) throw new HttpError(400, "Invalid order ID");
  const orderId = parsedOrderId.data;

  await getVisibleOrder(orderId, requester);

  let closed = false;
  let snapshotSent = false;
  let unsubscribe: (() => Promise<void>) | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  const pendingEvents: TrackingEvent[] = [];

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    req.off("aborted", cleanup);
    res.off("close", cleanup);
    res.off("error", cleanup);
    if (unsubscribe) {
      void unsubscribe().catch((error: unknown) => {
        console.error(`Could not clean up tracking for order ${orderId}:`, error);
      });
    }
  };

  const sendTrackingEvent = (event: TrackingEvent): void => {
    if (closed || !isTrackingEvent(event)) return;
    if (!snapshotSent) {
      if (event.event === "location") {
        const previousLocation = pendingEvents.findIndex(
          (pendingEvent) => pendingEvent.event === "location",
        );
        if (previousLocation >= 0) pendingEvents.splice(previousLocation, 1);
      }
      if (pendingEvents.length >= 50) {
        cleanup();
        if (res.headersSent && !res.writableEnded) {
          writeEvent(res, "tracking-error", {
            orderId,
            message: "Tracking updates exceeded the stream buffer",
            timestamp: new Date().toISOString(),
          });
          res.end();
        }
        return;
      }
      pendingEvents.push(event);
      return;
    }
    if (!writeEvent(res, event.event, event.data)) {
      cleanup();
      res.end();
      return;
    }
    if (event.event === "tracking-error") {
      cleanup();
      res.end();
      return;
    }
    if (
      event.event === "status" &&
      isTerminalStatus(event.data.status)
    ) {
      cleanup();
      res.end();
    }
  };

  req.on("aborted", cleanup);
  res.on("close", cleanup);
  res.on("error", cleanup);

  try {
    unsubscribe = await subscribeToOrderTracking(orderId, sendTrackingEvent);
    if (closed) {
      await unsubscribe();
      return;
    }

    res.status(200);
    res.set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();

    const snapshot = await getOrderTrackingSnapshot(orderId, requester);
    if (closed) return;
    if (!snapshot) throw new HttpError(404, "Order not found");

    if (!writeEvent(res, "snapshot", snapshot)) {
      cleanup();
      res.end();
      return;
    }
    snapshotSent = true;

    for (const event of pendingEvents.splice(0)) {
      sendTrackingEvent(event);
      if (closed) return;
    }

    if (terminalStatuses.has(snapshot.status)) {
      cleanup();
      res.end();
      return;
    }

    heartbeat = setInterval(() => {
      if (closed) return;
      if (!writeEvent(res, "heartbeat", { orderId, timestamp: new Date().toISOString() })) {
        cleanup();
        res.end();
      }
    }, TRACKING_HEARTBEAT_MS);
    heartbeat.unref();
  } catch (error) {
    cleanup();
    if (!res.headersSent) throw error;

    console.error(`Order tracking stream failed for order ${orderId}:`, error);
    if (!res.writableEnded) {
      writeEvent(res, "tracking-error", {
        orderId,
        message: "Tracking stream is temporarily unavailable",
        timestamp: new Date().toISOString(),
      });
      res.end();
    }
  }
};
