import { DispatchOfferStatus, OrderStatus, Prisma } from "@prisma/client";
import { prisma } from "../../config/database";
import { redis } from "../../config/redis";
import { HttpError } from "../../middleware/http-error";
import {
  getDispatchQueue,
  type DispatchOrderJobData,
} from "./dispatch.queue";

export const RIDER_GEO_KEY = "riders:geo";
export const RIDER_LAST_SEEN_KEY = "riders:lastSeen";
export const RIDER_OFFLINE_AFTER_MS = 60_000;
export const RIDER_SEARCH_RADIUS_METERS = 10_000;
export const OFFER_EXPIRY_MS = 30_000;
const EXPIRED_OFFER_RETRY_COOLDOWN_MS = 30_000;
export const NO_RIDER_RETRY_MS = 60_000;
export const DISPATCH_RETRY_SCAN_THROTTLE_SECONDS = 10;
export const DISPATCH_RETRY_SCAN_BATCH_SIZE = 25;
export const DISPATCHABLE_ORDER_STATUSES: OrderStatus[] = [
  OrderStatus.PLACED,
  OrderStatus.ACCEPTED,
  OrderStatus.READY,
];
export const ACTIVE_ASSIGNED_ORDER_STATUSES: OrderStatus[] = [
  OrderStatus.PLACED,
  OrderStatus.ACCEPTED,
  OrderStatus.READY,
  OrderStatus.PICKED_UP,
];

const activeAssignedOrderStatusesSql = Prisma.join(
  ACTIVE_ASSIGNED_ORDER_STATUSES.map(
    (status) => Prisma.sql`${status}::"OrderStatus"`,
  ),
);
const dispatchableOrderStatusesFilter = {
  in: DISPATCHABLE_ORDER_STATUSES,
};
const isDispatchableOrder = (status: OrderStatus): boolean =>
  DISPATCHABLE_ORDER_STATUSES.includes(status);
const MAX_DISPATCH_TRANSACTION_ATTEMPTS = 3;
const RETRYABLE_TRANSACTION_ERROR_CODES = new Set([
  "P2034",
  "40001",
  "40P01",
]);

const getTransactionErrorCode = (error: unknown): string | undefined => {
  if (typeof error !== "object" || error === null) return undefined;
  const code = "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
  if (code && RETRYABLE_TRANSACTION_ERROR_CODES.has(code)) return code;
  if (
    "meta" in error &&
    typeof error.meta === "object" &&
    error.meta !== null &&
    "code" in error.meta &&
    typeof error.meta.code === "string"
  ) {
    return error.meta.code;
  }
  return code;
};

const runSerializableDispatchTransaction = async <T>(
  operation: (transaction: Prisma.TransactionClient) => Promise<T>,
): Promise<T> => {
  for (
    let attempt = 1;
    attempt <= MAX_DISPATCH_TRANSACTION_ATTEMPTS;
    attempt += 1
  ) {
    try {
      return await prisma.$transaction(operation, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
    } catch (error) {
      if (!RETRYABLE_TRANSACTION_ERROR_CODES.has(getTransactionErrorCode(error) ?? "")) {
        throw error;
      }
      if (attempt === MAX_DISPATCH_TRANSACTION_ATTEMPTS) {
        throw new HttpError(
          409,
          "Offer changed while being processed; retry the request",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, attempt * 25));
    }
  }
  throw new Error("Dispatch transaction retry loop exited unexpectedly");
};

interface GeoSearchResultRow {
  riderId: string;
  distance?: number;
}

const toStringId = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return String(value);
};

export const updateRiderLocation = async (
  authenticatedUserId: string,
  riderId: string,
  latitude: number,
  longitude: number,
): Promise<{ riderId: string; latitude: number; longitude: number; lastSeenAt: Date }> => {
  const rider = await prisma.rider.findUnique({
    where: { id: riderId },
    select: { id: true, userId: true },
  });
  if (!rider) throw new HttpError(404, "Rider not found");
  if (rider.userId !== authenticatedUserId) {
    throw new HttpError(403, "You can only update your own location");
  }

  const lastSeenAt = new Date();
  await Promise.all([
    redis.geoadd(RIDER_GEO_KEY, longitude, latitude, riderId),
    redis.zadd(RIDER_LAST_SEEN_KEY, lastSeenAt.getTime(), riderId),
  ]);
  if (process.env.NODE_ENV !== "test") {
    await enqueueUndispatchedRetryScan();
  }
  return { riderId, latitude, longitude, lastSeenAt };
};

