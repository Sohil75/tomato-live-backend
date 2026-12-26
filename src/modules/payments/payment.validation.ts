import { Prisma } from "@prisma/client";
import { z } from "zod";

const amountSchema = z
  .number()
  .finite()
  .positive()
  .max(99_999_999.99)
  .refine(
    (amount) =>
      new Prisma.Decimal(amount.toString()).decimalPlaces() <= 2,
    "Amount must have at most two decimal places",
  );

export const paymentWebhookPayloadSchema = z
  .object({
    id: z.string().trim().min(1).max(255),
    type: z.literal("payment.succeeded"),
    data: z
      .object({
        order_id: z.string().uuid().transform((id) => id.toLowerCase()),
        amount: amountSchema,
      })
      .strict(),
  })
  .strict();

export type PaymentWebhookPayload = z.infer<
  typeof paymentWebhookPayloadSchema
>;
