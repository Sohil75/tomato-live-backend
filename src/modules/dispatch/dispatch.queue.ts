import { Queue } from "bullmq";
import { createBullQueueRedisConnection } from "../../config/redis";

export const DISPATCH_QUEUE_NAME = "tomato-live-dispatch";

export interface DispatchOrderJobData {
  type?: "order";
  orderId: string;
  outboxId: string;
  reason: "created" | "retry" | "offer-expired" | "offer-rejected";
}

export interface RetryUndispatchedOrdersJobData {
  type: "retry-undispatched-orders";
}

export type DispatchJobData =
  | DispatchOrderJobData
  | RetryUndispatchedOrdersJobData;

let queue: Queue<DispatchJobData> | undefined;
let queueConnection: ReturnType<typeof createBullQueueRedisConnection> | undefined;

export const getDispatchQueue = (): Queue<DispatchJobData> => {
  if (!queue) {
    queueConnection = createBullQueueRedisConnection();
    queue = new Queue<DispatchJobData>(DISPATCH_QUEUE_NAME, {
      connection: queueConnection,
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: "exponential", delay: 2_000 },
        removeOnComplete: true,
        removeOnFail: false,
      },
    });
  }
  return queue;
};

export const closeDispatchQueue = async (): Promise<void> => {
  const currentQueue = queue;
  const currentConnection = queueConnection;
  queue = undefined;
  queueConnection = undefined;
  let closeError: unknown;
  try {
    await currentQueue?.close();
  } catch (error) {
    closeError = error;
  }
  if (currentConnection && currentConnection.status !== "end") {
    try {
      if (currentConnection.status === "ready") {
        await currentConnection.quit();
      } else {
        currentConnection.disconnect();
      }
    } catch (error) {
      if (closeError === undefined) closeError = error;
      currentConnection.disconnect();
    }
  }
  if (closeError !== undefined) throw closeError;
};
