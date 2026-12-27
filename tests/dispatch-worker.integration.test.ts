import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { env } from "../src/config/env";
import { prisma } from "../src/config/database";
import { redis } from "../src/config/redis";
import { app } from "../src/app";
import {
  closeDispatchQueue,
  getDispatchQueue,
} from "../src/modules/dispatch/dispatch.queue";
import {
  acceptDispatchOffer,
  processDispatchOrder,
  processUndispatchedDispatchRetries,
  RIDER_GEO_KEY,
  RIDER_LAST_SEEN_KEY,
  updateRiderLocation,
} from "../src/modules/dispatch/dispatch.service";

interface DispatchFixture {
  customerId: string;
  customerUserId: string;
  restaurantId: string;
  riderId: string;
  riderUserId: string;
  outboxId: string;
  orderId: string;
  cleanup: () => Promise<void>;
}

const createFixture = async (
  riderAvailable = true,
): Promise<DispatchFixture> => {
  const suffix = randomUUID();
  const customerId = randomUUID();
  const customerUserId = customerId;
  const restaurantUserId = randomUUID();
  const restaurantId = randomUUID();
  const riderUserId = randomUUID();
  const riderId = randomUUID();
  const orderId = randomUUID();
  const outboxId = randomUUID();

  await prisma.user.createMany({
    data: [
      {
        id: customerUserId,
        name: "Dispatch integration customer",
        email: `dispatch-int-customer-${suffix}@test.local`,
        passwordHash: "test",
        role: "CUSTOMER",
      },
      {
        id: restaurantUserId,
        name: "Dispatch integration restaurant",
        email: `dispatch-int-restaurant-${suffix}@test.local`,
        passwordHash: "test",
        role: "RESTAURANT",
      },
      {
        id: riderUserId,
        name: "Dispatch integration rider",
        email: `dispatch-int-rider-${suffix}@test.local`,
        passwordHash: "test",
        role: "RIDER",
      },
    ],
  });
  await prisma.restaurant.create({
    data: {
      id: restaurantId,
      userId: restaurantUserId,
      name: "Dispatch integration restaurant",
      address: "Integration test address",
      latitude: 12.9716,
      longitude: 77.5946,
    },
  });
  await prisma.rider.create({
    data: {
      id: riderId,
      userId: riderUserId,
      isAvailable: riderAvailable,
      capacity: 2,
    },
  });
  await prisma.order.create({
    data: {
      id: orderId,
      customerId,
      restaurantId,
      status: "PLACED",
      total: "100.00",
      deliveryLatitude: 12.9716,
      deliveryLongitude: 77.5946,
    },
  });
  await prisma.dispatchOutbox.create({
    data: { id: outboxId, orderId, status: "PUBLISHED" },
  });

  return {
    customerId,
    customerUserId,
    restaurantId,
    riderId,
    riderUserId,
    orderId,
    outboxId,
    cleanup: async () => {
      const queue = getDispatchQueue();
      const jobs = await queue.getJobs([
        "waiting",
        "delayed",
        "failed",
        "completed",
      ]);
      for (const job of jobs) {
        const isFixtureJob =
          ("outboxId" in job.data && job.data.outboxId === outboxId) ||
          job.name === "retry-undispatched-orders";
        if (isFixtureJob) await job.remove();
      }
      await closeDispatchQueue();
      await redis.zrem(RIDER_GEO_KEY, riderId);
      await redis.zrem(RIDER_LAST_SEEN_KEY, riderId);
      await redis.del("dispatch:retry-scan-throttle");
      await prisma.order.deleteMany({ where: { id: orderId } });
      await prisma.rider.deleteMany({ where: { id: riderId } });
      await prisma.restaurant.deleteMany({ where: { id: restaurantId } });
      await prisma.user.deleteMany({
        where: { id: { in: [customerUserId, restaurantUserId, riderUserId] } },
      });
    },
  };
};

const registerRiderLocation = async (fixture: DispatchFixture) => {
  await redis.geoadd(RIDER_GEO_KEY, 77.5946, 12.9716, fixture.riderId);
  await redis.zadd(RIDER_LAST_SEEN_KEY, Date.now(), fixture.riderId);
};

