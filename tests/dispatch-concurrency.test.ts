import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { env } from "../src/config/env";
import { prisma } from "../src/config/database";
import { app } from "../src/app";

interface DispatchFixture {
  restaurantId: string;
  riderIds: string[];
  riderUserIds: string[];
  createOrder: (options?: {
    status?: "PLACED" | "ACCEPTED" | "READY" | "PICKED_UP";
    assignedRiderId?: string | null;
  }) => Promise<string>;
  createOffer: (
    orderId: string,
    riderId: string,
    expiresAt?: Date,
  ) => Promise<string>;
  cleanup: () => Promise<void>;
}

const createFixture = async (
  riderCapacities: number[],
): Promise<DispatchFixture> => {
  const suffix = randomUUID();
  const customerId = randomUUID();
  const restaurantUserId = randomUUID();
  const restaurantId = randomUUID();
  const riderUserIds = riderCapacities.map(() => randomUUID());
  const riderIds = riderCapacities.map(() => randomUUID());
  const orderIds: string[] = [];

  await prisma.user.createMany({
    data: [
      {
        id: customerId,
        name: "Dispatch test customer",
        email: `dispatch-customer-${suffix}@test.local`,
        passwordHash: "test",
        role: "CUSTOMER",
      },
      {
        id: restaurantUserId,
        name: "Dispatch test restaurant",
        email: `dispatch-restaurant-${suffix}@test.local`,
        passwordHash: "test",
        role: "RESTAURANT",
      },
      ...riderUserIds.map((id, index) => ({
        id,
        name: `Dispatch test rider ${index + 1}`,
        email: `dispatch-rider-${index + 1}-${suffix}@test.local`,
        passwordHash: "test",
        role: "RIDER" as const,
      })),
    ],
  });
  await prisma.restaurant.create({
    data: {
      id: restaurantId,
      userId: restaurantUserId,
      name: "Dispatch test restaurant",
      address: "Test address",
      latitude: 12.9716,
      longitude: 77.5946,
    },
  });
  await prisma.rider.createMany({
    data: riderIds.map((id, index) => ({
      id,
      userId: riderUserIds[index],
      isAvailable: true,
      capacity: riderCapacities[index],
    })),
  });

  return {
    restaurantId,
    riderIds,
    riderUserIds,
    createOrder: async (options = {}) => {
      const id = randomUUID();
      await prisma.order.create({
        data: {
          id,
          customerId,
          restaurantId,
          status: options.status ?? "PLACED",
          total: "100.00",
          deliveryLatitude: 12.9716,
          deliveryLongitude: 77.5946,
          assignedRiderId: options.assignedRiderId ?? null,
        },
      });
      orderIds.push(id);
      return id;
    },
    createOffer: async (orderId, riderId, expiresAt) => {
      const offer = await prisma.dispatchOffer.create({
        data: {
          orderId,
          riderId,
          status: "PENDING",
          expiresAt: expiresAt ?? new Date(Date.now() + 30_000),
        },
        select: { id: true },
      });
      return offer.id;
    },
    cleanup: async () => {
      if (orderIds.length > 0) {
        await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
      }
      await prisma.rider.deleteMany({ where: { id: { in: riderIds } } });
      await prisma.restaurant.deleteMany({ where: { id: restaurantId } });
      await prisma.user.deleteMany({
        where: { id: { in: [customerId, restaurantUserId, ...riderUserIds] } },
      });
    },
  };
};

const riderToken = (userId: string) =>
  jwt.sign({ role: "RIDER" }, env.JWT_SECRET, {
    algorithm: "HS256",
    subject: userId,
    expiresIn: "5m",
  });

const sendOfferAction = (
  action: "accept" | "reject",
  riderId: string,
  riderUserId: string,
  offerId: string,
) =>
  request(app)
    .post(`/api/riders/${riderId}/offers/${offerId}/${action}`)
    .set("Authorization", `Bearer ${riderToken(riderUserId)}`)
    .send({});

const sleep = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

