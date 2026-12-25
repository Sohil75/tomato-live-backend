import { createHash } from "node:crypto";
import { OrderStatus, Prisma, type UserRole } from "@prisma/client";
import { prisma } from "../../config/database";
import type { AuthenticatedUser } from "../../middleware/authenticate";
import { HttpError } from "../../middleware/http-error";
import type { CreateOrderInput } from "./order.validation";

const orderSummarySelect = {
  id: true,
  status: true,
  total: true,
} satisfies Prisma.OrderSelect;

const idempotencyOrderSelect = {
  requestHash: true,
  order: { select: orderSummarySelect },
} satisfies Prisma.IdempotencyKeySelect;

const toRequestHash = (input: CreateOrderInput): string => {
  const canonicalRequest = {
    restaurantId: input.restaurantId,
    deliveryLat: input.deliveryLat,
    deliveryLng: input.deliveryLng,
    items: input.items.map((item) => ({
      name: item.name,
      quantity: item.quantity,
      unitPrice: new Prisma.Decimal(item.unitPrice.toString()).toFixed(2),
    })),
  };

  return createHash("sha256").update(JSON.stringify(canonicalRequest)).digest("hex");
};

const orderTotal = (input: CreateOrderInput): Prisma.Decimal => {
  const total = input.items.reduce(
    (sum, item) =>
      sum.plus(new Prisma.Decimal(item.unitPrice.toString()).mul(item.quantity)),
    new Prisma.Decimal(0),
  );

  if (total.greaterThan("99999999.99")) {
    throw new HttpError(400, "Order total exceeds the supported amount");
  }

  return total;
};

const idempotencyWhere = (userId: string, key: string) => ({
  userId_key: { userId, key },
});

const getExistingOrder = async (
  userId: string,
  key: string,
  requestHash: string,
) => {
  const existing = await prisma.idempotencyKey.findUnique({
    where: idempotencyWhere(userId, key),
    select: idempotencyOrderSelect,
  });

  if (!existing) {
    return null;
  }

  if (existing.requestHash !== requestHash) {
    throw new HttpError(409, "Idempotency key was already used with a different request");
  }

  return existing.order;
};

export const createOrder = async (
  customerId: string,
  key: string,
  input: CreateOrderInput,
) => {
  const requestHash = toRequestHash(input);
  const total = orderTotal(input);

  try {
    return await prisma.$transaction(async (transaction) => {
      const existing = await transaction.idempotencyKey.findUnique({
        where: idempotencyWhere(customerId, key),
        select: idempotencyOrderSelect,
      });

      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new HttpError(
            409,
            "Idempotency key was already used with a different request",
          );
        }
        return existing.order;
      }

      const restaurant = await transaction.restaurant.findUnique({
        where: { id: input.restaurantId },
        select: { isActive: true },
      });

      if (!restaurant?.isActive) {
        throw new HttpError(404, "Restaurant not found or inactive");
      }

      const order = await transaction.order.create({
        data: {
          customerId,
          restaurantId: input.restaurantId,
          status: OrderStatus.PLACED,
          total,
          deliveryLatitude: input.deliveryLat,
          deliveryLongitude: input.deliveryLng,
          items: {
            create: input.items.map((item) => ({
              name: item.name,
              quantity: item.quantity,
              unitPrice: new Prisma.Decimal(item.unitPrice.toString()),
            })),
          },
        },
        select: orderSummarySelect,
      });

      await transaction.idempotencyKey.create({
        data: {
          key,
          userId: customerId,
          requestHash,
          orderId: order.id,
        },
      });

      return order;
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      const existing = await getExistingOrder(customerId, key, requestHash);
      if (existing) {
        return existing;
      }
    }

    throw error;
  }
};

export const getOrder = async (orderId: string, requester: AuthenticatedUser) => {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      total: true,
      deliveryLatitude: true,
      deliveryLongitude: true,
      placedAt: true,
      acceptedAt: true,
      readyAt: true,
      pickedUpAt: true,
      deliveredAt: true,
      cancelledAt: true,
      createdAt: true,
      updatedAt: true,
      customerId: true,
      restaurant: {
        select: { id: true, name: true, address: true, userId: true },
      },
      items: {
        select: { id: true, name: true, quantity: true, unitPrice: true },
      },
      dispatchOffers: {
        where: { status: "ACCEPTED" },
        select: { rider: { select: { userId: true } } },
      },
    },
  });

  if (!order) {
    throw new HttpError(404, "Order not found");
  }

  const isOwner =
    (requester.role === "CUSTOMER" && order.customerId === requester.id) ||
    (requester.role === "RESTAURANT" &&
      order.restaurant.userId === requester.id) ||
    (requester.role === "RIDER" &&
      order.dispatchOffers.some((offer) => offer.rider.userId === requester.id));

  if (requester.role !== "ADMIN" && !isOwner) {
    throw new HttpError(403, "Access denied");
  }

  const {
    customerId: _customerId,
    dispatchOffers: _dispatchOffers,
    restaurant: { userId: _restaurantUserId, ...restaurant },
    ...safeOrder
  } = order;

  return { ...safeOrder, restaurant };
};

