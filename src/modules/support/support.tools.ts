import { OrderStatus } from "@prisma/client";
import { z } from "zod";
import type { AuthenticatedUser } from "../../middleware/authenticate";
import { HttpError } from "../../middleware/http-error";
import { getVisibleOrder } from "../orders/order-access";
import { getOrderTrackingSnapshot } from "../orders/order-tracking.service";

export type DelayClassification =
  | "ON_TIME"
  | "SLIGHT_DELAY"
  | "SIGNIFICANT_DELAY"
  | "UNKNOWN";

const delayClassification = (
  classification: DelayClassification,
  basis: string,
) => ({ classification, basis });

export const classifyDeliveryDelay = (
  order: {
    status: OrderStatus;
    placedAt: Date | null;
    acceptedAt: Date | null;
    readyAt: Date | null;
    pickedUpAt: Date | null;
  },
  etaMinutes: number | null,
  now = new Date(),
) => {
  const stageStartedAt = {
    [OrderStatus.PLACED]: order.placedAt,
    [OrderStatus.ACCEPTED]: order.acceptedAt,
    [OrderStatus.READY]: order.readyAt,
    [OrderStatus.PICKED_UP]: order.pickedUpAt,
    [OrderStatus.DELIVERED]: null,
    [OrderStatus.CANCELLED]: null,
  }[order.status];

  if (
    !stageStartedAt ||
    !Number.isFinite(stageStartedAt.getTime()) ||
    stageStartedAt.getTime() > now.getTime() ||
    order.status === OrderStatus.DELIVERED ||
    order.status === OrderStatus.CANCELLED
  ) {
    return delayClassification(
      "UNKNOWN",
      "There is not enough active-order timing information to classify progress.",
    );
  }

  const elapsedMinutes =
    (now.getTime() - stageStartedAt.getTime()) / 60_000;
  if (order.status === OrderStatus.PICKED_UP && etaMinutes === null) {
    return delayClassification(
      "UNKNOWN",
      "The current rider ETA is unavailable.",
    );
  }

  const progressMinutes =
    elapsedMinutes + (order.status === OrderStatus.PICKED_UP ? etaMinutes ?? 0 : 0);
  if (progressMinutes <= 15) {
    return delayClassification(
      "ON_TIME",
      "The current active phase is within the 15-minute support triage band.",
    );
  }
  if (progressMinutes <= 30) {
    return delayClassification(
      "SLIGHT_DELAY",
      "The current active phase is within the 16-to-30-minute support triage band.",
    );
  }
  return delayClassification(
    "SIGNIFICANT_DELAY",
    "The current active phase exceeds the 30-minute support triage band.",
  );
};

export const supportToolNames = [
  "get_order_status",
  "get_order_details",
  "get_order_eta",
  "classify_delivery_delay",
] as const;

export type SupportToolName = (typeof supportToolNames)[number];

const supportToolArgumentsSchema = z
  .object({ orderId: z.string().uuid().transform((id) => id.toLowerCase()) })
  .strict();

export const supportToolDefinitions = supportToolNames.map((name) => ({
  type: "function" as const,
  function: {
    name,
    description: {
      get_order_status: "Get the current status and recorded status timestamps for an authorized order.",
      get_order_details: "Get non-personal details such as items, total, and restaurant for an authorized order.",
      get_order_eta: "Get the current ETA for an authorized order; ETA may be null.",
      classify_delivery_delay: "Classify active delivery progress from recorded timestamps and ETA.",
    }[name],
    parameters: {
      type: "object",
      properties: {
        orderId: { type: "string", format: "uuid" },
      },
      required: ["orderId"],
      additionalProperties: false,
    },
  },
}));

export const get_order_status = async (
  orderId: string,
  requester: AuthenticatedUser,
) => {
  const order = await getVisibleOrder(orderId, requester);
  return {
    order_id: order.id,
    status: order.status,
    placed_at: order.placedAt,
    accepted_at: order.acceptedAt,
    ready_at: order.readyAt,
    picked_up_at: order.pickedUpAt,
    delivered_at: order.deliveredAt,
    cancelled_at: order.cancelledAt,
  };
};

export const get_order_details = async (
  orderId: string,
  requester: AuthenticatedUser,
) => {
  const order = await getVisibleOrder(orderId, requester);
  return {
    order_id: order.id,
    status: order.status,
    total: order.total.toString(),
    placed_at: order.placedAt,
    restaurant: {
      name: order.restaurant.name,
      address: order.restaurant.address,
    },
    items: order.items.map((item) => ({
      name: item.name,
      quantity: item.quantity,
      unit_price: item.unitPrice.toString(),
    })),
  };
};

export const get_order_eta = async (
  orderId: string,
  requester: AuthenticatedUser,
) => {
  const snapshot = await getOrderTrackingSnapshot(orderId, requester);
  if (!snapshot) throw new HttpError(404, "Order not found");
  const isComplete =
    snapshot.status === OrderStatus.DELIVERED ||
    snapshot.status === OrderStatus.CANCELLED;
  return {
    order_id: orderId,
    status: snapshot.status,
    eta_minutes: isComplete ? null : snapshot.etaMinutes,
  };
};

export const classify_delivery_delay = async (
  orderId: string,
  requester: AuthenticatedUser,
) => {
  const snapshot = await getOrderTrackingSnapshot(orderId, requester);
  if (!snapshot) throw new HttpError(404, "Order not found");
  const order = snapshot.order;
  const result = classifyDeliveryDelay(
    {
      status: snapshot.status,
      placedAt: order.placedAt,
      acceptedAt: order.acceptedAt,
      readyAt: order.readyAt,
      pickedUpAt: order.pickedUpAt,
    },
    snapshot.etaMinutes,
  );
  return {
    order_id: orderId,
    status: snapshot.status,
    eta_minutes: snapshot.etaMinutes,
    ...result,
  };
};

export const executeSupportTool = async (
  name: string,
  rawArguments: string,
  requester: AuthenticatedUser,
): Promise<{ result?: unknown; error?: string }> => {
  const toolName = supportToolNames.find((candidate) => candidate === name);
  const args = supportToolArgumentsSchema.safeParse(
    (() => {
      try {
        return JSON.parse(rawArguments) as unknown;
      } catch {
        return null;
      }
    })(),
  );
  if (!toolName || !args.success) return { error: "Invalid support tool request." };

  try {
    const functions: Record<
      SupportToolName,
      (orderId: string, requester: AuthenticatedUser) => Promise<unknown>
    > = {
      get_order_status,
      get_order_details,
      get_order_eta,
      classify_delivery_delay,
    };
    return { result: await functions[toolName](args.data.orderId, requester) };
  } catch (error) {
    if (error instanceof HttpError && (error.status === 403 || error.status === 404)) {
      return { error: "Order unavailable to this user." };
    }
    throw error;
  }
};
