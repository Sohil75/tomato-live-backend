import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { prisma } from "../src/config/database";
import { processPaymentSucceeded } from "../src/modules/payments/payment.service";

describe("PostgreSQL payment webhook concurrency", () => {
  it("processes concurrent deliveries of the same event only once", async () => {
    const suffix = randomUUID();
    const customerId = randomUUID();
    const restaurantUserId = randomUUID();
    const restaurantId = randomUUID();
    const orderId = randomUUID();
    const eventId = `event_${suffix}`;

    try {
      await prisma.user.createMany({
        data: [
          {
            id: customerId,
            name: "Payment test customer",
            email: `payment-customer-${suffix}@test.local`,
            passwordHash: "test",
            role: "CUSTOMER",
          },
          {
            id: restaurantUserId,
            name: "Payment test restaurant owner",
            email: `payment-restaurant-${suffix}@test.local`,
            passwordHash: "test",
            role: "RESTAURANT",
          },
        ],
      });
      await prisma.restaurant.create({
        data: {
          id: restaurantId,
          userId: restaurantUserId,
          name: "Payment test restaurant",
          address: "Test",
          latitude: 12.9716,
          longitude: 77.5946,
        },
      });
      await prisma.order.create({
        data: {
          id: orderId,
          customerId,
          restaurantId,
          total: new Prisma.Decimal("49.99"),
          deliveryLatitude: 12.9716,
          deliveryLongitude: 77.5946,
        },
      });

      const payload = {
        id: eventId,
        type: "payment.succeeded" as const,
        data: { order_id: orderId, amount: 49.99 },
      };
      const results = await Promise.all([
        processPaymentSucceeded(payload),
        processPaymentSucceeded(payload),
      ]);

      expect(results.map((result) => result.duplicate).sort()).toEqual([
        false,
        true,
      ]);
      expect(
        await prisma.payment.count({ where: { providerEventId: eventId } }),
      ).toBe(1);
      const order = await prisma.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { status: true },
      });
      expect(order.status).toBe("PLACED");
    } finally {
      await prisma.order.deleteMany({ where: { id: orderId } });
      await prisma.restaurant.deleteMany({ where: { id: restaurantId } });
      await prisma.user.deleteMany({
        where: { id: { in: [customerId, restaurantUserId] } },
      });
    }
  });
});
