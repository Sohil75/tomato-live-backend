import http from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const messageListeners = new Set<(channel: string, message: string) => void>();
  const errorListeners = new Set<(error: Error) => void>();
  const subscriber = {
    on: vi.fn((event: string, listener: (...args: never[]) => void) => {
      if (event === "message") {
        messageListeners.add(listener as (channel: string, message: string) => void);
      } else if (event === "error") {
        errorListeners.add(listener as (error: Error) => void);
      }
      return subscriber;
    }),
    off: vi.fn((event: string, listener: (...args: never[]) => void) => {
      if (event === "message") {
        messageListeners.delete(listener as (channel: string, message: string) => void);
      } else if (event === "error") {
        errorListeners.delete(listener as (error: Error) => void);
      }
      return subscriber;
    }),
    subscribe: vi.fn(async () => 1),
    unsubscribe: vi.fn(async () => 1),
    quit: vi.fn(async () => "OK"),
    disconnect: vi.fn(),
    emitMessage: (channel: string, message: string) => {
      for (const listener of messageListeners) listener(channel, message);
    },
    clear: () => {
      messageListeners.clear();
      errorListeners.clear();
    },
  };
  return {
    subscriber,
    visibleOrder: {} as Record<string, unknown>,
    trackingOrder: {} as Record<string, unknown>,
    orderFindUnique: vi.fn(),
    orderFindMany: vi.fn(),
    riderFindUnique: vi.fn(),
    publish: vi.fn(async (channel: string, message: string) => {
      subscriber.emitMessage(channel, message);
      return 1;
    }),
    geopos: vi.fn(),
    zscore: vi.fn(),
    geoadd: vi.fn(),
    zadd: vi.fn(),
  };
});

vi.mock("../src/config/database", () => ({
  prisma: {
    order: {
      findUnique: mocks.orderFindUnique,
      findMany: mocks.orderFindMany,
    },
    rider: { findUnique: mocks.riderFindUnique },
  },
}));

vi.mock("../src/config/redis", () => ({
  redis: {
    publish: mocks.publish,
    geopos: mocks.geopos,
    zscore: mocks.zscore,
    geoadd: mocks.geoadd,
    zadd: mocks.zadd,
  },
  createRedisPubSubConnection: () => mocks.subscriber,
}));

import { env } from "../src/config/env";
import { app } from "../src/app";
import {
  calculateEtaMinutes,
  publishOrderStatusUpdate,
} from "../src/modules/orders/order-tracking.service";

const orderId = "00000000-0000-4000-8000-000000000401";
const customerId = "00000000-0000-4000-8000-000000000402";
const otherCustomerId = "00000000-0000-4000-8000-000000000403";
const riderId = "00000000-0000-4000-8000-000000000404";
const riderUserId = "00000000-0000-4000-8000-000000000405";
let server: ReturnType<typeof app.listen>;
let baseUrl = "";

const tokenFor = (id: string, role: string) =>
  jwt.sign({ role }, env.JWT_SECRET, {
    algorithm: "HS256",
    subject: id,
    expiresIn: "1h",
  });

const customerToken = () => tokenFor(customerId, "CUSTOMER");
const otherCustomerToken = () => tokenFor(otherCustomerId, "CUSTOMER");
const riderToken = () => tokenFor(riderUserId, "RIDER");

const openStream = async (token = customerToken()) => {
  const address = server.address() as AddressInfo;
  const responsePromise = new Promise<{
    response: http.IncomingMessage;
    getText: () => string;
    waitFor: (eventName: string) => Promise<string>;
  }>((resolve, reject) => {
    const chunks: string[] = [];
    const req = http.get(
      `http://127.0.0.1:${address.port}/api/orders/${orderId}/track`,
      { headers: { Authorization: `Bearer ${token}` } },
      (response) => {
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => chunks.push(chunk));
        const getText = () => chunks.join("");
        resolve({
          response,
          getText,
          waitFor: (eventName) =>
            new Promise((resolveEvent, rejectEvent) => {
              let onData: (() => void) | undefined;
              let onError: ((error: Error) => void) | undefined;
              const findEvent = () => {
                const text = getText();
                const eventStart = text.lastIndexOf(`event: ${eventName}\n`);
                if (eventStart >= 0) {
                  const eventEnd = text.indexOf("\n\n", eventStart);
                  if (eventEnd >= 0) {
                    if (onData) response.off("data", onData);
                    if (onError) response.off("error", onError);
                    resolveEvent(text.slice(eventStart, eventEnd));
                    return true;
                  }
                }
                return false;
              };
              if (!findEvent()) {
                onData = () => {
                  if (!findEvent()) return;
                };
                onError = (error: Error) => {
                  response.off("data", onData);
                  rejectEvent(error);
                };
                response.on("data", onData);
                response.on("error", onError);
              }
            }),
        });
      },
    );
    req.on("error", reject);
  });
  return responsePromise;
};

const closeStream = async (response: http.IncomingMessage): Promise<void> => {
  if (response.closed) return;
  const closed = new Promise<void>((resolve) => response.once("close", resolve));
  response.destroy();
  await closed;
};