const parseGeoSearchResult = (result: unknown): GeoSearchResultRow[] => {
  if (!Array.isArray(result)) return [];
  if (result.length > 0 && Array.isArray(result[0])) {
    return result.map((row) => {
      const values = row as unknown[];
      return {
        riderId: toStringId(values[0]),
        distance: values[1] === undefined ? undefined : Number(values[1]),
      };
    });
  }
  return result.map((value) => ({ riderId: toStringId(value) }));
};

export const findNearbyOnlineRiders = async (
  latitude: number,
  longitude: number,
): Promise<string[]> => {
  const result = await redis.geosearch(
    RIDER_GEO_KEY,
    "FROMLONLAT",
    longitude,
    latitude,
    "BYRADIUS",
    RIDER_SEARCH_RADIUS_METERS,
    "m",
    "ASC",
  );
  const nearby = parseGeoSearchResult(result);
  if (nearby.length === 0) return [];

  const cutoff = Date.now() - RIDER_OFFLINE_AFTER_MS;
  const lastSeen = await Promise.all(
    nearby.map((rider) => redis.zscore(RIDER_LAST_SEEN_KEY, rider.riderId)),
  );
  return nearby
    .filter((_rider, index) => {
      const seenAt = lastSeen[index];
      return seenAt !== null && Number(seenAt) > cutoff;
    })
    .map((rider) => rider.riderId);
};

export const enqueueDispatchJob = async (
  orderId: string,
  reason: DispatchOrderJobData["reason"] = "created",
): Promise<void> => {
  if (process.env.NODE_ENV === "test") return;

  const outbox = await prisma.dispatchOutbox.findUnique({
    where: { orderId },
  });
  if (!outbox) return;

  try {
    const claimed = await prisma.dispatchOutbox.updateMany({
      where: { id: outbox.id, status: { not: "DONE" } },
      data: {
        status: "PUBLISHING",
        attempts: { increment: 1 },
        nextAttemptAt: new Date(Date.now() + 15_000),
        lastError: null,
      },
    });
    if (claimed.count === 0) return;
    await getDispatchQueue().add(
      "dispatch-order",
      { type: "order", orderId, outboxId: outbox.id, reason },
      { jobId: `dispatch-${outbox.id}` },
    );
    await prisma.dispatchOutbox.updateMany({
      where: { id: outbox.id, status: "PUBLISHING" },
      data: { status: "PUBLISHED", publishedAt: new Date() },
    });
  } catch (error) {
    await prisma.dispatchOutbox.updateMany({
      where: { id: outbox.id, status: "PUBLISHING" },
      data: {
        status: "FAILED",
        nextAttemptAt: new Date(Date.now() + 2_000),
        lastError: error instanceof Error ? error.message : "Queue publish failed",
      },
    });
    console.error("Dispatch job publish failed:", error);
  }
};

const markOutboxForDispatchRetry = async (
  transaction: Prisma.TransactionClient,
  orderId: string,
): Promise<void> => {
  await transaction.dispatchOutbox.updateMany({
    where: { orderId, status: { not: "DONE" } },
    data: {
      status: "FAILED",
      nextAttemptAt: new Date(Date.now() + 2_000),
      lastError: "Offer expired; dispatch retry pending",
    },
  });
};

const enqueueExpiredOfferRetry = async (orderId: string): Promise<void> => {
  try {
    await enqueueDispatchJob(orderId, "offer-expired");
  } catch (error) {
    console.error("Failed to enqueue dispatch after offer expiry:", error);
  }
};

const enqueueUndispatchedRetryScan = async (): Promise<void> => {
  const claimed = await redis.set(
    "dispatch:retry-scan-throttle",
    "1",
    "EX",
    DISPATCH_RETRY_SCAN_THROTTLE_SECONDS,
    "NX",
  );
  if (claimed !== "OK") return;

  const bucket = Math.floor(Date.now() / (DISPATCH_RETRY_SCAN_THROTTLE_SECONDS * 1_000));
  await getDispatchQueue().add(
    "retry-undispatched-orders",
    { type: "retry-undispatched-orders" },
    {
      jobId: `dispatch-retry-scan-${bucket}`,
      removeOnComplete: { age: 600, count: 1_000 },
    },
  );
};

