import { OrderStatus } from "@prisma/client";
import type { Redis } from "ioredis";
import type { AuthenticatedUser } from "../../middleware/authenticate";
import { prisma } from "../../config/database";
import { createRedisPubSubConnection, redis } from "../../config/redis";
import { getVisibleOrder } from "./order-access";

export const TRACKING_HEARTBEAT_MS = 15_000;
export const TRACKING_LOCATION_MAX_AGE_MS = 60_000;
export const ETA_ASSUMED_SPEED_KMH = 25;

export type TrackingEventName = "status" | "location" | "tracking-error";

export interface TrackingEvent {
  event: TrackingEventName;
  data: Record<string, unknown>;
}

type TrackingListener = (event: TrackingEvent) => void;

interface ChannelState {
  listeners: Set<TrackingListener>;
  ready: Promise<void>;
}

interface TrackingOrderCoordinates {
  id: string;
  status: OrderStatus;
  assignedRiderId: string | null;
  deliveryLatitude: number | null;
  deliveryLongitude: number | null;
  restaurant: {
    latitude: number | null;
    longitude: number | null;
  };
}

const trackingChannel = (orderId: string) => `order-tracking:${orderId}`;
const channelStates = new Map<string, ChannelState>();
let subscriber: Redis | undefined;
let subscriberMessageHandler: ((channel: string, message: string) => void) | undefined;
let subscriberErrorHandler: ((error: Error) => void) | undefined;
let subscriberShutdown: Promise<void> | undefined;

const isCoordinate = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value);

const getSubscriber = (): Redis => {
  if (subscriber) return subscriber;
  const client = createRedisPubSubConnection();
  subscriberMessageHandler = (channel, message) => {
    const state = channelStates.get(channel);
    if (!state) return;
    try {
      const event = JSON.parse(message) as TrackingEvent;
      for (const listener of state.listeners) listener(event);
    } catch (error) {
      console.error("Invalid order tracking message:", error);
    }
  };
  subscriberErrorHandler = (error) => {
    console.error("Order tracking Redis subscription error:", error.message);
    const event: TrackingEvent = {
      event: "tracking-error",
      data: {
        message: "Live updates are temporarily unavailable",
        timestamp: new Date().toISOString(),
      },
    };
    for (const state of channelStates.values()) {
      for (const listener of state.listeners) listener(event);
    }
  };
  client.on("message", subscriberMessageHandler);
  client.on("error", subscriberErrorHandler);
  subscriber = client;
  return client;
};

const stopSubscriberIfIdle = async (): Promise<void> => {
  if (channelStates.size !== 0 || !subscriber) return;
  const client = subscriber;
  subscriber = undefined;
  if (subscriberMessageHandler) client.off("message", subscriberMessageHandler);
  if (subscriberErrorHandler) client.off("error", subscriberErrorHandler);
  subscriberMessageHandler = undefined;
  subscriberErrorHandler = undefined;
  subscriberShutdown = client.quit()
    .then(() => undefined)
    .catch((error: unknown) => {
      console.error("Could not close order tracking Redis subscription:", error);
      client.disconnect();
    })
    .finally(() => {
      subscriberShutdown = undefined;
    });
  await subscriberShutdown;
};

export const closeOrderTrackingSubscriptions = async (): Promise<void> => {
  const activeStates = [...channelStates.values()];
  channelStates.clear();
  const shutdownEvent: TrackingEvent = {
    event: "tracking-error",
    data: {
      message: "Tracking stream is closing for server maintenance",
      timestamp: new Date().toISOString(),
    },
  };
  for (const state of activeStates) {
    for (const listener of state.listeners) listener(shutdownEvent);
  }

  const client = subscriber;
  if (!client) return;
  subscriber = undefined;
  if (subscriberMessageHandler) client.off("message", subscriberMessageHandler);
  if (subscriberErrorHandler) client.off("error", subscriberErrorHandler);
  subscriberMessageHandler = undefined;
  subscriberErrorHandler = undefined;
  try {
    if (client.status === "ready") {
      await client.quit();
    } else {
      client.disconnect();
    }
  } catch (error) {
    client.disconnect();
    throw error;
  }
};

export const subscribeToOrderTracking = async (
  orderId: string,
  listener: TrackingListener,
): Promise<() => Promise<void>> => {
  const channel = trackingChannel(orderId);
  let state = channelStates.get(channel);
  if (!state) {
    const client = getSubscriber();
    state = {
      listeners: new Set([listener]),
      ready: client.subscribe(channel).then(() => undefined),
    };
    channelStates.set(channel, state);
  } else {
    state.listeners.add(listener);
  }

  try {
    await state.ready;
  } catch (error) {
    state.listeners.delete(listener);
    if (state.listeners.size === 0) channelStates.delete(channel);
    await stopSubscriberIfIdle();
    throw error;
  }

  let active = true;
  return async () => {
    if (!active) return;
    active = false;
    const currentState = channelStates.get(channel);
    if (!currentState) return;
    currentState.listeners.delete(listener);
    if (currentState.listeners.size === 0) {
      channelStates.delete(channel);
      const client = subscriber;
      if (client) {
        try {
          await client.unsubscribe(channel);
        } catch (error) {
          console.error("Could not unsubscribe from order tracking:", error);
        }
      }
    }
    await stopSubscriberIfIdle();
  };
};

