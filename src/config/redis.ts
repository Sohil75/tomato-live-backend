import Redis from "ioredis";
import { env } from "./env";

export const redis = new Redis(env.REDIS_URL, {
  connectTimeout: 10_000,
  commandTimeout: 5_000,
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  retryStrategy: (attempt) => Math.min(attempt * 200, 2000),
});

export const closeRedisConnection = async (): Promise<void> => {
  try {
    if (redis.status === "ready") {
      await redis.quit();
    } else {
      redis.disconnect();
    }
  } catch (error) {
    redis.disconnect();
    throw error;
  }
};

redis.on("error", (error: Error) => {
  console.error("Redis connection error:", error.message);
});

redis.on("connect", () => {
  console.info("Redis connected");
});

export const createBullQueueRedisConnection = () =>
  new Redis(env.REDIS_URL, {
    connectTimeout: 10_000,
    commandTimeout: 5_000,
    enableOfflineQueue: true,
    maxRetriesPerRequest: null,
    retryStrategy: (attempt) => Math.min(attempt * 200, 2000),
  });

export const createBullWorkerRedisConnection = () =>
  new Redis(env.REDIS_URL, {
    connectTimeout: 10_000,
    enableOfflineQueue: true,
    maxRetriesPerRequest: null,
    retryStrategy: (attempt) => Math.min(attempt * 200, 2000),
  });

export const createRedisPubSubConnection = () =>
  new Redis(env.REDIS_URL, {
    connectTimeout: 10_000,
    enableOfflineQueue: true,
    maxRetriesPerRequest: null,
    retryStrategy: (attempt) => Math.min(attempt * 200, 2000),
  });
