import { z } from "zod";

const passwordSchema = z
  .string()
  .min(8)
  .refine((password) => Buffer.byteLength(password, "utf8") <= 72);

const emailSchema = z.string().trim().email().transform((email) => email.toLowerCase());

export const registerSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    email: emailSchema,
    password: passwordSchema,
  })
  .strict();

export const loginSchema = z
  .object({
    email: emailSchema,
    password: z.string().min(1).refine((password) => Buffer.byteLength(password, "utf8") <= 72),
  })
  .strict();
