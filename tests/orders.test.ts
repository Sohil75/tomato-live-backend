import { createHash } from "node:crypto";
import { OrderStatus, Prisma } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  state: {
    transactionCommitted: false,
    publishObservedAfterCommit: false,
  },
  transaction: vi.fn(),
  restaurantFindUnique: vi.fn(),
  idempotencyFindUnique: vi.fn(),
  idempotencyCreate: vi.fn(),
  globalIdempotencyFindUnique: vi.fn(),
  orderCreate: vi.fn(),
  orderFindUnique: vi.fn(),
  orderUpdateMany: vi.fn(),
  orderFindUniqueOrThrow: vi.fn(),
  dispatchOfferUpdateMany: vi.fn(),
  dispatchOutboxUpdateMany: vi.fn(),
  dispatchOutboxCreate: vi.fn(),
  redisPublish: vi.fn(async () => {
    mocks.state.publishObservedAfterCommit = mocks.state.transactionCommitted;
    return 1;
  }),
}));

vi.mock("../src/config/database", () => ({
  prisma: {
    $transaction: mocks.transaction,
    restaurant: { findUnique: mocks.restaurantFindUnique },
    idempotencyKey: { findUnique: mocks.globalIdempotencyFindUnique },
    order: {
      findUnique: mocks.orderFindUnique,
      updateMany: mocks.orderUpdateMany,
      findUniqueOrThrow: mocks.orderFindUniqueOrThrow,
    },
  },
}));

vi.mock("../src/config/redis", () => ({
  redis: { ping: vi.fn(), publish: mocks.redisPublish },
}));

import { env } from "../src/config/env";
import { app } from "../src/app";

const customerId = "00000000-0000-4000-8000-000000000001";
const restaurantUserId = "00000000-0000-4000-8000-000000000002";
const riderUserId = "00000000-0000-4000-8000-000000000003";
const adminId = "00000000-0000-4000-8000-000000000004";
const restaurantId = "00000000-0000-4000-8000-000000000005";
const orderId = "00000000-0000-4000-8000-000000000006";
const payload = {
  restaurantId,
  deliveryLat: 12.9716,
  deliveryLng: 77.5946,
  items: [{ name: "Tomato Pizza", quantity: 2, unitPrice: 199.5 }],
};
const createdOrder = {
  id: orderId,
  status: OrderStatus.PLACED,
  total: new Prisma.Decimal("399.00"),
};
const transactionClient = {
  restaurant: { findUnique: mocks.restaurantFindUnique },
  idempotencyKey: {
    findUnique: mocks.idempotencyFindUnique,
    create: mocks.idempotencyCreate,
  },
  order: {
    create: mocks.orderCreate,
    findUnique: mocks.orderFindUnique,
    updateMany: mocks.orderUpdateMany,
    findUniqueOrThrow: mocks.orderFindUniqueOrThrow,
  },
  dispatchOffer: { updateMany: mocks.dispatchOfferUpdateMany },
  dispatchOutbox: {
    create: mocks.dispatchOutboxCreate,
    updateMany: mocks.dispatchOutboxUpdateMany,
  },
};

const tokenFor = (id: string, role: string) =>
  jwt.sign({ role }, env.JWT_SECRET, {
    algorithm: "HS256",
    subject: id,
    expiresIn: "1h",
  });

const customerToken = () => tokenFor(customerId, "CUSTOMER");
const inputWithKey = (key = "order-key") =>
  request(app)
    .post("/api/orders")
    .set("Authorization", `Bearer ${customerToken()}`)
    .set("Idempotency-Key", key)
    .send(payload);

const requestHash = (orderPayload = payload) =>
  createHash("sha256")
    .update(
      JSON.stringify({
        restaurantId: orderPayload.restaurantId,
        deliveryLat: orderPayload.deliveryLat,
        deliveryLng: orderPayload.deliveryLng,
        items: orderPayload.items.map((item) => ({
          ...item,
          unitPrice: new Prisma.Decimal(item.unitPrice.toString()).toFixed(2),
        })),
      }),
    )
    .digest("hex");

const knownUniqueError = () =>
  new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
    code: "P2002",
    clientVersion: "6.19.3",
  });

