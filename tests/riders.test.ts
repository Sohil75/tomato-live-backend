import jwt from "jsonwebtoken";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  riderFindUnique: vi.fn(),
  riderFindMany: vi.fn(),
  orderFindMany: vi.fn(),
  geoadd: vi.fn(),
  zadd: vi.fn(),
  geosearch: vi.fn(),
  zscore: vi.fn(),
  ping: vi.fn(),
  offerFindMany: vi.fn(),
  offerFindUnique: vi.fn(),
  offerUpdate: vi.fn(),
  queryRaw: vi.fn(),
}));

vi.mock("../src/config/database", () => ({
  prisma: {
    order: { findMany: mocks.orderFindMany },
    rider: {
      findUnique: mocks.riderFindUnique,
      findMany: mocks.riderFindMany,
    },
    dispatchOffer: {
      findMany: mocks.offerFindMany,
      findUnique: mocks.offerFindUnique,
      update: mocks.offerUpdate,
    },
    $queryRaw: mocks.queryRaw,
  },
}));

vi.mock("../src/config/redis", () => ({
  redis: {
    ping: mocks.ping,
    geoadd: mocks.geoadd,
    zadd: mocks.zadd,
    geosearch: mocks.geosearch,
    zscore: mocks.zscore,
    publish: vi.fn(),
  },
  createBullQueueRedisConnection: vi.fn(),
  createBullWorkerRedisConnection: vi.fn(),
}));

import { env } from "../src/config/env";
import { app } from "../src/app";
import { findNearbyOnlineRiders } from "../src/modules/dispatch/dispatch.service";

const riderId = "00000000-0000-4000-8000-000000000101";
const riderUserId = "00000000-0000-4000-8000-000000000102";
const otherUserId = "00000000-0000-4000-8000-000000000103";

const riderToken = (subject = riderUserId) =>
  jwt.sign({ role: "RIDER" }, env.JWT_SECRET, {
    algorithm: "HS256",
    subject,
    expiresIn: "1h",
  });

const mockOffersMatchingQuery = (
  offers: Array<{
    id: string;
    orderId: string;
    riderId: string;
    status: string;
    expiresAt: Date;
    createdAt: Date;
  }>,
) => {
  mocks.offerFindMany.mockImplementation(
    async ({
      where,
    }: {
      where: {
        riderId: string;
        status: string;
        expiresAt: { gt: Date };
      };
    }) =>
      offers.filter(
        (offer) =>
          offer.riderId === where.riderId &&
          offer.status === where.status &&
          offer.expiresAt > where.expiresAt.gt,
      ),
  );
};

describe("rider dispatch APIs", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.riderFindUnique.mockResolvedValue({
      id: riderId,
      userId: riderUserId,
    });
    mocks.orderFindMany.mockResolvedValue([]);
    mocks.geoadd.mockResolvedValue(1);
    mocks.zadd.mockResolvedValue(1);
  });

  it("updates a rider's own location in Redis GEO and last-seen data", async () => {
    const response = await request(app)
      .post(`/api/riders/${riderId}/location`)
      .set("Authorization", `Bearer ${riderToken()}`)
      .send({ latitude: 12.9716, longitude: 77.5946 });

    expect(response.status).toBe(200);
    expect(mocks.geoadd).toHaveBeenCalledWith(
      "riders:geo",
      77.5946,
      12.9716,
      riderId,
    );
    expect(mocks.zadd).toHaveBeenCalledWith(
      "riders:lastSeen",
      expect.any(Number),
      riderId,
    );
  });

  it("rejects a rider location update from an unrelated user", async () => {
    const response = await request(app)
      .post(`/api/riders/${riderId}/location`)
      .set("Authorization", `Bearer ${riderToken(otherUserId)}`)
      .send({ latitude: 12.9716, longitude: 77.5946 });

    expect(response.status).toBe(403);
    expect(mocks.geoadd).not.toHaveBeenCalled();
  });

  it("filters riders without a last-seen update for 60 seconds", async () => {
    const now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    mocks.geosearch.mockResolvedValue([
      "rider-near",
      "rider-at-boundary",
      "rider-offline",
    ]);
    mocks.zscore
      .mockResolvedValueOnce(String(now - 59_000))
      .mockResolvedValueOnce(String(now - 60_000))
      .mockResolvedValueOnce(String(now - 61_000));

    try {
      await expect(findNearbyOnlineRiders(12.9716, 77.5946)).resolves.toEqual([
        "rider-near",
      ]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("keeps nearby Redis GEO results in nearest-first order", async () => {
    mocks.geosearch.mockResolvedValue([
      ["rider-nearest", "100"],
      ["rider-second", "500"],
    ]);
    mocks.zscore.mockResolvedValue(String(Date.now()));

    await expect(findNearbyOnlineRiders(12.9716, 77.5946)).resolves.toEqual([
      "rider-nearest",
      "rider-second",
    ]);
  });

  it("returns pending, unexpired offers in the existing response shape", async () => {
    const now = new Date();
    const activeOffer = {
      id: "00000000-0000-4000-8000-000000000201",
      orderId: "00000000-0000-4000-8000-000000000202",
      riderId,
      status: "PENDING",
      expiresAt: new Date(now.getTime() + 60_000),
      createdAt: now,
    };
    mockOffersMatchingQuery([
      activeOffer,
      {
        ...activeOffer,
        id: "00000000-0000-4000-8000-000000000203",
        status: "EXPIRED",
      },
      {
        ...activeOffer,
        id: "00000000-0000-4000-8000-000000000204",
        expiresAt: new Date(now.getTime() - 1),
      },
    ]);

    const response = await request(app)
      .get(`/api/riders/${riderId}/offers`)
      .set("Authorization", `Bearer ${riderToken()}`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      offers: [
        {
          offer_id: activeOffer.id,
          order_id: activeOffer.orderId,
        },
      ],
    });
    expect(mocks.offerFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          riderId,
          status: "PENDING",
          expiresAt: { gt: expect.any(Date) },
        },
      }),
    );
  });

  it("does not return expired offers", async () => {
    const expiredOffer = {
      id: "00000000-0000-4000-8000-000000000205",
      orderId: "00000000-0000-4000-8000-000000000206",
      riderId,
      status: "PENDING",
      expiresAt: new Date(Date.now() - 1),
      createdAt: new Date(Date.now() - 30_000),
    };
    mockOffersMatchingQuery([expiredOffer]);

    const response = await request(app)
      .get(`/api/riders/${riderId}/offers`)
      .set("Authorization", `Bearer ${riderToken()}`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ offers: [] });
    expect(mocks.offerFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          riderId,
          status: "PENDING",
          expiresAt: { gt: expect.any(Date) },
        },
      }),
    );
  });
});
