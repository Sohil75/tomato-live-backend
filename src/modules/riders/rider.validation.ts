import { z } from "zod";

export const riderIdSchema = z.string().uuid();
export const offerIdSchema = z.string().uuid();

export const riderLocationSchema = z.object({
  latitude: z.number().finite().min(-90).max(90),
  longitude: z.number().finite().min(-180).max(180),
}).strict();

export type RiderLocationInput = z.infer<typeof riderLocationSchema>;
