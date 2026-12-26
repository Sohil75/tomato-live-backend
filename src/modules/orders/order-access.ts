import { prisma } from "../../config/database";
import type { AuthenticatedUser } from "../../middleware/authenticate";
import { HttpError } from "../../middleware/http-error";

export const getVisibleOrder = async (
  orderId: string,
  requester: AuthenticatedUser,
) => {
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

  if (!order) throw new HttpError(404, "Order not found");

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
