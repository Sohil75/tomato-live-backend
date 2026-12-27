import { describe, expect, it, vi } from "vitest";
import {
  startApplication,
  withTimeout,
  type ApplicationDependencies,
} from "../src/lifecycle";

const createDependencies = (
  overrides: Partial<ApplicationDependencies> = {},
): ApplicationDependencies => ({
  startApi: vi.fn(async () => ({ stop: vi.fn(async () => undefined) })),
  startWorker: vi.fn(() => ({
    ready: Promise.resolve(),
    stop: vi.fn(async () => undefined),
  })),
  closeDispatchQueue: vi.fn(async () => undefined),
  closeRedis: vi.fn(async () => undefined),
  disconnectPrisma: vi.fn(async () => undefined),
  ...overrides,
});

describe("application lifecycle", () => {
  it("starts API and worker once and closes shared resources once", async () => {
    const dependencies = createDependencies();
    const runtime = await startApplication(dependencies);

    expect(dependencies.startApi).toHaveBeenCalledTimes(1);
    expect(dependencies.startWorker).toHaveBeenCalledTimes(1);

    const firstShutdown = runtime.shutdown();
    const secondShutdown = runtime.shutdown();
    expect(secondShutdown).toBe(firstShutdown);
    await firstShutdown;

    expect(dependencies.closeDispatchQueue).toHaveBeenCalledTimes(1);
    expect(dependencies.closeRedis).toHaveBeenCalledTimes(1);
    expect(dependencies.disconnectPrisma).toHaveBeenCalledTimes(1);
  });

  it("waits for a running worker job before closing shared dependencies", async () => {
    let finishJob!: () => void;
    const runningJob = new Promise<void>((resolve) => {
      finishJob = resolve;
    });
    const events: string[] = [];
    const dependencies = createDependencies({
      startApi: async () => ({
        stop: async () => {
          events.push("api");
        },
      }),
      startWorker: () => ({
        ready: Promise.resolve(),
        stop: async () => {
          events.push("worker");
          await runningJob;
        },
      }),
      closeDispatchQueue: async () => {
        events.push("queue");
      },
      closeRedis: async () => {
        events.push("redis");
      },
      disconnectPrisma: async () => {
        events.push("prisma");
      },
    });

    const runtime = await startApplication(dependencies);
    const shutdown = runtime.shutdown();
    await Promise.resolve();

    expect(events).toContain("api");
    expect(events).toContain("worker");
    expect(events).not.toContain("queue");
    expect(events).not.toContain("redis");
    expect(events).not.toContain("prisma");

    finishJob();
    await shutdown;
    expect(events.slice(-3)).toEqual(["queue", "redis", "prisma"]);
  });

  it("cleans up the API and shared resources if the worker fails to start", async () => {
    const apiStop = vi.fn(async () => undefined);
    const workerStop = vi.fn(async () => undefined);
    const dependencies = createDependencies({
      startApi: vi.fn(async () => ({ stop: apiStop })),
      startWorker: vi.fn(() => ({
        ready: Promise.reject(new Error("Redis unavailable")),
        stop: workerStop,
      })),
    });

    await expect(startApplication(dependencies)).rejects.toThrow(
      "Redis unavailable",
    );
    expect(apiStop).toHaveBeenCalledTimes(1);
    expect(workerStop).toHaveBeenCalledTimes(1);
    expect(dependencies.closeDispatchQueue).toHaveBeenCalledTimes(1);
    expect(dependencies.closeRedis).toHaveBeenCalledTimes(1);
    expect(dependencies.disconnectPrisma).toHaveBeenCalledTimes(1);
  });

  it("reports a shutdown timeout and invokes the escalation callback", async () => {
    const onTimeout = vi.fn();
    const neverFinishes = new Promise<void>(() => undefined);

    await expect(
      withTimeout(neverFinishes, 5, "shutdown", onTimeout),
    ).rejects.toThrow("shutdown timed out after 5ms");
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });
});