const isNormalTransition = (
  current: OrderStatus,
  next: OrderStatus,
): boolean => {
  const transitions: Partial<Record<OrderStatus, OrderStatus>> = {
    PLACED: OrderStatus.ACCEPTED,
    ACCEPTED: OrderStatus.READY,
    READY: OrderStatus.PICKED_UP,
    PICKED_UP: OrderStatus.DELIVERED,
  };

  return transitions[current] === next;
};

const cancellationAllowedForRole = (
  role: UserRole,
  order: {
    customerId: string;
    restaurant: { userId: string | null };
  },
  requesterId: string,
): boolean => {
  if (role === "ADMIN") {
    return true;
  }

  if (role === "CUSTOMER") {
    return order.customerId === requesterId;
  }

  if (role === "RESTAURANT") {
    return order.restaurant.userId === requesterId;
  }

  return false;
};

export const updateOrderStatus = async (
  orderId: string,
  requester: AuthenticatedUser,
  nextStatus: OrderStatus,
) =>
  prisma.$transaction(async (transaction) => {
    const order = await transaction.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        status: true,
        customerId: true,
        restaurant: { select: { userId: true } },
        dispatchOffers: {
          where: { status: "ACCEPTED" },
          select: { rider: { select: { userId: true } } },
        },
      },
    });

    if (!order) {
      throw new HttpError(404, "Order not found");
    }

    if (nextStatus === OrderStatus.CANCELLED) {
      if (!cancellationAllowedForRole(requester.role, order, requester.id)) {
        throw new HttpError(403, "Access denied");
      }
      if (
        order.status === OrderStatus.DELIVERED ||
        order.status === OrderStatus.CANCELLED ||
        (requester.role !== "ADMIN" && order.status === OrderStatus.PICKED_UP)
      ) {
        throw new HttpError(409, "Order cannot be cancelled in its current state");
      }
    } else {
      if (
        (requester.role === "RESTAURANT" &&
          (nextStatus === OrderStatus.ACCEPTED ||
            nextStatus === OrderStatus.READY) &&
          order.restaurant.userId !== requester.id) ||
        (requester.role === "RIDER" &&
          (nextStatus === OrderStatus.PICKED_UP ||
            nextStatus === OrderStatus.DELIVERED) &&
          !order.dispatchOffers.some(
            (offer) => offer.rider.userId === requester.id,
          ))
      ) {
        throw new HttpError(403, "Access denied");
      }

      const roleCanPerformTransition =
        (requester.role === "RESTAURANT" &&
          (nextStatus === OrderStatus.ACCEPTED ||
            nextStatus === OrderStatus.READY)) ||
        (requester.role === "RIDER" &&
          (nextStatus === OrderStatus.PICKED_UP ||
            nextStatus === OrderStatus.DELIVERED));

      if (!roleCanPerformTransition) {
        throw new HttpError(403, "Access denied");
      }

      if (!isNormalTransition(order.status, nextStatus)) {
        throw new HttpError(409, "Invalid order status transition");
      }
    }

    const timestampField: Partial<
      Record<OrderStatus, "acceptedAt" | "readyAt" | "pickedUpAt" | "deliveredAt" | "cancelledAt">
    > = {
      ACCEPTED: "acceptedAt",
      READY: "readyAt",
      PICKED_UP: "pickedUpAt",
      DELIVERED: "deliveredAt",
      CANCELLED: "cancelledAt",
    };

    const field = timestampField[nextStatus];
    const updated = await transaction.order.updateMany({
      where: { id: orderId, status: order.status },
      data: {
        status: nextStatus,
        ...(field ? { [field]: new Date() } : {}),
      },
    });

    if (updated.count !== 1) {
      throw new HttpError(409, "Order status changed; retry the request");
    }

    return transaction.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { id: true, status: true, updatedAt: true },
    });
  });
