import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  state: {
    nextId: 1,
    users: [] as Array<Record<string, unknown>>,
    restaurants: [] as Array<Record<string, unknown>>,
    riders: [] as Array<Record<string, unknown>>,
    geo: [] as Array<{ riderId: string; longitude: number; latitude: number }>,
    seen: new Map<string, number>(),
  },
  transaction: vi.fn(),
  riderFindUnique: vi.fn(),
  geoadd: vi.fn(),
  zadd: vi.fn(),
  geosearch: vi.fn(),
  zscore: vi.fn(),
}));

vi.mock("../src/config/database", () => ({
  prisma: {
    $transaction: mocks.transaction,
    rider: { findUnique: mocks.riderFindUnique },
  },
}));

vi.mock("bcryptjs", () => ({
  default: { hash: vi.fn(async () => "test-password-hash") },
}));

vi.mock("../src/config/redis", () => ({
  redis: {
    geoadd: mocks.geoadd,
    zadd: mocks.zadd,
    geosearch: mocks.geosearch,
    zscore: mocks.zscore,
  },
  createBullQueueRedisConnection: vi.fn(),
  createBullWorkerRedisConnection: vi.fn(),
  createRedisPubSubConnection: vi.fn(),
}));

import { errorHandler } from "../src/middleware/error-handler";
import { findNearbyOnlineRiders } from "../src/modules/dispatch/dispatch.service";
import { createEvalRouter } from "../src/modules/eval/eval.routes";