export const processUndispatchedDispatchRetries = async (): Promise<void> => {
  const outboxes = await prisma.dispatchOutbox.findMany({
    where: {
      status: "FAILED",
      order: {
        status: dispatchableOrderStatusesFilter,
        assignedRiderId: null,
        dispatchOffers: {
          none: { status: DispatchOfferStatus.PENDING },
        },
      },
    },
    orderBy: [{ nextAttemptAt: "asc" }, { createdAt: "asc" }],
    take: DISPATCH_RETRY_SCAN_BATCH_SIZE,
    select: { id: true, orderId: true },
  });

  for (const outbox of outboxes) {
    const claimed = await prisma.dispatchOutbox.updateMany({
      where: { id: outbox.id, status: "FAILED" },
      data: {
        status: "PENDING",
        nextAttemptAt: new Date(),
        lastError: null,
      },
    });
    if (claimed.count === 1) {
      await enqueueDispatchJob(outbox.orderId, "retry");
    }
  }
};

const scheduleOfferExpiry = async (
  orderId: string,
  outboxId: string,
  offerId: string,
  expiresAt: Date,
): Promise<void> => {
  try {
    await getDispatchQueue().add(
      "dispatch-order",
      { type: "order", orderId, outboxId, reason: "offer-expired" },
      {
        jobId: `dispatch-${outboxId}-expiry-${offerId}-${expiresAt.getTime()}`,
        delay: Math.max(0, expiresAt.getTime() - Date.now()),
      },
    );
  } catch (error) {
    await prisma.dispatchOutbox.updateMany({
      where: { id: outboxId, status: { not: "DONE" } },
      data: {
        status: "FAILED",
        nextAttemptAt: new Date(Date.now() + 2_000),
        lastError: error instanceof Error ? error.message : "Offer expiry scheduling failed",
      },
    });
    throw error;
  }
};