describe("order tracking SSE", () => {
  beforeAll(async () => {
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.subscriber.clear();
    mocks.visibleOrder = {
      id: orderId,
      status: "READY",
      customerId,
      total: "22.00",
      deliveryLatitude: 12.9716,
      deliveryLongitude: 77.5946,
      restaurant: {
        id: "00000000-0000-4000-8000-000000000406",
        name: "Tomato",
        address: "Address",
        userId: "00000000-0000-4000-8000-000000000407",
      },
      items: [],
      dispatchOffers: [],
    };
    mocks.trackingOrder = {
      id: orderId,
      status: "READY",
      assignedRiderId: null,
      deliveryLatitude: 12.9716,
      deliveryLongitude: 77.5946,
      restaurant: { latitude: 12.9716, longitude: 77.5946 },
    };
    mocks.orderFindUnique.mockImplementation(({ select }: { select: Record<string, unknown> }) =>
      "assignedRiderId" in select
        ? mocks.trackingOrder
        : mocks.visibleOrder,
    );
    mocks.orderFindMany.mockResolvedValue([]);
    mocks.riderFindUnique.mockResolvedValue({ id: riderId, userId: riderUserId });
    mocks.geopos.mockResolvedValue([[ "77.5946", "12.9716" ]]);
    mocks.zscore.mockResolvedValue(String(Date.now()));
    mocks.geoadd.mockResolvedValue(1);
    mocks.zadd.mockResolvedValue(1);
  });

  it("denies an authenticated user who does not own the order", async () => {
    const response = await request(app)
      .get(`/api/orders/${orderId}/track`)
      .set("Authorization", `Bearer ${otherCustomerToken()}`);

    expect(response.status).toBe(403);
    expect(response.headers["content-type"]).toContain("application/json");
    expect(mocks.subscriber.subscribe).not.toHaveBeenCalled();
  });

  it("opens an authorized stream with an immediate snapshot", async () => {
    const stream = await openStream();
    try {
      const snapshotEvent = await stream.waitFor("snapshot");
      expect(stream.response.headers["content-type"]).toContain("text/event-stream");
      expect(stream.response.headers["cache-control"]).toContain("no-cache");
      expect(snapshotEvent).toContain(`"orderId":"${orderId}"`);
      expect(snapshotEvent).toContain(`"etaMinutes":null`);
    } finally {
      await closeStream(stream.response);
    }
  });

  it("sends status events to the authorized order stream", async () => {
    const stream = await openStream();
    try {
      await stream.waitFor("snapshot");
      const timestamp = new Date();
      await publishOrderStatusUpdate(orderId, "READY", timestamp);
      const statusEvent = await stream.waitFor("status");
      expect(statusEvent).toContain('"status":"READY"');
      expect(statusEvent).toContain(timestamp.toISOString());
    } finally {
      await closeStream(stream.response);
    }
  });

  it("publishes rider location updates only to orders assigned to that rider", async () => {
    const stream = await openStream();
    mocks.trackingOrder = {
      ...mocks.trackingOrder,
      assignedRiderId: riderId,
    };
    mocks.orderFindMany.mockResolvedValue([
      {
        id: orderId,
        status: "READY",
        deliveryLatitude: 12.98,
        deliveryLongitude: 77.6,
        restaurant: { latitude: 12.9716, longitude: 77.5946 },
      },
    ]);

    try {
      await stream.waitFor("snapshot");
      const locationResponse = await request(app)
        .post(`/api/riders/${riderId}/location`)
        .set("Authorization", `Bearer ${riderToken()}`)
        .send({ latitude: 12.972, longitude: 77.595 });
      expect(locationResponse.status).toBe(200);

      const locationEvent = await stream.waitFor("location");
      expect(locationEvent).toContain(`"orderId":"${orderId}"`);
      expect(locationEvent).toContain('"latitude":12.972');
      expect(locationEvent).toContain('"etaMinutes":');
      expect(mocks.orderFindMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { assignedRiderId: riderId, status: expect.anything() } }),
      );
    } finally {
      await closeStream(stream.response);
    }
  });

  it("sends heartbeat events periodically", async () => {
    const stream = await openStream();
    try {
      await stream.waitFor("snapshot");
      const heartbeat = await new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("heartbeat timeout")),
          18_000,
        );
        void stream.waitFor("heartbeat").then(
          (event) => {
            clearTimeout(timeout);
            resolve(event);
          },
          (error: unknown) => {
            clearTimeout(timeout);
            reject(error);
          },
        );
      });
      expect(heartbeat).toContain(`"orderId":"${orderId}"`);
    } finally {
      await closeStream(stream.response);
    }
  }, 20_000);

  it.each(["DELIVERED", "CANCELLED"] as const)(
    "closes the stream when status becomes %s",
    async (status) => {
      const stream = await openStream();
      try {
        await stream.waitFor("snapshot");
        const ended = new Promise<void>((resolve) => {
          if (stream.response.readableEnded) resolve();
          else stream.response.once("end", resolve);
        });
        await publishOrderStatusUpdate(orderId, status, new Date());
        await stream.waitFor("status");
        await ended;
        expect(stream.response.complete).toBe(true);
      } finally {
        await closeStream(stream.response);
      }
    },
  );

  it("returns null ETA when a required coordinate is missing", () => {
    expect(calculateEtaMinutes(12.9, 77.5, null, 77.6)).toBeNull();
    expect(calculateEtaMinutes(null, 77.5, 12.9, 77.6)).toBeNull();
  });

  it("cleans up the subscription on client disconnect", async () => {
    const stream = await openStream();
    await stream.waitFor("snapshot");
    await closeStream(stream.response);
    await vi.waitFor(() => {
      expect(mocks.subscriber.unsubscribe).toHaveBeenCalledWith(
        `order-tracking:${orderId}`,
      );
      expect(mocks.subscriber.quit).toHaveBeenCalled();
    });
  });
});
