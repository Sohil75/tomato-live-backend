import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  queueAdd: vi.fn(),
  queueClose: vi.fn(),
  bullConnection: vi.fn(),
  transaction: vi.fn(),
  offerFindUnique: vi.fn(),
  orderFindUnique: vi.fn(),
  riderFindUnique: vi.fn(),
  offerUpdate: vi.fn(),
  offerUpdateMany: vi.fn(),
  orderUpdate: vi.fn(),
  outboxUpdateMany: vi.fn(),
  outboxFindUnique: vi.fn(),
  queryRaw: vi.fn(),
}));

vi.mock("bullmq", () => ({
  Queue: class {
    add = mocks.queueAdd;
    close = mocks.queueClose;
  },
}));

vi.mock("../src/config/redis", () => ({
  redis: {},
  createBullQueueRedisConnection: mocks.bullConnection,
  createBullWorkerRedisConnection: vi.fn(),
}));

vi.mock("../src/config/database", () => ({
  prisma: {
    $transaction: mocks.transaction,
    $queryRaw: mocks.queryRaw,
    dispatchOffer: {
      findUnique: mocks.offerFindUnique,
      update: mocks.offerUpdate,
      updateMany: mocks.offerUpdateMany,
    },
    order: { findUnique: mocks.orderFindUnique, update: mocks.orderUpdate },
    rider: { findUnique: mocks.riderFindUnique },
    dispatchOutbox: {
      findUnique: mocks.outboxFindUnique,
      updateMany: mocks.outboxUpdateMany,
    },
  },
}));

import {
  acceptDispatchOffer,
  rejectDispatchOffer,
} from "../src/modules/dispatch/dispatch.service";

const riderId = "00000000-0000-4000-8000-000000000301";
const riderUserId = "00000000-0000-4000-8000-000000000302";
const orderId = "00000000-0000-4000-8000-000000000303";
const offerId = "00000000-0000-4000-8000-000000000304";

describe("dispatch acceptance", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.riderFindUnique.mockResolvedValue({ id: riderId, userId: riderUserId });
    mocks.outboxUpdateMany.mockResolvedValue({ count: 1 });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const configureExpiredOffer = (): (() => boolean) => {
    let committed = false;
    vi.stubEnv("NODE_ENV", "development");
    mocks.offerFindUnique.mockResolvedValue({
      id: offerId,
      orderId,
      riderId,
    });
    mocks.queryRaw
      .mockResolvedValueOnce([{
        id: orderId,
        status: "PLACED",
        assignedRiderId: null,
      }])
      .mockResolvedValueOnce([{ id: riderId, userId: riderUserId, capacity: 2 }])
      .mockResolvedValueOnce([{
        id: offerId,
        orderId,
        riderId,
        status: "PENDING",
        expiresAt: new Date(Date.now() - 1),
      }])
      .mockResolvedValueOnce([{ now: new Date() }]);
    mocks.offerUpdate.mockResolvedValue({
      id: offerId,
      status: "EXPIRED",
    });
    mocks.outboxFindUnique.mockResolvedValue({ id: "outbox-id" });

    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => {
      const result = await callback({
        rider: { findUnique: mocks.riderFindUnique },
        dispatchOffer: {
          findUnique: mocks.offerFindUnique,
          update: mocks.offerUpdate,
          updateMany: mocks.offerUpdateMany,
        },
        order: { findUnique: mocks.orderFindUnique, update: mocks.orderUpdate },
        dispatchOutbox: { updateMany: mocks.outboxUpdateMany },
        $queryRaw: mocks.queryRaw,
      });
      committed = true;
      return result;
    });
    mocks.queueAdd.mockImplementation(async () => {
      expect(committed).toBe(true);
      return {};
    });
    return () => committed;
  };

  it("retries dispatch after committing an expired acceptance and preserves 410", async () => {
    const transactionCommitted = configureExpiredOffer();
    await expect(
      acceptDispatchOffer(riderUserId, riderId, offerId),
    ).rejects.toMatchObject({ status: 410 });
    expect(transactionCommitted()).toBe(true);
    expect(mocks.offerUpdate).toHaveBeenCalledWith({
      where: { id: offerId },
      data: { status: "EXPIRED" },
    });
    expect(mocks.outboxUpdateMany).toHaveBeenCalledWith({
      where: { orderId, status: { not: "DONE" } },
      data: expect.objectContaining({
        status: "FAILED",
        nextAttemptAt: expect.any(Date),
      }),
    });
    expect(mocks.queueAdd).toHaveBeenCalledWith(
      "dispatch-order",
      { type: "order", orderId, outboxId: "outbox-id", reason: "offer-expired" },
      { jobId: "dispatch-outbox-id" },
    );
    expect(mocks.orderUpdate).not.toHaveBeenCalled();
  });

  it("retries dispatch after an expired rejection and preserves 410", async () => {
    const transactionCommitted = configureExpiredOffer();

    await expect(
      rejectDispatchOffer(riderUserId, riderId, offerId),
    ).rejects.toMatchObject({ status: 410 });

    expect(transactionCommitted()).toBe(true);
    expect(mocks.offerUpdate).toHaveBeenCalledWith({
      where: { id: offerId },
      data: { status: "EXPIRED" },
    });
    expect(mocks.queueAdd).toHaveBeenCalledWith(
      "dispatch-order",
      { type: "order", orderId, outboxId: "outbox-id", reason: "offer-expired" },
      { jobId: "dispatch-outbox-id" },
    );
  });

  it("leaves a retryable outbox when queue publishing fails after expiry", async () => {
    configureExpiredOffer();
    mocks.queueAdd.mockRejectedValue(new Error("Redis unavailable"));

    await expect(
      acceptDispatchOffer(riderUserId, riderId, offerId),
    ).rejects.toMatchObject({ status: 410 });

    expect(mocks.outboxUpdateMany).toHaveBeenLastCalledWith({
      where: { id: "outbox-id", status: "PUBLISHING" },
      data: expect.objectContaining({
        status: "FAILED",
        nextAttemptAt: expect.any(Date),
        lastError: "Redis unavailable",
      }),
    });
  });

  it("is idempotent for repeated acceptance of the same offer", async () => {
    mocks.offerFindUnique.mockResolvedValue({
      id: offerId,
      orderId,
      riderId,
    });
    mocks.queryRaw
      .mockResolvedValueOnce([{
        id: orderId,
        status: "PLACED",
        assignedRiderId: riderId,
      }])
      .mockResolvedValueOnce([{ id: riderId, userId: riderUserId, capacity: 2 }])
      .mockResolvedValueOnce([{
        id: offerId,
        orderId,
        riderId,
        status: "ACCEPTED",
        expiresAt: new Date(Date.now() + 30_000),
      }]);

    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) =>
      callback({
        rider: { findUnique: mocks.riderFindUnique },
        dispatchOffer: { findUnique: mocks.offerFindUnique },
        order: { findUnique: mocks.orderFindUnique },
        $queryRaw: mocks.queryRaw,
      }),
    );

    await expect(
      acceptDispatchOffer(riderUserId, riderId, offerId),
    ).resolves.toEqual({ offerId, orderId, riderId });
  });

  it("bounds serialization retries and returns a conflict if they are exhausted", async () => {
    mocks.transaction.mockRejectedValue({ code: "40001" });

    await expect(
      acceptDispatchOffer(riderUserId, riderId, offerId),
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.transaction).toHaveBeenCalledTimes(3);
  });
});
