import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  orderFindUnique: vi.fn(),
  riderFindMany: vi.fn(),
  dispatchOfferUpdateMany: vi.fn(),
  dispatchOfferFindFirst: vi.fn(),
  dispatchOfferFindMany: vi.fn(),
  dispatchOfferCreate: vi.fn(),
  outboxUpdateMany: vi.fn(),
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

import { processDispatchOrder } from "../src/modules/dispatch/dispatch.service";

const orderId = "00000000-0000-4000-8000-000000000701";
const outboxId = "00000000-0000-4000-8000-000000000702";
const riderId = "00000000-0000-4000-8000-000000000703";

describe("dispatch rider capacity discovery", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.orderFindUnique.mockResolvedValue({
      id: orderId,
      status: "PLACED",
      assignedRiderId: null,
      restaurant: { latitude: 12.9716, longitude: 77.5946 },
    });
    mocks.dispatchOfferUpdateMany.mockResolvedValue({ count: 0 });
    mocks.dispatchOfferFindFirst.mockResolvedValue(null);
    mocks.dispatchOfferFindMany.mockResolvedValue([]);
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
        $queryRaw: () => Promise<unknown[]>;
        dispatchOffer: {
          findFirst: typeof mocks.dispatchOfferFindFirst;
          findMany: typeof mocks.dispatchOfferFindMany;
        };
        dispatchOutbox: { updateMany: typeof mocks.outboxUpdateMany };
      }) => Promise<unknown>) =>
        callback({
          $queryRaw: async () => [{
            id: orderId,
            status: "PLACED",
            assignedRiderId: null,
          }],
          dispatchOffer: {
            findFirst: mocks.dispatchOfferFindFirst,
            findMany: mocks.dispatchOfferFindMany,
          },
          dispatchOutbox: { updateMany: mocks.outboxUpdateMany },
        }),
    );
  });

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
});