const waitForAcceptanceLockWait = async (): Promise<boolean> => {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const [activity] = await prisma.$queryRaw<Array<{ count: bigint }>>`
      SELECT COUNT(*)::bigint AS "count"
      FROM pg_stat_activity
      WHERE pid <> pg_backend_pid()
        AND datname = current_database()
        AND state = 'active'
        AND wait_event_type = 'Lock'
        AND query ILIKE '%FOR UPDATE%'
        AND query ILIKE '%"Order"%'
    `;
    if (Number(activity.count) > 0) return true;
    await sleep(25);
  }
  return false;
};

describe("PostgreSQL rider offer acceptance concurrency", () => {
  it("expires an offer if its acceptance waited on the order lock past expiry", async () => {
    const fixture = await createFixture([2]);
    let releaseOrderLock: (() => void) | undefined;
    let markOrderLocked: (() => void) | undefined;
    const lockHeld = new Promise<void>((resolve) => {
      releaseOrderLock = resolve;
    });
    const orderLocked = new Promise<void>((resolve) => {
      markOrderLocked = resolve;
    });
    let blocker: Promise<unknown> | undefined;
    let acceptance: Promise<request.Response> | undefined;

    try {
      const orderId = await fixture.createOrder();
      const [{ now: databaseNow }] = await prisma.$queryRaw<
        Array<{ now: Date }>
      >`SELECT clock_timestamp() AS "now"`;
      const expiresAt = new Date(databaseNow.getTime() + 2_500);
      const offerId = await fixture.createOffer(
        orderId,
        fixture.riderIds[0],
        expiresAt,
      );

      blocker = prisma.$transaction(
        async (transaction) => {
          await transaction.$queryRaw`
            SELECT "id" FROM "Order" WHERE "id" = ${orderId}::uuid FOR UPDATE
          `;
          markOrderLocked?.();
          await lockHeld;
        },
        { timeout: 15_000 },
      );
      await orderLocked;

      acceptance = sendOfferAction(
        "accept",
        fixture.riderIds[0],
        fixture.riderUserIds[0],
        offerId,
      ).then((response) => response);

      const blockedOnOrder = await waitForAcceptanceLockWait();
      expect(blockedOnOrder).toBe(true);
      const [{ now: stillBeforeExpiry }] = await prisma.$queryRaw<
        Array<{ now: Date }>
      >`SELECT clock_timestamp() AS "now"`;
      expect(stillBeforeExpiry.getTime()).toBeLessThan(expiresAt.getTime());

      while (Date.now() <= expiresAt.getTime()) await sleep(25);
      releaseOrderLock?.();
      await blocker;

      const response = await acceptance;
      expect(response.status).toBe(410);
      const offer = await prisma.dispatchOffer.findUniqueOrThrow({
        where: { id: offerId },
        select: { status: true },
      });
      const order = await prisma.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { assignedRiderId: true },
      });
      expect(offer.status).toBe("EXPIRED");
      expect(order.assignedRiderId).toBeNull();
    } finally {
      releaseOrderLock?.();
      await blocker?.catch(() => undefined);
      await acceptance?.catch(() => undefined);
      await fixture.cleanup();
    }
  }, 15_000);

  it("serializes concurrent acceptance and rejection of the same offer", async () => {
    const fixture = await createFixture([2]);
    try {
      const orderId = await fixture.createOrder();
      const offerId = await fixture.createOffer(orderId, fixture.riderIds[0]);

      const [acceptResponse, rejectResponse] = await Promise.all([
        sendOfferAction(
          "accept",
          fixture.riderIds[0],
          fixture.riderUserIds[0],
          offerId,
        ),
        sendOfferAction(
          "reject",
          fixture.riderIds[0],
          fixture.riderUserIds[0],
          offerId,
        ),
      ]);

      expect([acceptResponse.status, rejectResponse.status].sort()).toEqual([
        200,
        409,
      ]);
      const [offer, order] = await Promise.all([
        prisma.dispatchOffer.findUniqueOrThrow({
          where: { id: offerId },
          select: { status: true },
        }),
        prisma.order.findUniqueOrThrow({
          where: { id: orderId },
          select: { assignedRiderId: true },
        }),
      ]);
      if (acceptResponse.status === 200) {
        expect(offer.status).toBe("ACCEPTED");
        expect(order.assignedRiderId).toBe(fixture.riderIds[0]);
      } else {
        expect(offer.status).toBe("REJECTED");
        expect(order.assignedRiderId).toBeNull();
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it("allows only one of two riders to accept the same order", async () => {
    const fixture = await createFixture([2, 2]);
    try {
      const orderId = await fixture.createOrder();
      const offerIds = await Promise.all(
        fixture.riderIds.map((riderId) =>
          fixture.createOffer(orderId, riderId),
        ),
      );

      const responses = await Promise.all(
        fixture.riderIds.map((riderId, index) =>
          sendOfferAction(
            "accept",
            riderId,
            fixture.riderUserIds[index],
            offerIds[index],
          ),
        ),
      );

      expect(responses.map((response) => response.status).sort()).toEqual([
        200,
        409,
      ]);
      const order = await prisma.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { assignedRiderId: true },
      });
      const offers = await prisma.dispatchOffer.findMany({
        where: { orderId },
        select: { riderId: true, status: true },
      });
      expect(fixture.riderIds).toContain(order.assignedRiderId);
      expect(offers.filter((offer) => offer.status === "ACCEPTED")).toHaveLength(1);
      expect(offers.filter((offer) => offer.status === "PENDING")).toHaveLength(0);
    } finally {
      await fixture.cleanup();
    }
  });

  it("does not exceed rider capacity when simultaneous offers target that rider", async () => {
    const fixture = await createFixture([1]);
    try {
      const [order1Id, order2Id] = await Promise.all([
        fixture.createOrder(),
        fixture.createOrder(),
      ]);
      const offerIds = await Promise.all([
        fixture.createOffer(order1Id, fixture.riderIds[0]),
        fixture.createOffer(order2Id, fixture.riderIds[0]),
      ]);

      const responses = await Promise.all([
        sendOfferAction(
          "accept",
          fixture.riderIds[0],
          fixture.riderUserIds[0],
          offerIds[0],
        ),
        sendOfferAction(
          "accept",
          fixture.riderIds[0],
          fixture.riderUserIds[0],
          offerIds[1],
        ),
      ]);

      expect(responses.map((response) => response.status).sort()).toEqual([
        200,
        409,
      ]);
      const assignments = await prisma.order.findMany({
        where: {
          assignedRiderId: fixture.riderIds[0],
          status: { in: ["PLACED", "ACCEPTED", "READY", "PICKED_UP"] },
        },
        select: { id: true },
      });
      expect(assignments).toHaveLength(1);
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects acceptance when already-assigned active orders fill capacity", async () => {
    const fixture = await createFixture([2]);
    try {
      await fixture.createOrder({
        status: "PLACED",
        assignedRiderId: fixture.riderIds[0],
      });
      await fixture.createOrder({
        status: "READY",
        assignedRiderId: fixture.riderIds[0],
      });
      const orderId = await fixture.createOrder();
      const offerId = await fixture.createOffer(orderId, fixture.riderIds[0]);

      const response = await sendOfferAction(
        "accept",
        fixture.riderIds[0],
        fixture.riderUserIds[0],
        offerId,
      );

      expect(response.status).toBe(409);
      const [offer, order] = await Promise.all([
        prisma.dispatchOffer.findUniqueOrThrow({
          where: { id: offerId },
          select: { status: true },
        }),
        prisma.order.findUniqueOrThrow({
          where: { id: orderId },
          select: { assignedRiderId: true },
        }),
      ]);
      expect(offer.status).toBe("PENDING");
      expect(order.assignedRiderId).toBeNull();
    } finally {
      await fixture.cleanup();
    }
  });
});
