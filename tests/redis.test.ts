import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  Redis: vi.fn(function RedisMock() {
    return {
      status: "end",
      on: vi.fn().mockReturnThis(),
    };
  }),
}));

vi.mock("ioredis", () => ({
  default: mocks.Redis,
}));

vi.mock("../src/config/env", () => ({
  env: {
    REDIS_URL: "redis://redis.invalid:6379",
  },
}));

import {
  createBullQueueRedisConnection,
  createBullWorkerRedisConnection,
  redis,
} from "../src/config/redis";

describe("BullMQ Redis connections", () => {
  afterEach(() => {
    mocks.Redis.mockClear();
  });

  it("keeps commandTimeout on the Queue producer connection", () => {
    createBullQueueRedisConnection();

    expect(mocks.Redis).toHaveBeenCalledWith(
      "redis://redis.invalid:6379",
      expect.objectContaining({
        connectTimeout: 10_000,
        commandTimeout: 5_000,
        enableOfflineQueue: true,
        maxRetriesPerRequest: null,
      }),
    );
  });

  it("omits commandTimeout from the Worker connection", () => {
    createBullWorkerRedisConnection();

    expect(mocks.Redis).toHaveBeenCalledWith(
      "redis://redis.invalid:6379",
      expect.objectContaining({
        connectTimeout: 10_000,
        enableOfflineQueue: true,
        maxRetriesPerRequest: null,
      }),
    );

    const options = mocks.Redis.mock.calls.at(-1)?.[1] as
      | Record<string, unknown>
      | undefined;
    expect(options).not.toHaveProperty("commandTimeout");
  });

  it("leaves the general application Redis connection unchanged", () => {
    expect(redis).toBeDefined();
  });
});