export const processDispatchOrder = async (
  orderId: string,
  outboxId: string,
): Promise<void> => {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      assignedRiderId: true,
      restaurant: { select: { latitude: true, longitude: true } },
    },
  });
  if (!order || !isDispatchableOrder(order.status) || order.assignedRiderId) {
    await prisma.dispatchOffer.updateMany({
      where: { orderId, status: DispatchOfferStatus.PENDING },
      data: { status: DispatchOfferStatus.EXPIRED },
    });
    await prisma.dispatchOutbox.updateMany({
      where: { id: outboxId },
      data: { status: "DONE", completedAt: new Date() },
    });
    return;
  }

  const now = new Date();
  await prisma.dispatchOffer.updateMany({
    where: {
      orderId,
      status: DispatchOfferStatus.PENDING,
      expiresAt: { lte: now },
    },
    data: { status: DispatchOfferStatus.EXPIRED },
  });

  const pendingOffer = await prisma.dispatchOffer.findFirst({
    where: { orderId, status: DispatchOfferStatus.PENDING },
    select: { id: true, expiresAt: true },
  });
  if (pendingOffer) {
    await scheduleOfferExpiry(orderId, outboxId, pendingOffer.id, pendingOffer.expiresAt);
    return;
  }

  const riderIds = await findNearbyOnlineRiders(
    order.restaurant.latitude,
    order.restaurant.longitude,
  );

  const riders = riderIds.length === 0
    ? []
    : await prisma.rider.findMany({
      where: { id: { in: riderIds }, isAvailable: true },
      select: {
        id: true,
        capacity: true,
        assignedOrders: {
          where: { status: { in: ACTIVE_ASSIGNED_ORDER_STATUSES } },
          select: { id: true },
        },
      },
    });

  const eligible = riders
    .filter((rider) => rider.assignedOrders.length < rider.capacity)
    .sort((a, b) => riderIds.indexOf(a.id) - riderIds.indexOf(b.id));

  const outcome = await runSerializableDispatchTransaction(async (transaction) => {
    const lockedOrders = await transaction.$queryRaw<
      Array<{ id: string; status: OrderStatus; assignedRiderId: string | null }>
    >`
      SELECT "id", "status", "assignedRiderId"
      FROM "Order"
      WHERE "id" = ${orderId}::uuid
      FOR UPDATE
    `;
    const lockedOrder = lockedOrders[0];
    if (!lockedOrder) return { kind: "ineligible" as const };
    if (
      !isDispatchableOrder(lockedOrder.status) ||
      lockedOrder.assignedRiderId !== null
    ) {
      await transaction.dispatchOffer.updateMany({
        where: { orderId, status: DispatchOfferStatus.PENDING },
        data: { status: DispatchOfferStatus.EXPIRED },
      });
      await transaction.dispatchOutbox.updateMany({
        where: { id: outboxId },
        data: { status: "DONE", completedAt: new Date() },
      });
      return { kind: "ineligible" as const };
    }

    const pending = await transaction.dispatchOffer.findFirst({
      where: { orderId, status: DispatchOfferStatus.PENDING },
      select: { id: true, expiresAt: true },
    });
    if (pending) {
      await transaction.dispatchOutbox.updateMany({
        where: { id: outboxId, status: { not: "DONE" } },
        data: { status: "PUBLISHED", lastError: null },
      });
      return {
        kind: "pending" as const,
        offerId: pending.id,
        expiresAt: pending.expiresAt,
      };
    }

    const previousOffers = await transaction.dispatchOffer.findMany({
      where: { orderId },
      select: { id: true, riderId: true, status: true, expiresAt: true },
    });
    const previouslyOffered = new Set(previousOffers.map((offer) => offer.riderId));
    const nextRider = eligible.find((rider) => !previouslyOffered.has(rider.id));
    let selectedOffer: { id: string; expiresAt: Date } | undefined;
    if (nextRider) {
      const expiresAt = new Date(Date.now() + OFFER_EXPIRY_MS);
      selectedOffer = await transaction.dispatchOffer.create({
        data: {
          orderId,
          riderId: nextRider.id,
          status: DispatchOfferStatus.PENDING,
          expiresAt,
        },
        select: { id: true, expiresAt: true },
      });
    } else {
      const expiredEligibleOffers = eligible
        .map((rider) =>
          previousOffers.find(
            (offer) =>
              offer.riderId === rider.id &&
              offer.status === DispatchOfferStatus.EXPIRED,
          ),
        )
        .filter((offer) => offer !== undefined);

      if (expiredEligibleOffers.length > 0) {
        const [{ now }] = await transaction.$queryRaw<
          Array<{ now: Date }>
        >`SELECT clock_timestamp() AS "now"`;
        const cooldownCutoff = new Date(
          now.getTime() - EXPIRED_OFFER_RETRY_COOLDOWN_MS,
        );
        const reusableOffer = expiredEligibleOffers.find(
          (offer) => offer.expiresAt.getTime() <= cooldownCutoff.getTime(),
        );

        if (reusableOffer) {
          const expiresAt = new Date(now.getTime() + OFFER_EXPIRY_MS);
          const reactivated = await transaction.dispatchOffer.updateMany({
            where: {
              id: reusableOffer.id,
              status: DispatchOfferStatus.EXPIRED,
              expiresAt: { lte: cooldownCutoff },
            },
            data: { status: DispatchOfferStatus.PENDING, expiresAt },
          });
          if (reactivated.count === 1) {
            selectedOffer = { id: reusableOffer.id, expiresAt };
          }
        }
      }
    }

    if (!selectedOffer) {
      await transaction.dispatchOutbox.updateMany({
        where: { id: outboxId, status: { not: "DONE" } },
        data: {
          status: "FAILED",
          nextAttemptAt: new Date(Date.now() + NO_RIDER_RETRY_MS),
          lastError: "No eligible rider available",
        },
      });
      return { kind: "unavailable" as const };
    }

    await transaction.dispatchOutbox.updateMany({
      where: { id: outboxId, status: { not: "DONE" } },
      data: { status: "PUBLISHED", lastError: null },
    });
    return {
      kind: "created" as const,
      offerId: selectedOffer.id,
      expiresAt: selectedOffer.expiresAt,
    };
  });

  if (outcome.kind === "ineligible") return;
  if (outcome.kind === "unavailable") return;
  await scheduleOfferExpiry(orderId, outboxId, outcome.offerId, outcome.expiresAt);
};

