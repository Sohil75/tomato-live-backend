import { z } from "zod";

export const supportChatRequestSchema = z
  .object({
    message: z.string().trim().min(1).max(2_000),
    order_id: z.string().uuid().transform((id) => id.toLowerCase()).optional(),
  })
  .strict();

export type SupportChatInput = z.infer<typeof supportChatRequestSchema>;
