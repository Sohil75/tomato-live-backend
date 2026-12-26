import { app } from "./app";
import { prisma } from "./config/database";
import { env } from "./config/env";
import { redis } from "./config/redis";
import { closeDispatchQueue } from "./modules/dispatch/dispatch.queue";
import { closeOrderTrackingSubscriptions } from "./modules/orders/order-tracking.service";

const server = app.listen(env.PORT, () => {
  console.info(`Server listening on port ${env.PORT}`);
});

let shuttingDown = false;

const shutdown = async (signal: string): Promise<void> => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.info(`${signal} received; shutting down`);

  const shutdownResults = await Promise.allSettled([
    closeOrderTrackingSubscriptions(),
    new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    }),
  ]);
  const dependencyResults = await Promise.allSettled([
    closeDispatchQueue(),
    prisma.$disconnect(),
    redis.status === "ready" ? redis.quit() : Promise.resolve(redis.disconnect()),
  ]);

  for (const result of [...shutdownResults, ...dependencyResults]) {
    if (result.status === "rejected") {
      console.error("Shutdown task failed");
      process.exitCode = 1;
    }
  }
};

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