export const rejectDispatchOffer = async (
  authenticatedUserId: string,
  riderId: string,
  offerId: string,
): Promise<{ offerId: string; status: DispatchOfferStatus }> => {
  const outcome = await runSerializableDispatchTransaction(async (transaction) => {
    const rider = await transaction.rider.findUnique({
      where: { id: riderId },
      select: { id: true, userId: true },
    });
    if (!rider) throw new HttpError(404, "Rider not found");
    if (rider.userId !== authenticatedUserId) {
      throw new HttpError(403, "You can only reject your own offers");
    }

    const offerIdentity = await transaction.dispatchOffer.findUnique({
      where: { id: offerId },
      select: { id: true, orderId: true, riderId: true },
    });
    if (!offerIdentity || offerIdentity.riderId !== riderId) {
      throw new HttpError(404, "Offer not found");
    }

    const lockedOrders = await transaction.$queryRaw<
      Array<{ id: string }>
    >`SELECT "id" FROM "Order" WHERE "id" = ${offerIdentity.orderId}::uuid FOR UPDATE`;
    if (lockedOrders.length !== 1) throw new HttpError(404, "Order not found");

    const lockedRiders = await transaction.$queryRaw<
      Array<{ id: string; userId: string }>
    >`SELECT "id", "userId" FROM "Rider" WHERE "id" = ${riderId}::uuid FOR UPDATE`;
    if (lockedRiders.length !== 1) throw new HttpError(404, "Rider not found");
    if (lockedRiders[0].userId !== authenticatedUserId) {
      throw new HttpError(403, "You can only reject your own offers");
    }

    const lockedOffers = await transaction.$queryRaw<
      Array<{
        id: string;
        orderId: string;
        riderId: string;
        status: DispatchOfferStatus;
        expiresAt: Date;
      }>
    >`
      SELECT "id", "orderId", "riderId", "status", "expiresAt"
      FROM "DispatchOffer"
      WHERE "id" = ${offerId}::uuid
      FOR UPDATE
    `;
    const offer = lockedOffers[0];
    if (!offer || offer.riderId !== riderId || offer.orderId !== offerIdentity.orderId) {
      throw new HttpError(404, "Offer not found");
    }
    if (
      offer.status !== DispatchOfferStatus.PENDING &&
      offer.status !== DispatchOfferStatus.EXPIRED
    ) {
      throw new HttpError(409, "Offer is no longer pending");
    }

    const [{ now }] = await transaction.$queryRaw<
      Array<{ now: Date }>
    >`SELECT clock_timestamp() AS "now"`;
    if (offer.expiresAt.getTime() <= now.getTime()) {
      if (offer.status === DispatchOfferStatus.PENDING) {
        await transaction.dispatchOffer.update({
          where: { id: offerId },
          data: { status: DispatchOfferStatus.EXPIRED },
        });
      }
      await markOutboxForDispatchRetry(transaction, offer.orderId);
      return { kind: "expired" as const, orderId: offer.orderId };
    }
    if (offer.status === DispatchOfferStatus.EXPIRED) {
      throw new HttpError(409, "Offer is no longer pending");
    }

    const updated = await transaction.dispatchOffer.update({
      where: { id: offerId },
      data: { status: DispatchOfferStatus.REJECTED },
    });
    return {
      kind: "rejected" as const,
      orderId: offer.orderId,
      result: { offerId: updated.id, status: updated.status },
    };
  });

  if (outcome.kind === "expired") {
    await enqueueExpiredOfferRetry(outcome.orderId);
    throw new HttpError(410, "Offer has expired");
  }
  await enqueueDispatchJob(outcome.orderId, "offer-rejected");
  return outcome.result;
};

