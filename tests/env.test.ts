import { describe, expect, it } from "vitest";
import { parseEnvironment } from "../src/config/env";

const productionEnvironment: NodeJS.ProcessEnv = {
  NODE_ENV: "production",
  PORT: "3000",
  DATABASE_URL: "postgresql://tomato:secret@db.internal:5432/tomato",
  REDIS_URL: "rediss://redis.internal:6380",
  JWT_SECRET: "K8v!zP3#nQ7@xL2$wM9^bR5&dT1*eF6?",
  JWT_EXPIRES_IN: "1h",
  WEBHOOK_SECRET: "h7Q!p2N@x9R#v5L$k3M^w8D&z1B*e6F?",
  ENABLE_EVAL_ENDPOINTS: "false",
  CORS_ORIGINS: "https://app.example.com,https://admin.example.com",
};

describe("production environment validation", () => {
  it("accepts strong secrets and exact HTTPS CORS origins", () => {
    const config = parseEnvironment(productionEnvironment);

    expect(config.CORS_ORIGINS).toEqual([
      "https://app.example.com",
      "https://admin.example.com",
    ]);
    expect(config.ENABLE_EVAL_ENDPOINTS).toBe(false);
  });

  it("rejects placeholder production secrets", () => {
    expect(() =>
      parseEnvironment({
        ...productionEnvironment,
        JWT_SECRET: "replace-with-a-random-secret-of-at-least-32-characters",
      }),
    ).toThrow(/JWT_SECRET/);
    expect(() =>
      parseEnvironment({
        ...productionEnvironment,
        WEBHOOK_SECRET: "replace-with-a-webhook-secret-of-at-least-32-characters",
      }),
    ).toThrow(/WEBHOOK_SECRET/);
    expect(() =>
      parseEnvironment({
        ...productionEnvironment,
        JWT_SECRET: "a".repeat(40),
      }),
    ).toThrow(/JWT_SECRET/);
  });

  it("rejects missing required production credentials", () => {
    const missingDatabase = { ...productionEnvironment };
    delete missingDatabase.DATABASE_URL;
    expect(() => parseEnvironment(missingDatabase)).toThrow(/DATABASE_URL/);

    const missingWebhookSecret = { ...productionEnvironment };
    delete missingWebhookSecret.WEBHOOK_SECRET;
    expect(() => parseEnvironment(missingWebhookSecret)).toThrow(/WEBHOOK_SECRET/);
  });

  it("accepts the required webhook secret only for enabled evaluation", () => {
    expect(() =>
      parseEnvironment({
        ...productionEnvironment,
        WEBHOOK_SECRET: "whsec_aiopen_r2_test",
      }),
    ).toThrow(/WEBHOOK_SECRET/);

    const evaluationConfig = parseEnvironment({
      ...productionEnvironment,
      ENABLE_EVAL_ENDPOINTS: "true",
      WEBHOOK_SECRET: "whsec_aiopen_r2_test",
    });
    expect(evaluationConfig.WEBHOOK_SECRET).toBe("whsec_aiopen_r2_test");
    expect(evaluationConfig.ENABLE_EVAL_ENDPOINTS).toBe(true);
  });

  it("rejects non-HTTPS CORS origins in production", () => {
    expect(() =>
      parseEnvironment({
        ...productionEnvironment,
        CORS_ORIGINS: "http://app.example.com",
      }),
    ).toThrow(/CORS_ORIGINS/);
  });
});
