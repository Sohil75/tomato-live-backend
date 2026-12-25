import bcrypt from "bcryptjs";
import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { userCreate, userFindUnique } = vi.hoisted(() => ({
  userCreate: vi.fn(),
  userFindUnique: vi.fn(),
}));

vi.mock("../src/config/database", () => ({
  prisma: {
    user: {
      create: userCreate,
      findUnique: userFindUnique,
    },
  },
}));

vi.mock("../src/config/redis", () => ({
  redis: { ping: vi.fn() },
}));

import { Prisma } from "@prisma/client";
import { env } from "../src/config/env";
import { authenticate } from "../src/middleware/authenticate";
import { authorize } from "../src/middleware/authorize";
import { app } from "../src/app";

const now = new Date("2026-01-01T00:00:00.000Z");
const password = "a-secure-password";
const user = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "Tomato Customer",
  email: "customer@example.com",
  role: "CUSTOMER",
  createdAt: now,
  updatedAt: now,
};

const tokenFor = (role: string, expiresIn: number | string = "1h") =>
  jwt.sign({ role }, env.JWT_SECRET, {
    algorithm: "HS256",
    subject: user.id,
    expiresIn: expiresIn as jwt.SignOptions["expiresIn"],
  });

describe("authentication", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("registers a customer, normalizes email, and stores only a password hash", async () => {
    userCreate.mockImplementation(async ({ data }) => ({
      ...user,
      name: data.name,
      email: data.email,
      role: data.role,
    }));

    const response = await request(app)
      .post("/api/auth/register")
      .send({ name: " Tomato Customer ", email: "CUSTOMER@Example.com", password });

    expect(response.status).toBe(201);
    expect(response.body.user).toMatchObject({
      name: "Tomato Customer",
      email: "customer@example.com",
      role: "CUSTOMER",
    });
    expect(response.body.user).not.toHaveProperty("passwordHash");

    const createInput = userCreate.mock.calls[0][0];
    expect(createInput.data.role).toBe("CUSTOMER");
    expect(createInput.data.passwordHash).not.toBe(password);
    expect(await bcrypt.compare(password, createInput.data.passwordHash)).toBe(true);
  });

  it("rejects role assignment from public registration", async () => {
    const response = await request(app)
      .post("/api/auth/register")
      .send({ name: "Admin", email: "admin@example.com", password, role: "ADMIN" });

    expect(response.status).toBe(400);
    expect(userCreate).not.toHaveBeenCalled();
  });

  it("returns conflict for a duplicate email", async () => {
    userCreate.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "6.19.3",
      }),
    );

    const response = await request(app)
      .post("/api/auth/register")
      .send({ name: user.name, email: user.email, password });

    expect(response.status).toBe(409);
  });

  it("logs in with valid credentials and returns a signed token without the hash", async () => {
    const passwordHash = await bcrypt.hash(password, 4);
    userFindUnique.mockResolvedValue({ ...user, passwordHash });

    const response = await request(app)
      .post("/api/auth/login")
      .send({ email: "CUSTOMER@Example.com", password });

    expect(response.status).toBe(200);
    expect(response.body.user).not.toHaveProperty("passwordHash");
    expect(response.body.user.role).toBe("CUSTOMER");
    expect(jwt.verify(response.body.token, env.JWT_SECRET)).toMatchObject({
      sub: user.id,
      role: "CUSTOMER",
    });
  });

  it("uses the same generic response for incorrect credentials", async () => {
    userFindUnique.mockResolvedValue(null);

    const response = await request(app)
      .post("/api/auth/login")
      .send({ email: user.email, password: "incorrect-password" });

    expect(response.status).toBe(401);
    expect(response.body.error.message).toBe("Invalid email or password");
  });

  it("requires a bearer token and rejects invalid tokens", async () => {
    const missing = await request(app).get("/api/auth/me");
    const invalid = await request(app)
      .get("/api/auth/me")
      .set("Authorization", "Bearer not-a-valid-token");

    expect(missing.status).toBe(401);
    expect(invalid.status).toBe(401);
    expect(userFindUnique).not.toHaveBeenCalled();
  });

  it("rejects expired JWTs", async () => {
    const response = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${tokenFor("CUSTOMER", -1)}`);

    expect(response.status).toBe(401);
    expect(userFindUnique).not.toHaveBeenCalled();
  });

  it("returns forbidden when the authenticated user's role is insufficient", async () => {
    const roleApp = express();
    roleApp.get("/rider-only", authenticate, authorize("RIDER"), (_req, res) => {
      res.sendStatus(204);
    });

    const response = await request(roleApp)
      .get("/rider-only")
      .set("Authorization", `Bearer ${tokenFor("CUSTOMER")}`);

    expect(response.status).toBe(403);
  });

  it("returns the authenticated user's safe profile", async () => {
    userFindUnique.mockResolvedValue(user);

    const response = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${tokenFor("CUSTOMER")}`);

    expect(response.status).toBe(200);
    expect(response.body.user).toMatchObject({
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
    });
    expect(response.body.user).not.toHaveProperty("passwordHash");
    expect(userFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: user.id },
        select: expect.not.objectContaining({ passwordHash: true }),
      }),
    );
  });
});
