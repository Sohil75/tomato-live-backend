import { createHmac } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Prisma, PaymentStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  state: {
    orderExists: true,
    orderTotal: "1000.00",
    payments: [] as Array<{
      providerEventId: string;
      orderId: string;
      amount: string;
      status: string;
    }>,
  },
  transaction: vi.fn(),
  queryRaw: vi.fn(),
  orderFindUnique: vi.fn(),
  paymentFindUnique: vi.fn(),
  paymentFindFirst: vi.fn(),
  paymentCreate: vi.fn(),
}));

vi.mock("../src/config/database", () => ({
  prisma: {
    $transaction: mocks.transaction,
    payment: { findUnique: mocks.paymentFindUnique },
  },
}));

vi.mock("../src/config/redis", () => ({
  redis: {},
}));

import { env } from "../src/config/env";
import { app } from "../src/app";
import { verifyWebhookSignature } from "../src/modules/payments/payment.controller";

let server: ReturnType<typeof app.listen>;
let webhookUrl = "";

const orderId = "00000000-0000-4000-8000-000000000501";
const payload = {
  id: "event_123",
  type: "payment.succeeded",
  data: { order_id: orderId, amount: 1000 },
};

const rawPayload = (value: unknown = payload) => JSON.stringify(value);

const signatureFor = (
  body: string,
  timestamp = Math.floor(Date.now() / 1000).toString(),
) => {
  const signature = createHmac("sha256", env.WEBHOOK_SECRET)
    .update(`${timestamp}.`)
    .update(Buffer.from(body, "utf8"))
    .digest("hex");
  return `t=${timestamp},v1=${signature}`;
};

const deliver = (body: string, signature?: string) => {
  return new Promise<{
    status: number;
    body: Record<string, unknown>;
  }>((resolve, reject) => {
    const raw = Buffer.from(body, "utf8");
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Content-Length": String(raw.length),
    };
    if (signature) headers["X-Signature"] = signature;
    const req = http.request(
      webhookUrl,
      { method: "POST", headers },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 500,
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
              string,
              unknown
            >,
          });
        });
      },
    );
    req.on("error", reject);
    req.end(raw);
  });
};

