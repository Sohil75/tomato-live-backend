import { app } from "./app";
import { prisma } from "./config/database";
import { env } from "./config/env";
import { closeRedisConnection } from "./config/redis";
import { closeDispatchQueue } from "./modules/dispatch/dispatch.queue";
import { closeOrderTrackingSubscriptions } from "./modules/orders/order-tracking.service";
import {
  runApplicationProcess,
  startApplication,
  type ApiRuntime,
} from "./lifecycle";

export const startApiServer = async (): Promise<ApiRuntime> => {
  const server = app.listen(env.PORT);
  let listening = false;

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      if (!listening) {
        server.off("error", onError);
        reject(error);
        return;
      }
      console.error("HTTP server error:", error.message);
    };

    server.on("error", onError);
    server.once("listening", () => {
      listening = true;
      console.info(`Server listening on port ${env.PORT}`);
      resolve();
    });
  });

  let stopPromise: Promise<void> | undefined;
  return {
    stop: () => {
      if (stopPromise) return stopPromise;

      const serverClosed = new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
        server.closeIdleConnections();
      });
      const trackingClosed = closeOrderTrackingSubscriptions();

      stopPromise = Promise.allSettled([serverClosed, trackingClosed]).then(
        (results) => {
          const failures = results.flatMap((result) =>
            result.status === "rejected" ? [result.reason] : [],
          );
          if (failures.length > 0) {
            throw new AggregateError(failures, "API shutdown failed");
          }
        },
      );
      return stopPromise;
    },
  };
};

if (require.main === module) {
  runApplicationProcess("Tomato Live API", () =>
    startApplication({
      startApi: startApiServer,
      closeDispatchQueue,
      closeRedis: closeRedisConnection,
      disconnectPrisma: () => prisma.$disconnect(),
    }),
  );
}
