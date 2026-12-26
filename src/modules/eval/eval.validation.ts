import { z } from "zod";

export const evalActorsRequestSchema = z
  .object({
    riders: z.number().int().min(0).max(20),
    restaurants: z.number().int().min(0).max(10),
    customers: z.number().int().min(0).max(20),
    near: z
      .object({
        lat: z.number().finite().min(-90).max(90),
        lng: z.number().finite().min(-180).max(180),
      })
      .strict(),
    rider_capacity: z.number().int().min(1).max(10),
  })
  .strict()
  .refine(
    (input) => input.riders + input.restaurants + input.customers <= 30,
    { message: "At most 30 actors may be created per request" },
  );

export type EvalActorsRequest = z.infer<typeof evalActorsRequestSchema>;
