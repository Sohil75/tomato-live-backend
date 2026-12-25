import { app } from "./app";
import { prisma } from "./config/database";
import { env } from "./config/env";
import { redis } from "./config/redis";

const server = app.listen(env.PORT, () => {
  console.info(`Server listening on port ${env.PORT}`);
});

let shuttingDown = false;

const shutdown = (signal: string): void => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.info(`${signal} received; shutting down`);

  server.close((serverError) => {
    if (serverError) {
      console.error("HTTP server shutdown failed:", serverError);
      process.exitCode = 1;
    }

    void Promise.allSettled([
      prisma.$disconnect(),
      redis.status === "ready" ? redis.quit() : Promise.resolve(redis.disconnect()),
    ]).then((results) => {
      for (const result of results) {
        if (result.status === "rejected") {
          console.error("Dependency shutdown failed:", result.reason);
          process.exitCode = 1;
        }
      }
    });
  });
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