export const acceptDispatchOffer = async (
  authenticatedUserId: string,
  riderId: string,
  offerId: string,
): Promise<{ offerId: string; orderId: string; riderId: string }> => {
  const outcome = await runSerializableDispatchTransaction(async (transaction) => {
    const riderProfile = await transaction.rider.findUnique({
      where: { id: riderId },
      select: { id: true, userId: true },
    });
    if (!riderProfile) throw new HttpError(404, "Rider not found");
    if (riderProfile.userId !== authenticatedUserId) {
      throw new HttpError(403, "You can only accept offers for your own rider profile");
    }

    const offer = await transaction.dispatchOffer.findUnique({
      where: { id: offerId },
      select: { id: true, orderId: true, riderId: true },
    });
    if (!offer || offer.riderId !== riderId) throw new HttpError(404, "Offer not found");

    const lockedOrder = await transaction.$queryRaw<Array<{ id: string; status: OrderStatus; assignedRiderId: string | null }>>`
      SELECT "id", "status", "assignedRiderId"
      FROM "Order"
      WHERE "id" = ${offer.orderId}::uuid
      FOR UPDATE
    `;
    if (lockedOrder.length !== 1) throw new HttpError(404, "Order not found");
    const orderRow = lockedOrder[0];

    const lockedRider = await transaction.$queryRaw<Array<{ id: string; userId: string; capacity: number }>>`
      SELECT "id", "userId", "capacity"
      FROM "Rider"
      WHERE "id" = ${riderId}::uuid
      FOR UPDATE
    `;
    if (lockedRider.length !== 1) throw new HttpError(404, "Rider not found");
    if (lockedRider[0].userId !== authenticatedUserId) {
      throw new HttpError(403, "You can only accept offers for your own rider profile");
    }

    const lockedOffers = await transaction.$queryRaw<Array<{
      id: string;
      orderId: string;
      riderId: string;
      status: DispatchOfferStatus;
      expiresAt: Date;
    }>>`
      SELECT "id", "orderId", "riderId", "status", "expiresAt"
      FROM "DispatchOffer"
      WHERE "id" = ${offerId}::uuid
      FOR UPDATE
    `;
    const lockedOffer = lockedOffers[0];
    if (
      !lockedOffer ||
      lockedOffer.riderId !== riderId ||
      lockedOffer.orderId !== offer.orderId
    ) {
      throw new HttpError(404, "Offer not found");
    }

    if (lockedOffer.status === DispatchOfferStatus.ACCEPTED) {
      if (orderRow.assignedRiderId === riderId) {
        return {
          kind: "accepted" as const,
          result: { offerId: lockedOffer.id, orderId: lockedOffer.orderId, riderId },
        };
      }
      throw new HttpError(409, "Offer was already accepted");
    }
    if (
      lockedOffer.status !== DispatchOfferStatus.PENDING &&
      lockedOffer.status !== DispatchOfferStatus.EXPIRED
    ) {
      throw new HttpError(409, "Offer is no longer pending");
    }

    const [{ now }] = await transaction.$queryRaw<
      Array<{ now: Date }>
    >`SELECT clock_timestamp() AS "now"`;
    if (lockedOffer.expiresAt.getTime() <= now.getTime()) {
      if (lockedOffer.status === DispatchOfferStatus.PENDING) {
        await transaction.dispatchOffer.update({
          where: { id: offerId },
          data: { status: DispatchOfferStatus.EXPIRED },
        });
      }
      await markOutboxForDispatchRetry(transaction, lockedOffer.orderId);
      return { kind: "expired" as const, orderId: lockedOffer.orderId };
    }
    if (lockedOffer.status === DispatchOfferStatus.EXPIRED) {
      throw new HttpError(409, "Offer is no longer pending");
    }
    if (orderRow.assignedRiderId) throw new HttpError(409, "Order is already assigned");
    if (orderRow.status === OrderStatus.CANCELLED || orderRow.status === OrderStatus.DELIVERED) {
      throw new HttpError(409, "Order is no longer available");
    }

    const activeCount = await transaction.$queryRaw<Array<{ count: bigint }>>`
      SELECT COUNT(*)::bigint AS "count"
      FROM "Order"
      WHERE "assignedRiderId" = ${riderId}::uuid
        AND "status" IN (${activeAssignedOrderStatusesSql})
    `;
    if (Number(activeCount[0].count) >= lockedRider[0].capacity) {
      throw new HttpError(409, "Rider has reached capacity");
    }

    await transaction.order.update({
      where: { id: offer.orderId },
      data: { assignedRiderId: riderId },
    });
    await transaction.dispatchOffer.update({
      where: { id: offerId },
      data: { status: DispatchOfferStatus.ACCEPTED },
    });
    await transaction.dispatchOffer.updateMany({
      where: {
        orderId: offer.orderId,
        id: { not: offerId },
        status: DispatchOfferStatus.PENDING,
      },
      data: { status: DispatchOfferStatus.EXPIRED },
    });

    await transaction.dispatchOutbox.updateMany({
      where: { orderId: offer.orderId },
      data: { status: "DONE", completedAt: new Date(now) },
    });
    return {
      kind: "accepted" as const,
      result: { offerId: lockedOffer.id, orderId: lockedOffer.orderId, riderId },
    };
  });

  if (outcome.kind === "expired") {
    await enqueueExpiredOfferRetry(outcome.orderId);
    throw new HttpError(410, "Offer has expired");
  }
  return outcome.result;
};

export const getRiderOffers = async (
  authenticatedUserId: string,
  riderId: string,
) => {
  const rider = await prisma.rider.findUnique({
    where: { id: riderId },
    select: { id: true, userId: true },
  });
  if (!rider) throw new HttpError(404, "Rider not found");
  if (rider.userId !== authenticatedUserId) {
    throw new HttpError(403, "You can only view your own offers");
  }
  return prisma.dispatchOffer.findMany({
    where: {
      riderId,
      status: DispatchOfferStatus.PENDING,
      expiresAt: { gt: new Date() },
    },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      orderId: true,
      status: true,
      expiresAt: true,
      createdAt: true,
    },
  });
};