describe("POST /api/payments/webhook", () => {
  beforeAll(async () => {
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address() as AddressInfo;
    webhookUrl = `http://127.0.0.1:${address.port}/api/payments/webhook`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.state.orderExists = true;
    mocks.state.orderTotal = "1000.00";
    mocks.state.payments = [];
    mocks.transaction.mockImplementation(
      async (callback: (transaction: unknown) => unknown) =>
        callback({
          $queryRaw: mocks.queryRaw,
          order: { findUnique: mocks.orderFindUnique },
          payment: {
            findUnique: mocks.paymentFindUnique,
            findFirst: mocks.paymentFindFirst,
            create: mocks.paymentCreate,
          },
        }),
    );
    mocks.queryRaw.mockImplementation(async () =>
      mocks.state.orderExists ? [{ id: orderId }] : [],
    );
    mocks.orderFindUnique.mockImplementation(async () =>
      mocks.state.orderExists
        ? { id: orderId, total: new Prisma.Decimal(mocks.state.orderTotal) }
        : null,
    );
    mocks.paymentFindUnique.mockImplementation(
      async ({ where }: { where: { providerEventId: string } }) => {
        const payment = mocks.state.payments.find(
          (item) => item.providerEventId === where.providerEventId,
        );
        return payment
          ? {
              orderId: payment.orderId,
              amount: new Prisma.Decimal(payment.amount),
              status: payment.status,
            }
          : null;
      },
    );
    mocks.paymentFindFirst.mockImplementation(
      async ({ where }: { where: { orderId: string; status: string } }) =>
        mocks.state.payments.find(
          (payment) =>
            payment.orderId === where.orderId &&
            payment.status === where.status,
        ) ?? null,
    );
    mocks.paymentCreate.mockImplementation(
      async ({ data }: { data: { orderId: string; providerEventId: string; amount: Prisma.Decimal; status: string } }) => {
        mocks.state.payments.push({
          providerEventId: data.providerEventId,
          orderId: data.orderId,
          amount: data.amount.toString(),
          status: data.status,
        });
        return data;
      },
    );
  });

  it("accepts a valid signature and records a succeeded payment", async () => {
    const body = rawPayload();
    const signature = signatureFor(body);
    expect(verifyWebhookSignature(signature, Buffer.from(body))).toBe(true);
    const response = await deliver(body, signature);

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body).toMatchObject({
      success: true,
      duplicate: false,
      payment: { eventId: "event_123", orderId, status: "SUCCEEDED" },
    });
    expect(mocks.state.payments).toHaveLength(1);
    expect(mocks.state.payments[0].amount).toBe("1000");
  });

  it("verifies the exact raw body rather than re-serialized JSON", async () => {
    const body = `{ "data" : { "amount" : 1000, "order_id" : "${orderId}" }, "type" : "payment.succeeded", "id" : "event_123" }\n`;
    const response = await deliver(body, signatureFor(body));

    expect(response.status).toBe(200);
    expect(mocks.paymentCreate).toHaveBeenCalledOnce();
  });

  it("rejects an invalid signature", async () => {
    const body = rawPayload();
    const valid = signatureFor(body);
    const tampered = `${valid.slice(0, -1)}${valid.endsWith("0") ? "1" : "0"}`;

    const response = await deliver(body, tampered);

    expect(response.status).toBe(401);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects a missing signature", async () => {
    const response = await deliver(rawPayload());
    expect(response.status).toBe(401);
  });

  it("rejects a timestamp outside the five-minute tolerance", async () => {
    const body = rawPayload();
    const oldTimestamp = (Math.floor(Date.now() / 1000) - 301).toString();

    const response = await deliver(body, signatureFor(body, oldTimestamp));

    expect(response.status).toBe(401);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects malformed signature headers", async () => {
    const timestamp = Math.floor(Date.now() / 1000);
    const response = await deliver(rawPayload(), `t=${timestamp},v1=not-hex`);
    expect(response.status).toBe(401);
  });

  it("rejects an amount that does not match the order total", async () => {
    const incorrectPayload = {
      ...payload,
      data: { ...payload.data, amount: 1000.01 },
    };
    const body = rawPayload(incorrectPayload);

    const response = await deliver(body, signatureFor(body));

    expect(response.status).toBe(422);
    expect(mocks.paymentCreate).not.toHaveBeenCalled();
  });

  it("returns not found for an unknown order", async () => {
    mocks.state.orderExists = false;
    const body = rawPayload();

    const response = await deliver(body, signatureFor(body));

    expect(response.status).toBe(404);
    expect(mocks.paymentCreate).not.toHaveBeenCalled();
  });

  it("returns an idempotent response for a duplicate event", async () => {
    const body = rawPayload();
    const signature = signatureFor(body);
    const first = await deliver(body, signature);
    const second = await deliver(body, signature);

    expect(first.status).toBe(200);
    expect(first.body.duplicate).toBe(false);
    expect(second.status).toBe(200);
    expect(second.body.duplicate).toBe(true);
    expect(mocks.paymentCreate).toHaveBeenCalledOnce();
  });

  it("rejects reuse of an event ID with different payment details", async () => {
    const originalBody = rawPayload();
    await deliver(originalBody, signatureFor(originalBody));
    const changedBody = rawPayload({
      ...payload,
      data: { ...payload.data, amount: 999 },
    });

    const response = await deliver(changedBody, signatureFor(changedBody));

    expect(response.status).toBe(409);
    expect(mocks.paymentCreate).toHaveBeenCalledOnce();
  });

  it("does not process a different success event for an already-paid order", async () => {
    mocks.state.payments.push({
      providerEventId: "event_already_paid",
      orderId,
      amount: "1000.00",
      status: PaymentStatus.SUCCEEDED,
    });
    const body = rawPayload({ ...payload, id: "event_second" });

    const response = await deliver(body, signatureFor(body));

    expect(response.status).toBe(409);
    expect(mocks.paymentCreate).not.toHaveBeenCalled();
  });

  it("rejects malformed JSON after verifying the raw-body signature", async () => {
    const body = `{"id":`;
    const response = await deliver(body, signatureFor(body));
    expect(response.status).toBe(400);
  });
});
