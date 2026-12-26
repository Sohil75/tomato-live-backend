import { randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { prisma } from "../../config/database";
import { HttpError } from "../../middleware/http-error";
import { updateRiderLocation } from "../dispatch/dispatch.service";
import type { EvalActorsRequest } from "./eval.validation";

interface GeneratedUser {
  id: string;
  email: string;
  password: string;
}

interface CreatedEvalActors {
  customers: GeneratedUser[];
  restaurants: Array<GeneratedUser & { restaurant_id: string }>;
  riders: Array<
    GeneratedUser & {
      rider_id: string;
      capacity: number;
      location: { lat: number; lng: number };
    }
  >;
}

const generatedEmail = (role: string): string =>
  `eval-${role}-${randomUUID()}@tomato-live.test`;

const offsetFrom = (
  coordinate: number,
  delta: number,
  min: number,
  max: number,
): number => {
  const positive = coordinate + delta;
  if (positive >= min && positive <= max) return positive;
  return coordinate - delta;
};

const nearbyCoordinate = (
  near: EvalActorsRequest["near"],
  index: number,
): { lat: number; lng: number } => {
  const delta = (index + 1) * 0.0001;
  return {
    lat: offsetFrom(near.lat, near.lat >= 0 ? -delta : delta, -90, 90),
    lng: offsetFrom(near.lng, near.lng >= 0 ? -delta : delta, -180, 180),
  };
};

const prepareUsers = async (role: string, count: number) =>
  Promise.all(
    Array.from({ length: count }, async (_unused, index) => {
      const password = randomBytes(32).toString("base64url");
      return {
        name: `Evaluation ${role} ${index + 1}`,
        email: generatedEmail(role.toLowerCase()),
        password,
        passwordHash: await bcrypt.hash(password, 12),
      };
    }),
  );

export const createEvalActors = async (
  input: EvalActorsRequest,
): Promise<CreatedEvalActors> => {
  const [customersToCreate, restaurantsToCreate, ridersToCreate] =
    await Promise.all([
      prepareUsers("Customer", input.customers),
      prepareUsers("Restaurant", input.restaurants),
      prepareUsers("Rider", input.riders),
    ]);

  const actors = await prisma.$transaction(
    async (transaction) => {
      const customers: GeneratedUser[] = [];
      const restaurants: CreatedEvalActors["restaurants"] = [];
      const riders: CreatedEvalActors["riders"] = [];

      for (const data of customersToCreate) {
        const user = await transaction.user.create({
          data: {
            name: data.name,
            email: data.email,
            passwordHash: data.passwordHash,
            role: "CUSTOMER",
          },
          select: { id: true, email: true },
        });
        customers.push({ ...user, password: data.password });
      }

      for (let index = 0; index < restaurantsToCreate.length; index += 1) {
        const data = restaurantsToCreate[index];
        const user = await transaction.user.create({
          data: {
            name: data.name,
            email: data.email,
            passwordHash: data.passwordHash,
            role: "RESTAURANT",
          },
          select: { id: true, email: true },
        });
        const location = nearbyCoordinate(input.near, index);
        const restaurant = await transaction.restaurant.create({
          data: {
            userId: user.id,
            name: `Evaluation Kitchen ${index + 1}`,
            address: `Near ${input.near.lat}, ${input.near.lng}`,
            latitude: location.lat,
            longitude: location.lng,
          },
          select: { id: true },
        });
        restaurants.push({
          ...user,
          password: data.password,
          restaurant_id: restaurant.id,
        });
      }

      for (let index = 0; index < ridersToCreate.length; index += 1) {
        const data = ridersToCreate[index];
        const user = await transaction.user.create({
          data: {
            name: data.name,
            email: data.email,
            passwordHash: data.passwordHash,
            role: "RIDER",
          },
          select: { id: true, email: true },
        });
        const location = nearbyCoordinate(input.near, index);
        const rider = await transaction.rider.create({
          data: {
            userId: user.id,
            isAvailable: true,
            capacity: input.rider_capacity,
          },
          select: { id: true, capacity: true },
        });
        riders.push({
          ...user,
          password: data.password,
          rider_id: rider.id,
          capacity: rider.capacity,
          location,
        });
      }

      return { customers, restaurants, riders };
    },
    { maxWait: 5_000, timeout: 30_000 },
  );

  const locationResults = await Promise.allSettled(
    actors.riders.map((rider) =>
      updateRiderLocation(
        rider.id,
        rider.rider_id,
        rider.location.lat,
        rider.location.lng,
      ),
    ),
  );
  const failedLocations = locationResults.filter(
    (result) => result.status === "rejected",
  );
  if (failedLocations.length > 0) {
    console.error(
      `Failed to register locations for ${failedLocations.length} evaluation riders`,
    );
    throw new HttpError(
      503,
      "Actors were created, but some rider locations could not be registered",
    );
  }

  return actors;
};
