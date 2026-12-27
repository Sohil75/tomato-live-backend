import request from "supertest";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config/database", () => ({ prisma: {} }));
vi.mock("../src/config/redis", () => ({
  redis: {},
  createRedisPubSubConnection: vi.fn(),
  createBullQueueRedisConnection: vi.fn(),
  createBullWorkerRedisConnection: vi.fn(),
}));

import { app } from "../src/app";

describe("OpenAPI documentation", () => {
  it("serves Swagger UI and the generated OpenAPI JSON", async () => {
    const docsRedirect = await request(app).get("/docs");
    expect(docsRedirect.status).toBe(301);
    expect(docsRedirect.headers.location).toBe("/docs/");

    const uiResponse = await request(app).get("/docs/");
    expect(uiResponse.status).toBe(200);
    expect(uiResponse.headers["content-type"]).toContain("text/html");

    const specificationResponse = await request(app).get("/docs/openapi.json");
    expect(specificationResponse.status).toBe(200);
    expect(specificationResponse.headers["content-type"]).toContain(
      "application/json",
    );
    expect(specificationResponse.body.openapi).toBe("3.0.3");
    expect(
      specificationResponse.body.components.schemas.HealthResponse,
    ).toBeDefined();
    const paths = specificationResponse.body.paths as Record<
      string,
      Record<string, unknown>
    >;
    for (const path of [
      "/api/auth/register",
      "/api/auth/login",
      "/api/auth/me",
      "/api/orders",
      "/api/orders/{id}",
      "/api/orders/{id}/status",
      "/api/orders/{id}/track",
      "/api/riders/{id}/location",
      "/api/riders/{id}/offers",
      "/api/riders/{id}/offers/{offerId}/accept",
      "/api/payments/webhook",
      "/api/support/chat",
      "/api/support/ask",
      "/api/eval/actors",
    ]) {
      expect(paths[path], `missing OpenAPI path ${path}`).toBeDefined();
    }
    expect(paths["/api/orders"]).toHaveProperty("post");
    expect(
      (
        paths["/api/orders/{id}/track"].get as {
          responses: Record<string, { content: Record<string, unknown> }>;
        }
      ).responses["200"].content,
    ).toHaveProperty("text/event-stream");
    expect(paths["/api/support/ask"]).toHaveProperty("post");
  });
});
