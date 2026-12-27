import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  orderFindUnique: vi.fn(),
  riderFindMany: vi.fn(),
  dispatchOfferUpdateMany: vi.fn(),
  dispatchOfferFindFirst: vi.fn(),
  dispatchOfferFindMany: vi.fn(),
  dispatchOfferCreate: vi.fn(),
  outboxUpdateMany: vi.fn(),
  queueAdd: vi.fn(),
  transaction: vi.fn(),
  geosearch: vi.fn(),
  zscore: vi.fn(),
}));

vi.mock("../src/config/database", () => ({
  prisma: {
    $transaction: mocks.transaction,
    order: { findUnique: mocks.orderFindUnique },
    rider: { findMany: mocks.riderFindMany },
    dispatchOffer: {
      updateMany: mocks.dispatchOfferUpdateMany,
      findFirst: mocks.dispatchOfferFindFirst,
      findMany: mocks.dispatchOfferFindMany,
      create: mocks.dispatchOfferCreate,
    },
    dispatchOutbox: { updateMany: mocks.outboxUpdateMany },
  },
}));

vi.mock("../src/config/redis", () => ({
  redis: {
    geosearch: mocks.geosearch,
    zscore: mocks.zscore,
  },
  createBullQueueRedisConnection: vi.fn(),
  createBullWorkerRedisConnection: vi.fn(),
}));

vi.mock("../src/modules/dispatch/dispatch.queue", () => ({
  getDispatchQueue: () => ({ add: mocks.queueAdd }),
}));

import { processDispatchOrder } from "../src/modules/dispatch/dispatch.service";

const orderId = "00000000-0000-4000-8000-000000000701";
const outboxId = "00000000-0000-4000-8000-000000000702";
const riderId = "00000000-0000-4000-8000-000000000703";
let databaseNow: Date;

describe("dispatch rider capacity discovery", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    databaseNow = new Date();
    mocks.orderFindUnique.mockResolvedValue({
      id: orderId,
      status: "PLACED",
      assignedRiderId: null,
      restaurant: { latitude: 12.9716, longitude: 77.5946 },
    });
    mocks.dispatchOfferUpdateMany.mockResolvedValue({ count: 0 });
    mocks.dispatchOfferFindFirst.mockResolvedValue(null);
    mocks.dispatchOfferFindMany.mockResolvedValue([]);
    mocks.dispatchOfferCreate.mockResolvedValue({
      id: "new-offer-id",
      expiresAt: new Date(databaseNow.getTime() + 30_000),
    });
    mocks.outboxUpdateMany.mockResolvedValue({ count: 1 });
    mocks.queueAdd.mockResolvedValue({});
    mocks.riderFindMany.mockResolvedValue([
      {
        id: riderId,
        capacity: 1,
        assignedOrders: [{ id: "already-assigned-placed-order" }],
      },
    ]);
    mocks.geosearch.mockResolvedValue([[riderId, "50"]]);
    mocks.zscore.mockResolvedValue(String(Date.now()));
    mocks.transaction.mockImplementation(
      async (callback: (transaction: {
        $queryRaw: (query?: TemplateStringsArray) => Promise<unknown[]>;
        dispatchOffer: {
          findFirst: typeof mocks.dispatchOfferFindFirst;
          findMany: typeof mocks.dispatchOfferFindMany;
          updateMany: typeof mocks.dispatchOfferUpdateMany;
          create: typeof mocks.dispatchOfferCreate;
        };
        dispatchOutbox: { updateMany: typeof mocks.outboxUpdateMany };
      }) => Promise<unknown>) =>
        callback({
          $queryRaw: async (query) =>
            query?.join("").includes("clock_timestamp()")
              ? [{ now: databaseNow }]
              : [{
                id: orderId,
                status: "PLACED",
                assignedRiderId: null,
              }],
          dispatchOffer: {
            findFirst: mocks.dispatchOfferFindFirst,
            findMany: mocks.dispatchOfferFindMany,
            updateMany: mocks.dispatchOfferUpdateMany,
            create: mocks.dispatchOfferCreate,
          },
          dispatchOutbox: { updateMany: mocks.outboxUpdateMany },
        }),
    );
  });

  const makeRiderEligible = () => {
    mocks.riderFindMany.mockResolvedValue([
      { id: riderId, capacity: 2, assignedOrders: [] },
    ]);
  };

  it("counts an assigned PLACED order and does not offer another order at capacity", async () => {
    await processDispatchOrder(orderId, outboxId);

    expect(mocks.riderFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          assignedOrders: {
            where: { status: { in: ["PLACED", "ACCEPTED", "READY", "PICKED_UP"] } },
            select: { id: true },
          },
        }),
      }),
    );
    expect(mocks.dispatchOfferCreate).not.toHaveBeenCalled();
  });

  it("reuses an expired offer after cooldown with a database-time expiry", async () => {
    makeRiderEligible();
    const offerId = "00000000-0000-4000-8000-000000000704";
    const oldExpiry = new Date(databaseNow.getTime() - 30_001);
    const newExpiry = new Date(databaseNow.getTime() + 30_000);
    mocks.dispatchOfferUpdateMany.mockResolvedValue({ count: 1 });
    mocks.dispatchOfferFindMany.mockResolvedValue([
      { id: offerId, riderId, status: "EXPIRED", expiresAt: oldExpiry },
    ]);

    await processDispatchOrder(orderId, outboxId);

    expect(mocks.dispatchOfferUpdateMany).toHaveBeenCalledWith({
      where: {
        id: offerId,
        status: "EXPIRED",
        expiresAt: { lte: new Date(databaseNow.getTime() - 30_000) },
      },
      data: { status: "PENDING", expiresAt: newExpiry },
    });
    expect(mocks.dispatchOfferCreate).not.toHaveBeenCalled();
    expect(mocks.queueAdd).toHaveBeenCalledWith(
      "dispatch-order",
      { type: "order", orderId, outboxId, reason: "offer-expired" },
      {
        jobId: `dispatch-${outboxId}-expiry-${offerId}-${newExpiry.getTime()}`,
        delay: expect.any(Number),
      },
    );
  });

  it("does not reuse an expired offer before its cooldown has elapsed", async () => {
    makeRiderEligible();
    const offerId = "00000000-0000-4000-8000-000000000705";
    mocks.dispatchOfferFindMany.mockResolvedValue([
      {
        id: offerId,
        riderId,
        status: "EXPIRED",
        expiresAt: new Date(databaseNow.getTime() - 29_999),
      },
    ]);

    await processDispatchOrder(orderId, outboxId);

    expect(mocks.dispatchOfferUpdateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: offerId }),
      }),
    );
    expect(mocks.dispatchOfferCreate).not.toHaveBeenCalled();
    expect(mocks.outboxUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "FAILED",
          lastError: "No eligible rider available",
        }),
      }),
    );
  });

  it.each(["ACCEPTED", "REJECTED"] as const)(
    "does not reuse a %s offer",
    async (status) => {
      makeRiderEligible();
      mocks.dispatchOfferFindMany.mockResolvedValue([
        {
          id: "00000000-0000-4000-8000-000000000706",
          riderId,
          status,
          expiresAt: new Date(databaseNow.getTime() - 60_000),
        },
      ]);

      await processDispatchOrder(orderId, outboxId);

      expect(mocks.dispatchOfferUpdateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ status: "EXPIRED" }),
        }),
      );
      expect(mocks.dispatchOfferCreate).not.toHaveBeenCalled();
    },
  );
});
