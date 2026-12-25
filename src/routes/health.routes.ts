import { Router } from "express";
import { prisma } from "../config/database";
import { redis } from "../config/redis";

export const healthRouter = Router();

healthRouter.get("/health", async (_req, res) => {
  const [databaseResult, redisResult] = await Promise.allSettled([
    prisma.$queryRaw`SELECT 1`,
    redis.ping(),
  ]);

  const databaseHealthy = databaseResult.status === "fulfilled";
  const redisHealthy =
    redisResult.status === "fulfilled" && redisResult.value === "PONG";
  const healthy = databaseHealthy && redisHealthy;

  if (!databaseHealthy) {
    console.error("Database health check failed:", databaseResult.reason);
  }
  if (!redisHealthy) {
    console.error(
      "Redis health check failed:",
      redisResult.status === "rejected" ? redisResult.reason : "Unexpected PING response",
    );
  }

  res.status(healthy ? 200 : 503).json({
    success: healthy,
    server: "healthy",
    database: databaseHealthy ? "healthy" : "unhealthy",
    redis: redisHealthy ? "healthy" : "unhealthy",
  });
});
