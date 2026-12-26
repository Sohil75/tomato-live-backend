import type { OrderStatus } from "@prisma/client";
import type { AuthenticatedUser } from "../../middleware/authenticate";
import { getVisibleOrder } from "../orders/order-access";
import {
  classify_delivery_delay,
  get_order_details,
  get_order_eta,
  get_order_status,
  type DelayClassification,
} from "./support.tools";
import {
  supportModelProvider,
  type SupportModelProvider,
} from "./support.provider";
import type { SupportChatInput } from "./support.validation";

type SupportSource = "AI" | "FALLBACK";
type QuestionKind = "status" | "eta" | "delay" | "details";

export interface SupportChatResponse {
  answer: string;
  order_id: string | null;
  order_status: OrderStatus | null;
  eta_minutes: number | null;
  delay_classification: DelayClassification;
  source: SupportSource;
}

const orderIdPattern =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

const hasSupportedOrderIntent = (message: string): boolean =>
  /\b(order|delivery|deliver|status|track|tracking|eta|late|delay|rider|restaurant|item|items|total)\b/i.test(
    message,
  );

const isUnsupportedPaymentQuestion = (message: string): boolean =>
  /\b(payment|paid|pay|refund|charge|charged)\b/i.test(message);

const getQuestionKind = (message: string): QuestionKind => {
  if (/\b(late|delay|delayed)\b/i.test(message)) return "delay";
  if (/\b(eta|when|how long|arrive|arrival|track|tracking|where)\b/i.test(message)) {
    return "eta";
  }
  if (/\b(item|items|total|restaurant|details|what did i order)\b/i.test(message)) {
    return "details";
  }
  return "status";
};

const safeNoOrderResponse = (message: string): SupportChatResponse => {
  const answer = isUnsupportedPaymentQuestion(message)
    ? "I can help with order status, ETA, and delivery progress, but I cannot verify payment information here."
    : "I can help with an order's status, ETA, or delivery progress. Please include an order ID.";
  return {
    answer,
    order_id: null,
    order_status: null,
    eta_minutes: null,
    delay_classification: "UNKNOWN",
    source: "FALLBACK",
  };
};

const buildAnswer = (
  kind: QuestionKind,
  status: OrderStatus,
  etaMinutes: number | null,
  delay: { classification: DelayClassification; basis: string },
  details: Awaited<ReturnType<typeof get_order_details>> | null,
): string => {
  if (kind === "eta") {
    return etaMinutes === null
      ? `The current order status is ${status}. A current ETA is not available yet.`
      : `The current order status is ${status}. The estimated time is ${etaMinutes} minutes.`;
  }
  if (kind === "delay") {
    return `Delivery progress is classified as ${delay.classification}. ${delay.basis} These are support triage bands, not a promised delivery time.`;
  }
  if (kind === "details" && details) {
    const items = details.items
      .map((item) => `${item.quantity} x ${item.name}`)
      .join(", ");
    return `Order status is ${status}. Restaurant: ${details.restaurant.name}. Items: ${items || "No item details are available"}. Total: ${details.total}.`;
  }
  return etaMinutes === null
    ? `The current order status is ${status}. A current ETA is not available yet.`
    : `The current order status is ${status}, with an estimated time of ${etaMinutes} minutes.`;
};

export const createSupportService = (
  modelProvider: SupportModelProvider = supportModelProvider,
) => ({
  async answer(
    input: SupportChatInput,
    requester: AuthenticatedUser,
  ): Promise<SupportChatResponse> {
    const kind = getQuestionKind(input.message);
    if (
      !hasSupportedOrderIntent(input.message) ||
      isUnsupportedPaymentQuestion(input.message)
    ) {
      return safeNoOrderResponse(input.message);
    }

    const orderId =
      input.order_id ?? input.message.match(orderIdPattern)?.[0].toLowerCase();
    if (!orderId) return safeNoOrderResponse(input.message);

    await getVisibleOrder(orderId, requester);

    const [status, eta, delay] = await Promise.all([
      get_order_status(orderId, requester),
      get_order_eta(orderId, requester),
      classify_delivery_delay(orderId, requester),
    ]);
    const details =
      kind === "details" ? await get_order_details(orderId, requester) : null;

    let source: SupportSource = "FALLBACK";
    if (modelProvider.isConfigured()) {
      try {
        if (
          await modelProvider.callTools(input.message, orderId, requester)
        ) {
          source = "AI";
        }
      } catch {
        console.warn("Support model unavailable; using database-grounded fallback.");
      }
    }

    return {
      answer: buildAnswer(
        kind,
        status.status,
        eta.eta_minutes,
        { classification: delay.classification, basis: delay.basis },
        details,
      ),
      order_id: status.order_id,
      order_status: status.status,
      eta_minutes: eta.eta_minutes,
      delay_classification: delay.classification,
      source,
    };
  },
});

export const supportService = createSupportService();
