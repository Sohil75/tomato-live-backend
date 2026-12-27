import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  state: {
    nextId: 1,
    users: [] as Array<Record<string, unknown>>,
    riders: [] as Array<Record<string, unknown>>,
    order: null as Record<string, unknown> | null,
  },
  transaction: vi.fn(),
  userFindUnique: vi.fn(),
  riderFindUnique: vi.fn(),
  orderFindUnique: vi.fn(),
  orderUpdateMany: vi.fn(),
  orderFindUniqueOrThrow: vi.fn(),
  offerFindMany: vi.fn(),
  geoadd: vi.fn(),
  zadd: vi.fn(),
  publish: vi.fn(),
}));

vi.mock("../src/config/database", () => ({
  prisma: {
    $transaction: mocks.transaction,
    user: { findUnique: mocks.userFindUnique },
    rider: { findUnique: mocks.riderFindUnique },
    order: {
      findUnique: mocks.orderFindUnique,
      updateMany: mocks.orderUpdateMany,
      findUniqueOrThrow: mocks.orderFindUniqueOrThrow,
    },
    dispatchOffer: { findMany: mocks.offerFindMany },
  },
}));

vi.mock("../src/config/redis", () => ({
  redis: {
    geoadd: mocks.geoadd,
    zadd: mocks.zadd,
    publish: mocks.publish,
  },
  createBullQueueRedisConnection: vi.fn(),
  createBullWorkerRedisConnection: vi.fn(),
  createRedisPubSubConnection: vi.fn(),
}));

import { errorHandler } from "../src/middleware/error-handler";
import { authRouter } from "../src/modules/auth/auth.routes";
import { createEvalRouter } from "../src/modules/eval/eval.routes";
import { orderRouter } from "../src/modules/orders/order.routes";
import { riderRouter } from "../src/modules/riders/rider.routes";

const createApp = () => {
  const app = express();
  app.use(express.json());
  app.use("/api/eval", createEvalRouter(true));
  app.use("/api/auth", authRouter);
  app.use("/api/orders", orderRouter);
  app.use("/api/riders", riderRouter);
  app.use((_req, res) => res.sendStatus(404));
  app.use(errorHandler);
  return app;
};

const idFromCounter = (counter: number) =>
  `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
const orderId = "00000000-0000-4000-8000-222222222222";

describe("evaluation actor credentials", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.nextId = 1;
    mocks.state.users = [];
    mocks.state.riders = [];
    mocks.state.order = null;

    const transactionClient = {
      user: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          const user = { ...data, id: idFromCounter(mocks.state.nextId++) };
          mocks.state.users.push(user);
          return { id: user.id, email: user.email };
        },
      },
      restaurant: {
        create: async ({ data }: { data: Record<string, unknown> }) => ({
          id: idFromCounter(mocks.state.nextId++),
          ...data,
        }),
      },
      rider: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          const rider = { ...data, id: idFromCounter(mocks.state.nextId++) };
          mocks.state.riders.push(rider);
          return { id: rider.id, capacity: data.capacity };
        },
      },
      order: {
        findUnique: mocks.orderFindUnique,
        updateMany: mocks.orderUpdateMany,
        findUniqueOrThrow: mocks.orderFindUniqueOrThrow,
      },
      idempotencyKey: { findUnique: async () => null, create: async () => ({}) },
      dispatchOutbox: { create: async () => ({}) },
    };
    mocks.transaction.mockImplementation(
      async (callback: (tx: typeof transactionClient) => Promise<unknown>) =>
        callback(transactionClient),
    );
    mocks.userFindUnique.mockImplementation(
      async ({ where }: { where: { email?: string; id?: string } }) =>
        mocks.state.users.find(
          (user) =>
            (where.email !== undefined && user.email === where.email) ||
            (where.id !== undefined && user.id === where.id),
        ) ?? null,
    );
    mocks.riderFindUnique.mockImplementation(
      async ({ where }: { where: { id: string } }) =>
        mocks.state.riders.find((rider) => rider.id === where.id) ?? null,
    );
    mocks.orderFindUnique.mockImplementation(async () => mocks.state.order);
    mocks.orderUpdateMany.mockImplementation(
      async ({
        where,
        data,
      }: {
        where: { id: string; status: string };
        data: Record<string, unknown>;
      }) => {
        if (
          mocks.state.order?.id !== where.id ||
          mocks.state.order.status !== where.status
        ) {
          return { count: 0 };
        }
        Object.assign(mocks.state.order, data, { updatedAt: new Date() });
        return { count: 1 };
      },
    );
    mocks.orderFindUniqueOrThrow.mockImplementation(async () => ({
      id: mocks.state.order?.id,
      status: mocks.state.order?.status,
      updatedAt: mocks.state.order?.updatedAt ?? new Date(),
    }));
    mocks.offerFindMany.mockResolvedValue([]);
    mocks.geoadd.mockResolvedValue(1);
    mocks.zadd.mockResolvedValue(1);
    mocks.publish.mockResolvedValue(1);
  });

  it("authenticates all generated roles and allows their role-specific endpoints", async () => {
    const app = createApp();
    const created = await request(app)
      .post("/api/eval/actors")
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      });

    expect(created.status).toBe(201);
    expect(created.headers["cache-control"]).toBe("no-store");
    const customer = created.body.actors.customers[0] as {
      id: string;
      email: string;
      password: string;
    };
    const restaurant = created.body.actors.restaurants[0] as {
      id: string;
      email: string;
      password: string;
      restaurant_id: string;
    };
    const rider = created.body.actors.riders[0] as {
      id: string;
      email: string;
      password: string;
      rider_id: string;
    };

    const login = async (actor: { email: string; password: string }) => {
      const response = await request(app)
        .post("/api/auth/login")
        .send({ email: actor.email, password: actor.password });
      expect(response.status).toBe(200);
      return response.body.token as string;
    };
    const customerToken = await login(customer);
    const restaurantToken = await login(restaurant);
    const riderToken = await login(rider);

    mocks.state.order = {
      id: orderId,
      status: "PLACED",
      total: "20.00",
      customerId: customer.id,
      deliveryLatitude: 12.98,
      deliveryLongitude: 77.6,
      placedAt: new Date(),
      acceptedAt: null,
      readyAt: null,
      pickedUpAt: null,
      deliveredAt: null,
      cancelledAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      restaurant: {
        id: restaurant.restaurant_id,
        name: "Evaluation Kitchen",
        address: "Evaluation address",
        userId: restaurant.id,
      },
      items: [],
      dispatchOffers: [],
    };

    const customerOrder = await request(app)
      .get(`/api/orders/${orderId}`)
      .set("Authorization", `Bearer ${customerToken}`);
    expect(customerOrder.status).toBe(200);
    expect(customerOrder.body.order.id).toBe(orderId);

    const restaurantStatus = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${restaurantToken}`)
      .send({ status: "ACCEPTED" });
    expect(restaurantStatus.status).toBe(200);
    expect(restaurantStatus.body.order.status).toBe("ACCEPTED");

    const riderOffers = await request(app)
      .get(`/api/riders/${rider.rider_id}/offers`)
      .set("Authorization", `Bearer ${riderToken}`);
    expect(riderOffers.status).toBe(200);
    expect(riderOffers.body).toEqual({ offers: [] });

    expect(mocks.state.users.every((user) => !("password" in user))).toBe(true);
  }, 15_000);
});