describe("orders", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.state.transactionCommitted = false;
    mocks.state.publishObservedAfterCommit = false;
    mocks.redisPublish.mockImplementation(async () => {
      mocks.state.publishObservedAfterCommit =
        mocks.state.transactionCommitted;
      return 1;
    });
    mocks.transaction.mockImplementation(
      async (callback: (transaction: typeof transactionClient) => unknown) => {
        const result = await callback(transactionClient);
        mocks.state.transactionCommitted = true;
        return result;
      },
    );
    mocks.restaurantFindUnique.mockResolvedValue({ isActive: true });
    mocks.idempotencyFindUnique.mockResolvedValue(null);
    mocks.idempotencyCreate.mockResolvedValue({});
    mocks.orderCreate.mockResolvedValue(createdOrder);
    mocks.dispatchOfferUpdateMany.mockResolvedValue({ count: 0 });
    mocks.dispatchOutboxUpdateMany.mockResolvedValue({ count: 0 });
    mocks.dispatchOutboxCreate.mockResolvedValue({});
  });

  it("creates an order with a server-calculated Decimal total and item rows", async () => {
    const response = await inputWithKey();

    expect(response.status).toBe(201);
    expect(response.body.order).toEqual({
      id: orderId,
      status: "PLACED",
      total: "399.00",
    });
    const createArgs = mocks.orderCreate.mock.calls[0][0];
    expect(createArgs.data.total.toString()).toBe("399");
    expect(createArgs.data.items.create).toEqual([
      expect.objectContaining({
        name: "Tomato Pizza",
        quantity: 2,
        unitPrice: expect.any(Prisma.Decimal),
      }),
    ]);
    expect(createArgs.data.customerId).toBe(customerId);
    expect(mocks.idempotencyCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          key: "order-key",
          userId: customerId,
          requestHash: expect.any(String),
          orderId,
        }),
      }),
    );
  });

  it("returns the original order for an identical idempotent request", async () => {
    const storedOrder = { ...createdOrder, status: OrderStatus.ACCEPTED };
    mocks.idempotencyFindUnique.mockResolvedValue({
      requestHash: requestHash(),
      order: storedOrder,
    });

    const response = await inputWithKey();

    expect(response.status).toBe(201);
    expect(response.body.order).toMatchObject({
      id: orderId,
      status: "ACCEPTED",
      total: "399.00",
    });
    expect(mocks.orderCreate).not.toHaveBeenCalled();
  });

  it("rejects reuse of an idempotency key with a different payload", async () => {
    mocks.idempotencyFindUnique.mockResolvedValue({
      requestHash: "different-hash",
      order: createdOrder,
    });

    const response = await inputWithKey();

    expect(response.status).toBe(409);
    expect(mocks.orderCreate).not.toHaveBeenCalled();
  });

  it("recovers a concurrent unique-key race without committing a second order", async () => {
    let lookupCount = 0;
    let releaseLookups: (() => void) | undefined;
    const bothLookups = new Promise<void>((resolve) => {
      releaseLookups = resolve;
    });
    let committedRecord:
      | { requestHash: string; order: typeof createdOrder }
      | undefined;
    const committedOrders: typeof createdOrder[] = [];

    mocks.transaction.mockImplementation(
      async (callback: (transaction: typeof transactionClient) => Promise<unknown>) => {
        let stagedOrder: typeof createdOrder | undefined;
        const tx = {
          ...transactionClient,
          idempotencyKey: {
            findUnique: async () => {
              lookupCount += 1;
              if (lookupCount === 2) {
                releaseLookups?.();
              }
              await bothLookups;
              return null;
            },
            create: async ({ data }: { data: { requestHash: string } }) => {
              if (committedRecord) {
                throw knownUniqueError();
              }
              committedRecord = { requestHash: data.requestHash, order: stagedOrder! };
            },
          },
          order: {
            ...transactionClient.order,
            create: async () => {
              stagedOrder = { ...createdOrder };
              return stagedOrder;
            },
          },
        };

        const result = await callback(tx);
        if (stagedOrder) {
          committedOrders.push(stagedOrder);
        }
        return result;
      },
    );
    mocks.globalIdempotencyFindUnique.mockImplementation(async () => committedRecord);

    const [first, second] = await Promise.all([inputWithKey(), inputWithKey()]);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(first.body.order.id).toBe(second.body.order.id);
    expect(committedOrders).toHaveLength(1);
  });

  it("rejects inactive and missing restaurants", async () => {
    mocks.restaurantFindUnique.mockResolvedValueOnce(null);

    const missing = await inputWithKey("missing-key");
    expect(missing.status).toBe(404);

    mocks.restaurantFindUnique.mockResolvedValueOnce({ isActive: false });
    const inactive = await inputWithKey("inactive-key");
    expect(inactive.status).toBe(404);
  });

  it("limits order retrieval to the customer's own order", async () => {
    mocks.orderFindUnique.mockResolvedValue({
      id: orderId,
      status: OrderStatus.PLACED,
      total: new Prisma.Decimal("399.00"),
      customerId,
      restaurant: { id: restaurantId, name: "Tomato", address: "Address", userId: restaurantUserId },
      items: [],
      dispatchOffers: [],
    });

    const owned = await request(app)
      .get(`/api/orders/${orderId}`)
      .set("Authorization", `Bearer ${customerToken()}`);
    expect(owned.status).toBe(200);
    expect(owned.body.order).not.toHaveProperty("customerId");
    expect(owned.body.order.restaurant).not.toHaveProperty("userId");

    mocks.orderFindUnique.mockResolvedValue({
      id: orderId,
      status: OrderStatus.PLACED,
      total: new Prisma.Decimal("399.00"),
      customerId: adminId,
      restaurant: { id: restaurantId, name: "Tomato", address: "Address", userId: restaurantUserId },
      items: [],
      dispatchOffers: [],
    });
    const forbidden = await request(app)
      .get(`/api/orders/${orderId}`)
      .set("Authorization", `Bearer ${customerToken()}`);
    expect(forbidden.status).toBe(403);
  });

  it("allows a restaurant owner to accept an order and rejects skipped transitions", async () => {
    mocks.orderFindUnique.mockResolvedValue({
      id: orderId,
      status: OrderStatus.PLACED,
      customerId,
      restaurant: { userId: restaurantUserId },
      dispatchOffers: [],
    });
    mocks.orderUpdateMany.mockResolvedValue({ count: 1 });
    mocks.orderFindUniqueOrThrow.mockResolvedValue({
      id: orderId,
      status: OrderStatus.ACCEPTED,
      updatedAt: new Date(),
    });

    const valid = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${tokenFor(restaurantUserId, "RESTAURANT")}`)
      .send({ status: "ACCEPTED" });
    expect(valid.status).toBe(200);
    expect(valid.body.order.status).toBe("ACCEPTED");
    expect(mocks.redisPublish).toHaveBeenCalledOnce();
    expect(mocks.state.publishObservedAfterCommit).toBe(true);

    mocks.orderFindUnique.mockResolvedValue({
      id: orderId,
      status: OrderStatus.PLACED,
      customerId,
      restaurant: { userId: restaurantUserId },
      dispatchOffers: [],
    });
    const skipped = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${tokenFor(restaurantUserId, "RESTAURANT")}`)
      .send({ status: "READY" });
    expect(skipped.status).toBe(409);
  });

  it("allows cancellation only to permitted roles and before pickup", async () => {
    const setStatusOrder = (status: OrderStatus) => {
      mocks.orderFindUnique.mockResolvedValue({
        id: orderId,
        status,
        customerId,
        restaurant: { userId: restaurantUserId },
        dispatchOffers: [],
      });
    };
    mocks.orderUpdateMany.mockResolvedValue({ count: 1 });
    mocks.orderFindUniqueOrThrow.mockResolvedValue({
      id: orderId,
      status: OrderStatus.CANCELLED,
      updatedAt: new Date(),
    });

    setStatusOrder(OrderStatus.PLACED);
    const customerCancel = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${customerToken()}`)
      .send({ status: "CANCELLED" });
    expect(customerCancel.status).toBe(200);

    setStatusOrder(OrderStatus.PICKED_UP);
    const tooLate = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${customerToken()}`)
      .send({ status: "CANCELLED" });
    expect(tooLate.status).toBe(409);

    const riderCancel = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${tokenFor(riderUserId, "RIDER")}`)
      .send({ status: "CANCELLED" });
    expect(riderCancel.status).toBe(403);

    setStatusOrder(OrderStatus.DELIVERED);
    const adminCancel = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${tokenFor(adminId, "ADMIN")}`)
      .send({ status: "CANCELLED" });
    expect(adminCancel.status).toBe(409);
  });

  it("denies rider updates without an accepted assignment and blocks non-customer creation", async () => {
    mocks.orderFindUnique.mockResolvedValue({
      id: orderId,
      status: OrderStatus.READY,
      customerId,
      restaurant: { userId: restaurantUserId },
      dispatchOffers: [],
    });

    const unassignedRider = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${tokenFor(riderUserId, "RIDER")}`)
      .send({ status: "PICKED_UP" });
    expect(unassignedRider.status).toBe(403);

    mocks.orderFindUnique.mockResolvedValue({
      id: orderId,
      status: OrderStatus.READY,
      customerId,
      restaurant: { userId: restaurantUserId },
      dispatchOffers: [{ rider: { userId: riderUserId } }],
    });
    mocks.orderUpdateMany.mockResolvedValue({ count: 1 });
    mocks.orderFindUniqueOrThrow.mockResolvedValue({
      id: orderId,
      status: OrderStatus.PICKED_UP,
      updatedAt: new Date(),
    });
    const assignedRider = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${tokenFor(riderUserId, "RIDER")}`)
      .send({ status: "PICKED_UP" });
    expect(assignedRider.status).toBe(200);
    expect(assignedRider.body.order.status).toBe("PICKED_UP");

    const nonCustomerCreate = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${tokenFor(restaurantUserId, "RESTAURANT")}`)
      .set("Idempotency-Key", "restaurant-key")
      .send(payload);
    expect(nonCustomerCreate.status).toBe(403);
    expect(mocks.orderCreate).not.toHaveBeenCalled();
  });
});
