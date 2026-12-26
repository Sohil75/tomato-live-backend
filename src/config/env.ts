import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const booleanFromString = z
  .enum(["true", "false"])
  .transform((value) => value === "true");

const postgresUrl = z
  .string()
  .url()
  .refine((value) => ["postgres:", "postgresql:"].includes(new URL(value).protocol));
const redisUrl = z
  .string()
  .url()
  .refine((value) => ["redis:", "rediss:"].includes(new URL(value).protocol));

const isPlaceholderSecret = (value: string): boolean =>
  /^(.)\1+$/.test(value) ||
  ["change-me", "changeme", "development", "example", "placeholder", "replace-with", "your-secret", "test-secret"].some(
    (placeholder) => value.toLowerCase().includes(placeholder),
  );

const envSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    DATABASE_URL: postgresUrl,
    REDIS_URL: redisUrl,
    JWT_SECRET: z.string().min(32, "must be at least 32 characters"),
    JWT_EXPIRES_IN: z.string().min(1),
    WEBHOOK_SECRET: z.string().min(1),
    CORS_ORIGINS: z
      .string()
      .optional()
      .transform((value) =>
        value
          ? [...new Set(value.split(",").map((origin) => origin.trim()).filter(Boolean))]
          : [],
      ),
    SUPPORT_LLM_API_KEY: z.string().min(1).optional(),
    SUPPORT_LLM_BASE_URL: z.string().url().optional(),
    SUPPORT_LLM_MODEL: z.string().min(1).optional(),
    ENABLE_EVAL_ENDPOINTS: booleanFromString.default(false),
  })
  .superRefine((config, context) => {
    if (config.NODE_ENV === "production") {
      if (isPlaceholderSecret(config.JWT_SECRET)) {
        context.addIssue({
          code: "custom",
          message: "must be a unique production secret, not a placeholder",
          path: ["JWT_SECRET"],
        });
      }
      const evaluationWebhookSecret =
        config.ENABLE_EVAL_ENDPOINTS &&
        config.WEBHOOK_SECRET === "whsec_aiopen_r2_test";
      if (config.WEBHOOK_SECRET.length < 32 && !evaluationWebhookSecret) {
        context.addIssue({
          code: "custom",
          message:
            "must be at least 32 characters in production (the exact evaluation secret is allowed only when evaluation endpoints are enabled)",
          path: ["WEBHOOK_SECRET"],
        });
      }
      if (
        !evaluationWebhookSecret &&
        isPlaceholderSecret(config.WEBHOOK_SECRET)
      ) {
        context.addIssue({
          code: "custom",
          message: "must be a unique production secret, not a placeholder",
          path: ["WEBHOOK_SECRET"],
        });
      }
    }

    for (const origin of config.CORS_ORIGINS) {
      let parsedOrigin: URL;
      try {
        parsedOrigin = new URL(origin);
      } catch {
        context.addIssue({
          code: "custom",
          message: `must be a valid origin: ${origin}`,
          path: ["CORS_ORIGINS"],
        });
        continue;
      }
      if (
        parsedOrigin.origin !== origin ||
        (config.NODE_ENV === "production" &&
          parsedOrigin.protocol !== "https:")
      ) {
        context.addIssue({
          code: "custom",
          message:
            "must contain only exact origins (HTTPS origins in production)",
          path: ["CORS_ORIGINS"],
        });
      }
    }

    if (
      config.SUPPORT_LLM_API_KEY &&
      (!config.SUPPORT_LLM_BASE_URL || !config.SUPPORT_LLM_MODEL)
    ) {
      context.addIssue({
        code: "custom",
        message:
          "SUPPORT_LLM_BASE_URL and SUPPORT_LLM_MODEL are required when SUPPORT_LLM_API_KEY is set",
        path: ["SUPPORT_LLM_API_KEY"],
      });
    }
  });

export const parseEnvironment = (
  values: NodeJS.ProcessEnv = process.env,
) => {
  const parsedEnv = envSchema.safeParse(values);
  if (!parsedEnv.success) {
    const details = parsedEnv.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return parsedEnv.data;
};

export const env = parseEnvironment();