const near = { lat: 12.9716, lng: 77.5946 };
const actorRequest = {
  riders: 5,
  restaurants: 2,
  customers: 5,
  near,
  rider_capacity: 2,
};
const idFromCounter = (counter: number) =>
  `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;

const createApp = (enabled: boolean) => {
  const app = express();
  app.use(express.json());
  app.use("/api/eval", createEvalRouter(enabled));
  app.use((_req, res) => {
    res.status(404).json({
      success: false,
      error: { code: "NOT_FOUND", message: "Route not found" },
    });
  });
  app.use(errorHandler);
  return app;
};

describe("POST /api/eval/actors", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.nextId = 1;
    mocks.state.users = [
      {
        id: "00000000-0000-4000-8000-999999999999",
        email: "existing@example.test",
        role: "CUSTOMER",
      },
    ];
    mocks.state.restaurants = [];
    mocks.state.riders = [];
    mocks.state.geo = [];
    mocks.state.seen.clear();

    mocks.transaction.mockImplementation(
      async (
        callback: (tx: {
          user: { create: (args: { data: Record<string, unknown> }) => Promise<unknown> };
          restaurant: { create: (args: { data: Record<string, unknown> }) => Promise<unknown> };
          rider: { create: (args: { data: Record<string, unknown> }) => Promise<unknown> };
        }) => Promise<unknown>,
      ) =>
        callback({
          user: {
            create: async ({ data }) => {
              const id = idFromCounter(mocks.state.nextId++);
              const user = { ...data, id };
              mocks.state.users.push(user);
              return { id, email: data.email };
            },
          },
          restaurant: {
            create: async ({ data }) => {
              const id = idFromCounter(mocks.state.nextId++);
              mocks.state.restaurants.push({ ...data, id });
              return { id };
            },
          },
          rider: {
            create: async ({ data }) => {
              const id = idFromCounter(mocks.state.nextId++);
              const rider = { ...data, id };
              mocks.state.riders.push(rider);
              return { id, capacity: data.capacity };
            },
          },
        }),
    );
    mocks.riderFindUnique.mockImplementation(
      async ({ where }: { where: { id: string } }) => {
        const rider = mocks.state.riders.find((candidate) => candidate.id === where.id);
        return rider ? { id: rider.id, userId: rider.userId } : null;
      },
    );
    mocks.geoadd.mockImplementation(
      async (_key: string, longitude: number, latitude: number, riderId: string) => {
        mocks.state.geo.push({ riderId, longitude, latitude });
        return 1;
      },
    );
    mocks.zadd.mockImplementation(
      async (_key: string, timestamp: number, riderId: string) => {
        mocks.state.seen.set(riderId, timestamp);
        return 1;
      },
    );
    mocks.geosearch.mockImplementation(async () =>
      mocks.state.geo.map((location) => [location.riderId, "50"]),
    );
    mocks.zscore.mockImplementation(async (_key: string, riderId: string) => {
      const timestamp = mocks.state.seen.get(riderId);
      return timestamp === undefined ? null : String(timestamp);
    });
  });

  it("returns 404 and creates nothing while the feature is disabled", async () => {
    const response = await request(createApp(false))
      .post("/api/eval/actors")
      .send(actorRequest);

    expect(response.status).toBe(404);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("creates requested actor roles and related profiles transactionally", async () => {
    const response = await request(createApp(true))
      .post("/api/eval/actors")
      .send(actorRequest);

    expect(response.status).toBe(201);
    expect(response.body.counts).toEqual({
      customers: 5,
      restaurants: 2,
      riders: 5,
    });
    expect(mocks.transaction).toHaveBeenCalledOnce();
    expect(mocks.state.users.filter((user) => user.role === "CUSTOMER")).toHaveLength(6);
    expect(mocks.state.users.filter((user) => user.role === "RESTAURANT")).toHaveLength(2);
    expect(mocks.state.users.filter((user) => user.role === "RIDER")).toHaveLength(5);
    expect(mocks.state.restaurants).toHaveLength(2);
    expect(mocks.state.riders).toHaveLength(5);
    expect(mocks.state.restaurants.every((restaurant) =>
      mocks.state.users.some(
        (user) => user.id === restaurant.userId && user.role === "RESTAURANT",
      ),
    )).toBe(true);
    expect(mocks.state.riders.every((rider) =>
      mocks.state.users.some(
        (user) => user.id === rider.userId && user.role === "RIDER",
      ),
    )).toBe(true);
  });

  it("sets rider capacity and availability and registers nearby locations", async () => {
    const response = await request(createApp(true))
      .post("/api/eval/actors")
      .send({ ...actorRequest, rider_capacity: 3 });

    expect(response.status).toBe(201);
    expect(mocks.state.riders.every(
      (rider) => rider.capacity === 3 && rider.isAvailable === true,
    )).toBe(true);
    expect(mocks.state.geo).toHaveLength(5);
    expect(mocks.state.seen.size).toBe(5);
    expect(
      new Set(
        mocks.state.geo.map(
          (location) => `${location.latitude},${location.longitude}`,
        ),
      ).size,
    )
      .toBe(5);
    expect(mocks.state.geo.every(
      (location) =>
        location.latitude >= -90 &&
        location.latitude <= 90 &&
        location.longitude >= -180 &&
        location.longitude <= 180,
    )).toBe(true);
    expect(mocks.geoadd).toHaveBeenCalledWith(
      "riders:geo",
      expect.any(Number),
      expect.any(Number),
      expect.any(String),
    );
    expect(mocks.zadd).toHaveBeenCalledWith(
      "riders:lastSeen",
      expect.any(Number),
      expect.any(String),
    );

    const nearbyOnlineRiders = await findNearbyOnlineRiders(near.lat, near.lng);
    expect(nearbyOnlineRiders).toHaveLength(5);
    expect(nearbyOnlineRiders).toEqual(
      response.body.actors.riders.map((rider: { rider_id: string }) => rider.rider_id),
    );
  });

  it("preserves existing users and returns credentials without password hashes", async () => {
    const existingUser = { ...mocks.state.users[0] };
    const response = await request(createApp(true))
      .post("/api/eval/actors")
      .send(actorRequest);

    expect(response.status).toBe(201);
    expect(mocks.state.users[0]).toEqual(existingUser);
    expect(new Set(mocks.state.users.map((user) => user.email)).size)
      .toBe(mocks.state.users.length);
    expect(response.headers["cache-control"]).toBe("no-store");
    const generatedActors = [
      ...response.body.actors.customers,
      ...response.body.actors.restaurants,
      ...response.body.actors.riders,
    ] as Array<{ email: string; password: string }>;
    expect(generatedActors.every((actor) => actor.password.length >= 32)).toBe(true);
    expect(JSON.stringify(response.body)).not.toContain("passwordHash");
    expect(JSON.stringify(response.body)).not.toContain("test-password-hash");
    expect(
      mocks.state.users
        .filter((user) => user.email !== existingUser.email)
        .every((user) => typeof user.passwordHash === "string" && !("password" in user)),
    ).toBe(true);
  });

  it("rejects invalid counts and coordinates", async () => {
    const inputs = [
      { ...actorRequest, riders: -1 },
      { ...actorRequest, riders: 21 },
      { ...actorRequest, customers: 20, restaurants: 10, riders: 1 },
      { ...actorRequest, near: { lat: 91, lng: near.lng } },
      { ...actorRequest, near: { lat: near.lat, lng: 181 } },
      { ...actorRequest, rider_capacity: 0 },
    ];

    for (const input of inputs) {
      const response = await request(createApp(true))
        .post("/api/eval/actors")
        .send(input);
      expect(response.status).toBe(400);
    }
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
