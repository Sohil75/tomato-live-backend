import { OrderStatus, Prisma } from "@prisma/client";
import { z } from "zod";

const moneySchema = z
  .number()
  .finite()
  .positive()
  .max(99_999_999.99)
  .refine((value) => new Prisma.Decimal(value.toString()).decimalPlaces() <= 2);

export const createOrderSchema = z
  .object({
    restaurantId: z.string().uuid().transform((id) => id.toLowerCase()),
    deliveryLat: z.number().finite().min(-90).max(90),
    deliveryLng: z.number().finite().min(-180).max(180),
    items: z
      .array(
        z
          .object({
            name: z.string().trim().min(1).max(200),
            quantity: z.number().int().positive().max(2_147_483_647),
            unitPrice: moneySchema,
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

export const idempotencyKeySchema = z.string().trim().min(1).max(255);

export const orderIdSchema = z.string().uuid();

export const orderStatusSchema = z
  .object({
    status: z.enum([
      OrderStatus.ACCEPTED,
      OrderStatus.READY,
      OrderStatus.PICKED_UP,
      OrderStatus.DELIVERED,
      OrderStatus.CANCELLED,
    ]),
  })
  .strict();

export type CreateOrderInput = z.infer<typeof createOrderSchema>;