export const publishTrackingEvent = async (
  orderId: string,
  event: TrackingEvent,
): Promise<void> => {
  try {
    await redis.publish(trackingChannel(orderId), JSON.stringify(event));
  } catch (error) {
    console.error(`Could not publish ${event.event} event for order ${orderId}:`, error);
  }
};

export const calculateEtaMinutes = (
  latitude: number | null | undefined,
  longitude: number | null | undefined,
  destinationLatitude: number | null | undefined,
  destinationLongitude: number | null | undefined,
): number | null => {
  if (
    !isCoordinate(latitude) ||
    !isCoordinate(longitude) ||
    !isCoordinate(destinationLatitude) ||
    !isCoordinate(destinationLongitude)
  ) {
    return null;
  }

  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const earthRadiusMeters = 6_371_000;
  const latitudeDelta = radians(destinationLatitude - latitude);
  const longitudeDelta = radians(destinationLongitude - longitude);
  const haversine =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(radians(latitude)) *
      Math.cos(radians(destinationLatitude)) *
      Math.sin(longitudeDelta / 2) ** 2;
  const distanceMeters =
    2 * earthRadiusMeters * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
  return Math.ceil(distanceMeters / ((ETA_ASSUMED_SPEED_KMH * 1000) / 60));
};

const readRiderLocation = async (
  riderId: string | null,
): Promise<{ latitude: number; longitude: number; timestamp: string } | null> => {
  if (!riderId) return null;
  const [coordinates, lastSeen] = await Promise.all([
    redis.geopos("riders:geo", riderId),
    redis.zscore("riders:lastSeen", riderId),
  ]);
  const location = coordinates?.[0];
  if (!location || !location[0] || !location[1] || lastSeen === null) return null;
  const lastSeenMilliseconds = Number(lastSeen);
  if (
    !Number.isFinite(lastSeenMilliseconds) ||
    Date.now() - lastSeenMilliseconds > TRACKING_LOCATION_MAX_AGE_MS
  ) {
    return null;
  }
  const longitude = Number(location[0]);
  const latitude = Number(location[1]);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  return {
    latitude,
    longitude,
    timestamp: new Date(lastSeenMilliseconds).toISOString(),
  };
};

export const getOrderTrackingSnapshot = async (
  orderId: string,
  requester: AuthenticatedUser,
) => {
  const visibleOrder = await getVisibleOrder(orderId, requester);
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      assignedRiderId: true,
      deliveryLatitude: true,
      deliveryLongitude: true,
      restaurant: { select: { latitude: true, longitude: true } },
    },
  }) as TrackingOrderCoordinates | null;

  if (!order) return null;

  const riderLocation = await readRiderLocation(order.assignedRiderId);
  const destination =
    order.status === OrderStatus.PICKED_UP
      ? {
          latitude: order.deliveryLatitude,
          longitude: order.deliveryLongitude,
        }
      : {
          latitude: order.restaurant.latitude,
          longitude: order.restaurant.longitude,
        };
  const etaMinutes = riderLocation
    ? calculateEtaMinutes(
        riderLocation.latitude,
        riderLocation.longitude,
        destination.latitude,
        destination.longitude,
      )
    : null;
  const timestamp = new Date().toISOString();

  return {
    orderId,
    status: order.status,
    order: visibleOrder,
    riderLocation,
    etaMinutes,
    timestamp,
  };
};

export const publishOrderStatusUpdate = async (
  orderId: string,
  status: OrderStatus,
  updatedAt: Date,
): Promise<void> =>
  publishTrackingEvent(orderId, {
    event: "status",
    data: {
      orderId,
      status,
      timestamp: updatedAt.toISOString(),
    },
  });

export const publishRiderLocationUpdate = async (
  riderId: string,
  latitude: number,
  longitude: number,
  timestamp: Date,
): Promise<void> => {
  try {
    const assignedOrders = await prisma.order.findMany({
      where: {
        assignedRiderId: riderId,
        status: {
          in: [
            OrderStatus.PLACED,
            OrderStatus.ACCEPTED,
            OrderStatus.READY,
            OrderStatus.PICKED_UP,
          ],
        },
      },
      select: {
        id: true,
        status: true,
        deliveryLatitude: true,
        deliveryLongitude: true,
        restaurant: { select: { latitude: true, longitude: true } },
      },
    });

    await Promise.all(
      assignedOrders.map((order) => {
        const destination =
          order.status === OrderStatus.PICKED_UP
            ? {
                latitude: order.deliveryLatitude,
                longitude: order.deliveryLongitude,
              }
            : {
                latitude: order.restaurant.latitude,
                longitude: order.restaurant.longitude,
              };
        return publishTrackingEvent(order.id, {
          event: "location",
          data: {
            orderId: order.id,
            riderLocation: { latitude, longitude, timestamp: timestamp.toISOString() },
            etaMinutes: calculateEtaMinutes(
              latitude,
              longitude,
              destination.latitude,
              destination.longitude,
            ),
            timestamp: timestamp.toISOString(),
          },
        });
      }),
    );
  } catch (error) {
    console.error(`Could not publish location update for rider ${riderId}:`, error);
  }
};
