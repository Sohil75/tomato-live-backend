import { Worker, type Job } from "bullmq";
import { prisma } from "./config/database";
import {
  closeRedisConnection,
  createBullWorkerRedisConnection,
} from "./config/redis";
import {
  closeDispatchQueue,
  DISPATCH_QUEUE_NAME,
  type DispatchJobData,
} from "./modules/dispatch/dispatch.queue";
import {
  processDispatchOrder,
  processUndispatchedDispatchRetries,
} from "./modules/dispatch/dispatch.service";
import {
  runApplicationProcess,
  startApplication,
  type WorkerRuntime,
} from "./lifecycle";

export const startDispatchWorker = (): WorkerRuntime => {
  const connection = createBullWorkerRedisConnection();
  let worker: Worker<DispatchJobData>;
  try {
    worker = new Worker<DispatchJobData>(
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
  } catch (error) {
    connection.disconnect();
    throw error;
  }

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
          {
            type: "order",
            orderId: row.orderId,
            outboxId: row.id,
            reason: "retry",
          },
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

  const ready = worker.waitUntilReady().then(() => {
    console.info(`Dispatch worker listening on ${DISPATCH_QUEUE_NAME}`);
  });
  let stopPromise: Promise<void> | undefined;
  return {
    ready,
    stop: () => {
      if (stopPromise) return stopPromise;
      clearInterval(relayTimer);
      stopPromise = (async () => {
        await relayInFlight;
        const failures: unknown[] = [];
        try {
          await worker.close();
        } catch (error) {
          failures.push(error);
        }
        if (connection.status !== "end") {
          try {
            if (connection.status === "ready") {
              await connection.quit();
            } else {
              connection.disconnect();
            }
          } catch (error) {
            connection.disconnect();
            failures.push(error);
          }
        }
        if (failures.length > 0) {
          throw new AggregateError(failures, "Dispatch worker shutdown failed");
        }
      })();
      return stopPromise;
    },
  };
};

if (require.main === module) {
  runApplicationProcess("Tomato Live dispatch worker", () =>
    startApplication({
      startWorker: startDispatchWorker,
      closeDispatchQueue,
      closeRedis: closeRedisConnection,
      disconnectPrisma: () => prisma.$disconnect(),
    }),
  );
}