const customerToken = (userId: string) =>
  jwt.sign({ role: "CUSTOMER" }, env.JWT_SECRET, {
    algorithm: "HS256",
    subject: userId,
    expiresIn: "5m",
  });

const sleep = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

const waitForOrderLockWait = async (queryPart: string): Promise<boolean> => {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const [activity] = await prisma.$queryRaw<Array<{ count: bigint }>>`
      SELECT COUNT(*)::bigint AS "count"
      FROM pg_stat_activity
      WHERE pid <> pg_backend_pid()
        AND datname = current_database()
        AND state = 'active'
        AND wait_event_type = 'Lock'
        AND query ILIKE ${`%${queryPart}%`}
        AND query ILIKE '%"Order"%'
    `;
    if (Number(activity.count) > 0) return true;
    await sleep(25);
  }
  return false;
};

afterAll(async () => {
  await closeDispatchQueue();
});

describe("dispatch offer creation integration", () => {
  it("creates only one pending offer when two workers process the same order", async () => {
    const fixture = await createFixture();
    try {
      await registerRiderLocation(fixture);

      await Promise.all([
        processDispatchOrder(fixture.orderId, fixture.outboxId),
        processDispatchOrder(fixture.orderId, fixture.outboxId),
      ]);

      const offers = await prisma.dispatchOffer.findMany({
        where: { orderId: fixture.orderId },
        select: { riderId: true, status: true },
      });
      expect(offers).toEqual([
        { riderId: fixture.riderId, status: "PENDING" },
      ]);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("is idempotent when the same dispatch job is delivered more than once", async () => {
    const fixture = await createFixture();
    try {
      await registerRiderLocation(fixture);

      await processDispatchOrder(fixture.orderId, fixture.outboxId);
      await processDispatchOrder(fixture.orderId, fixture.outboxId);
      await processDispatchOrder(fixture.orderId, fixture.outboxId);

      const offers = await prisma.dispatchOffer.findMany({
        where: { orderId: fixture.orderId },
        select: { status: true },
      });
      expect(offers).toEqual([{ status: "PENDING" }]);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("reuses one cooldown-qualified expired offer under concurrent dispatch and allows acceptance", async () => {
    const fixture = await createFixture();
    try {
      await registerRiderLocation(fixture);
      const expiredOffer = await prisma.dispatchOffer.create({
        data: {
          orderId: fixture.orderId,
          riderId: fixture.riderId,
          status: "EXPIRED",
          expiresAt: new Date(Date.now() - 30_001),
        },
        select: { id: true },
      });

      await Promise.all([
        processDispatchOrder(fixture.orderId, fixture.outboxId),
        processDispatchOrder(fixture.orderId, fixture.outboxId),
      ]);

      const offers = await prisma.dispatchOffer.findMany({
        where: { orderId: fixture.orderId },
        select: { id: true, riderId: true, status: true, expiresAt: true },
      });
      expect(offers).toHaveLength(1);
      expect(offers[0]).toMatchObject({
        id: expiredOffer.id,
        riderId: fixture.riderId,
        status: "PENDING",
      });
      const [{ now: verificationTime }] = await prisma.$queryRaw<
        Array<{ now: Date }>
      >`SELECT clock_timestamp() AS "now"`;
      expect(offers[0].expiresAt.getTime()).toBeGreaterThan(
        verificationTime.getTime(),
      );
      expect(offers[0].expiresAt.getTime()).toBeLessThanOrEqual(
        verificationTime.getTime() + 30_000,
      );

      await expect(
        acceptDispatchOffer(fixture.riderUserId, fixture.riderId, expiredOffer.id),
      ).resolves.toEqual({
        offerId: expiredOffer.id,
        orderId: fixture.orderId,
        riderId: fixture.riderId,
      });
      const [offer, order] = await Promise.all([
        prisma.dispatchOffer.findUniqueOrThrow({
          where: { id: expiredOffer.id },
          select: { status: true },
        }),
        prisma.order.findUniqueOrThrow({
          where: { id: fixture.orderId },
          select: { assignedRiderId: true },
        }),
      ]);
      expect(offer.status).toBe("ACCEPTED");
      expect(order.assignedRiderId).toBe(fixture.riderId);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("leaves no pending offer when cancellation races with dispatch", async () => {
    const fixture = await createFixture();
    let releaseOrderLock: (() => void) | undefined;
    let signalOrderLock: (() => void) | undefined;
    const lockHeld = new Promise<void>((resolve) => {
      releaseOrderLock = resolve;
    });
    const orderLocked = new Promise<void>((resolve) => {
      signalOrderLock = resolve;
    });
    let blocker: Promise<unknown> | undefined;
    let cancellation: Promise<request.Response> | undefined;
    let dispatch: Promise<void> | undefined;

    try {
      await registerRiderLocation(fixture);
      blocker = prisma.$transaction(
        async (transaction) => {
          await transaction.$queryRaw`
            SELECT "id" FROM "Order" WHERE "id" = ${fixture.orderId}::uuid FOR UPDATE
          `;
          signalOrderLock?.();
          await lockHeld;
        },
        { timeout: 15_000 },
      );
      await orderLocked;

      cancellation = request(app)
        .post(`/api/orders/${fixture.orderId}/status`)
        .set("Authorization", `Bearer ${customerToken(fixture.customerUserId)}`)
        .send({ status: "CANCELLED" })
        .then((response) => response);
      const cancellationIsBlocked = await waitForOrderLockWait("UPDATE");
      if (!cancellationIsBlocked) {
        const response = await cancellation;
        throw new Error(
          `Cancellation did not wait for the order lock: ${response.status} ${response.text}`,
        );
      }

      dispatch = processDispatchOrder(fixture.orderId, fixture.outboxId);
      expect(await waitForOrderLockWait("FOR UPDATE")).toBe(true);
      releaseOrderLock?.();

      const cancellationResponse = await cancellation;
      expect(cancellationResponse.status).toBe(200);
      await blocker;
      await dispatch;

      const [order, offers, outbox] = await Promise.all([
        prisma.order.findUniqueOrThrow({
          where: { id: fixture.orderId },
          select: { status: true },
        }),
        prisma.dispatchOffer.findMany({
          where: { orderId: fixture.orderId },
          select: { status: true },
        }),
        prisma.dispatchOutbox.findUniqueOrThrow({
          where: { id: fixture.outboxId },
          select: { status: true },
        }),
      ]);
      expect(order.status).toBe("CANCELLED");
      expect(offers.filter((offer) => offer.status === "PENDING")).toHaveLength(0);
      expect(outbox.status).toBe("DONE");
    } finally {
      releaseOrderLock?.();
      await blocker?.catch(() => undefined);
      await cancellation?.catch(() => undefined);
      await dispatch?.catch(() => undefined);
      await fixture.cleanup();
    }
  }, 25_000);

  it("retries an undispatched order after a rider becomes available", async () => {
    const fixture = await createFixture(false);
    const previousNodeEnv = process.env.NODE_ENV;
    try {
      await processDispatchOrder(fixture.orderId, fixture.outboxId);
      const waiting = await prisma.dispatchOutbox.findUniqueOrThrow({
        where: { id: fixture.outboxId },
        select: { status: true, nextAttemptAt: true },
      });
      expect(waiting.status).toBe("FAILED");
      expect(waiting.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());

      await prisma.rider.update({
        where: { id: fixture.riderId },
        data: { isAvailable: true },
      });
      process.env.NODE_ENV = "development";
      await updateRiderLocation(
        fixture.riderUserId,
        fixture.riderId,
        12.9716,
        77.5946,
      );
      await processUndispatchedDispatchRetries();
      await processDispatchOrder(fixture.orderId, fixture.outboxId);

      const [offers, outbox] = await Promise.all([
        prisma.dispatchOffer.findMany({
          where: { orderId: fixture.orderId },
          select: { riderId: true, status: true },
        }),
        prisma.dispatchOutbox.findUniqueOrThrow({
          where: { id: fixture.outboxId },
          select: { status: true },
        }),
      ]);
      expect(offers).toEqual([
        { riderId: fixture.riderId, status: "PENDING" },
      ]);
      expect(outbox.status).toBe("PUBLISHED");
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      await fixture.cleanup();
    }
  }, 20_000);
});
