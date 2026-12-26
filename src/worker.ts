import { Worker, type Job } from "bullmq";
import { prisma } from "./config/database";
import { createBullRedisConnection } from "./config/redis";
import {
  closeDispatchQueue,
  DISPATCH_QUEUE_NAME,
  type DispatchJobData,
} from "./modules/dispatch/dispatch.queue";
import {
  processDispatchOrder,
  processUndispatchedDispatchRetries,
} from "./modules/dispatch/dispatch.service";

const connection = createBullRedisConnection();
const worker = new Worker<DispatchJobData>(
  DISPATCH_QUEUE_NAME,
  async (job: Job<DispatchJobData>) => {
    if (job.data.type === "retry-undispatched-orders") {
      await processUndispatchedDispatchRetries();
      return;
    }
    await processDispatchOrder(job.data.orderId, job.data.outboxId);
  },
  {
    connection,
    concurrency: 5,
  },
);

const relayOutbox = async (): Promise<void> => {
  const rows = await prisma.dispatchOutbox.findMany({
    where: {
      status: { in: ["PENDING", "PUBLISHING", "FAILED"] },
      nextAttemptAt: { lte: new Date() },
    },
    take: 50,
  });

  for (const row of rows) {
    const claimed = await prisma.dispatchOutbox.updateMany({
      where: {
        id: row.id,
        status: { in: ["PENDING", "PUBLISHING", "FAILED"] },
        nextAttemptAt: { lte: new Date() },
      },
      data: {
        status: "PUBLISHING",
        attempts: { increment: 1 },
        nextAttemptAt: new Date(Date.now() + 15_000),
      },
    });
    if (claimed.count !== 1) continue;
    try {
      const { getDispatchQueue } = await import("./modules/dispatch/dispatch.queue");
      await getDispatchQueue().add(
        "dispatch-order",
        { type: "order", orderId: row.orderId, outboxId: row.id, reason: "retry" },
        { jobId: `dispatch-${row.id}` },
      );
      await prisma.dispatchOutbox.updateMany({
        where: { id: row.id, status: "PUBLISHING" },
        data: { status: "PUBLISHED", publishedAt: new Date() },
      });
    } catch (error) {
      await prisma.dispatchOutbox.updateMany({
        where: { id: row.id, status: "PUBLISHING" },
        data: {
          status: "FAILED",
          nextAttemptAt: new Date(Date.now() + 2_000),
          lastError: error instanceof Error ? error.message : "Outbox publish failed",
        },
      });
    }
  }
};

let relayInFlight: Promise<void> | undefined;
const relayTimer = setInterval(() => {
  if (relayInFlight) return;
  relayInFlight = relayOutbox()
    .catch((error) => console.error("Outbox relay failed:", error))
    .finally(() => {
      relayInFlight = undefined;
    });
}, 2_000);
relayTimer.unref();

worker.on("failed", (job, error) => {
  console.error(`Dispatch job ${job?.id ?? "unknown"} failed:`, error.message);
});

worker.on("error", (error) => {
  console.error("Dispatch worker Redis error:", error.message);
});

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(`${signal} received; shutting down dispatch worker`);
  clearInterval(relayTimer);
  await relayInFlight;
  const results = await Promise.allSettled([
    worker.close(),
    closeDispatchQueue(),
    prisma.$disconnect(),
    connection.status === "ready"
      ? connection.quit()
      : Promise.resolve(connection.disconnect()),
  ]);
  for (const result of results) {
    if (result.status === "rejected") {
      console.error("Worker shutdown task failed");
      process.exitCode = 1;
    }
  }
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

console.info(`Dispatch worker listening on ${DISPATCH_QUEUE_NAME}`);
