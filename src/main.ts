import { closeDispatchQueue } from "./modules/dispatch/dispatch.queue";
import { prisma } from "./config/database";
import { closeRedisConnection } from "./config/redis";
import { startApiServer } from "./server";
import { startDispatchWorker } from "./worker";
import { runApplicationProcess, startApplication } from "./lifecycle";

runApplicationProcess("Tomato Live API and dispatch worker", () =>
  startApplication({
    startApi: startApiServer,
    startWorker: startDispatchWorker,
    closeDispatchQueue,
    closeRedis: closeRedisConnection,
    disconnectPrisma: () => prisma.$disconnect(),
  }),
);
