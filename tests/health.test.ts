import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { queryRaw, ping } = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  ping: vi.fn(),
}));

vi.mock("../src/config/database", () => ({
  prisma: { $queryRaw: queryRaw },
}));

vi.mock("../src/config/redis", () => ({
  redis: { ping },
}));

import { app } from "../src/app";

describe("GET /api/health", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns healthy status when PostgreSQL and Redis respond", async () => {
    queryRaw.mockResolvedValue([{ "?column?": 1 }]);
    ping.mockResolvedValue("PONG");

    const response = await request(app).get("/api/health");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      success: true,
      server: "healthy",
      database: "healthy",
      redis: "healthy",
    });
    expect(queryRaw).toHaveBeenCalledOnce();
    expect(ping).toHaveBeenCalledOnce();
  });

  it("returns service unavailable when a dependency check fails", async () => {
    queryRaw.mockRejectedValue(new Error("database unavailable"));
    ping.mockResolvedValue("PONG");

    const response = await request(app).get("/api/health");

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      success: false,
      server: "healthy",
      database: "unhealthy",
      redis: "healthy",
    });
  });
});
