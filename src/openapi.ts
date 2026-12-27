import swaggerJSDoc from "swagger-jsdoc";

const jsonResponse = (description: string, schema: string) => ({
  description,
  content: {
    "application/json": {
      schema: { $ref: `#/components/schemas/${schema}` },
    },
  },
});

const errorResponse = (description: string) =>
  jsonResponse(description, "ErrorResponse");

const jsonRequest = (schema: string, description: string) => ({
  required: true,
  description,
  content: {
    "application/json": {
      schema: { $ref: `#/components/schemas/${schema}` },
    },
  },
});

const supportOperation = (summary: string, operationId: string) => ({
  tags: ["Support"],
  summary,
  description:
    "Requires an authenticated user and only returns facts for orders visible to that user. Limited to 15 requests per minute per client IP. This route shares its handler and validation with the other support endpoint.",
  operationId,
  security: [{ bearerAuth: [] }],
  requestBody: jsonRequest(
    "SupportRequest",
    "Question text and an optional order ID. If omitted, a UUID may be extracted from the message.",
  ),
  responses: {
    "200": jsonResponse("Grounded support answer or safe fallback.", "SupportResponse"),
    "400": errorResponse("Invalid support request."),
    "401": errorResponse("Authentication required."),
    "403": errorResponse("Order is not visible to this user."),
    "404": errorResponse("Order not found."),
    "429": errorResponse("Too many support requests."),
    "500": errorResponse("Unexpected server error."),
  },
});

const definition: swaggerJSDoc.OAS3Definition = {
  openapi: "3.0.3",
  info: {
    title: "Tomato Live API",
    version: "1.0.0",
    description:
      "Order management, rider dispatch, tracking, payment webhook, support, and evaluation APIs.",
  },
  servers: [{ url: "/", description: "Current API origin" }],
  tags: [
    { name: "Health" },
    { name: "Authentication" },
    { name: "Orders" },
    { name: "Riders" },
    { name: "Payments" },
    { name: "Support" },
    { name: "Evaluation" },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
        description: "Use the JWT returned in the login response.",
      },
    },
    parameters: {
      OrderId: {
        name: "id",
        in: "path",
        required: true,
        schema: { type: "string", format: "uuid" },
      },
      RiderId: {
        name: "id",
        in: "path",
        required: true,
        schema: { type: "string", format: "uuid" },
      },
      OfferId: {
        name: "offerId",
        in: "path",
        required: true,
        schema: { type: "string", format: "uuid" },
      },
      IdempotencyKey: {
        name: "Idempotency-Key",
        in: "header",
        required: true,
        description:
          "Required for order creation; 1-255 characters. Reusing the key with the same request returns the original order.",
        schema: { type: "string", minLength: 1, maxLength: 255 },
      },
      WebhookSignature: {
        name: "X-Signature",
        in: "header",
        required: true,
        description:
          "HMAC-SHA256 signature of `<timestamp>.<exact raw request bytes>`, formatted as `t=<unix-seconds>,v1=<64 hex characters>`. Timestamps must be within five minutes of server time.",
        schema: {
          type: "string",
          pattern: "^t=[0-9]+,v1=[a-fA-F0-9]{64}$",
        },
      },
    },
    schemas: {
      ErrorResponse: {
        type: "object",
        required: ["success", "error"],
        properties: {
          success: { type: "boolean", enum: [false] },
          error: {
            type: "object",
            required: ["code", "message"],
            properties: {
              code: { type: "string", example: "REQUEST_ERROR" },
              message: { type: "string", example: "Invalid request" },
            },
          },
        },
      },
      HealthResponse: {
        type: "object",
        required: ["success", "server", "database", "redis"],
        properties: {
          success: { type: "boolean" },
          server: { type: "string", enum: ["healthy"] },
          database: { type: "string", enum: ["healthy", "unhealthy"] },
          redis: { type: "string", enum: ["healthy", "unhealthy"] },
        },
      },
      UserRole: {
        type: "string",
        enum: ["CUSTOMER", "RESTAURANT", "RIDER", "ADMIN"],
      },
      OrderStatus: {
        type: "string",
        enum: [
          "PLACED",
          "ACCEPTED",
          "READY",
          "PICKED_UP",
          "DELIVERED",
          "CANCELLED",
        ],
      },
      User: {
        type: "object",
        required: ["id", "name", "email", "role", "createdAt", "updatedAt"],
        properties: {
          id: { type: "string", format: "uuid" },
          name: { type: "string" },
          email: { type: "string", format: "email" },
          role: { $ref: "#/components/schemas/UserRole" },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      RegisterRequest: {
        type: "object",
        additionalProperties: false,
        required: ["name", "email", "password"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 100 },
          email: { type: "string", format: "email" },
          password: {
            type: "string",
            minLength: 8,
            description: "UTF-8 encoded length must not exceed 72 bytes.",
          },
        },
      },
      LoginRequest: {
        type: "object",
        additionalProperties: false,
        required: ["email", "password"],
        properties: {
          email: { type: "string", format: "email" },
          password: {
            type: "string",
            minLength: 1,
            description: "UTF-8 encoded length must not exceed 72 bytes.",
          },
        },
      },
      UserResponse: {
        type: "object",
        required: ["success", "user"],
        properties: {
          success: { type: "boolean", enum: [true] },
          user: { $ref: "#/components/schemas/User" },
        },
      },
      LoginResponse: {
        type: "object",
        required: ["success", "token", "user"],
        properties: {
          success: { type: "boolean", enum: [true] },
          token: { type: "string", description: "JWT access token." },
          user: { $ref: "#/components/schemas/User" },
        },
      },
      CreateOrderRequest: {
        type: "object",
        additionalProperties: false,
        description:
          "The server-calculated total must not exceed 99,999,999.99.",
        required: ["restaurantId", "deliveryLat", "deliveryLng", "items"],
        properties: {
          restaurantId: { type: "string", format: "uuid" },
          deliveryLat: { type: "number", minimum: -90, maximum: 90 },
          deliveryLng: { type: "number", minimum: -180, maximum: 180 },
          items: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["name", "quantity", "unitPrice"],
              properties: {
                name: { type: "string", minLength: 1, maxLength: 200 },
                quantity: {
                  type: "integer",
                  minimum: 1,
                  maximum: 2_147_483_647,
                },
                unitPrice: {
                  type: "number",
                  minimum: 0,
                  exclusiveMinimum: true,
                  maximum: 99_999_999.99,
                  multipleOf: 0.01,
                },
              },
            },
          },
        },
      },
      CreatedOrder: {
        type: "object",
        required: ["id", "status", "total"],
        properties: {
          id: { type: "string", format: "uuid" },
          status: { $ref: "#/components/schemas/OrderStatus" },
          total: { type: "string", example: "25.00" },
        },
      },
      CreateOrderResponse: {
        type: "object",
        required: ["success", "order"],
        properties: {
          success: { type: "boolean", enum: [true] },
          order: { $ref: "#/components/schemas/CreatedOrder" },
        },
      },
      UpdateOrderStatusRequest: {
        type: "object",
        additionalProperties: false,
        required: ["status"],
        properties: {
          status: {
            type: "string",
            enum: ["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"],
          },
        },
      },
      OrderItem: {
        type: "object",
        required: ["id", "name", "quantity", "unitPrice"],
        properties: {
          id: { type: "string", format: "uuid" },
          name: { type: "string" },
          quantity: { type: "integer" },
          unitPrice: { type: "string", example: "12.50" },
        },
      },
      OrderRestaurant: {
        type: "object",
        required: ["id", "name", "address"],
        properties: {
          id: { type: "string", format: "uuid" },
          name: { type: "string" },
          address: { type: "string" },
        },
      },
      Order: {
        type: "object",
        required: [
          "id",
          "status",
          "total",
          "deliveryLatitude",
          "deliveryLongitude",
          "placedAt",
          "acceptedAt",
          "readyAt",
          "pickedUpAt",
          "deliveredAt",
          "cancelledAt",
          "createdAt",
          "updatedAt",
          "restaurant",
          "items",
        ],
        properties: {
          id: { type: "string", format: "uuid" },
          status: { $ref: "#/components/schemas/OrderStatus" },
          total: { type: "string", example: "25.00" },
          deliveryLatitude: { type: "number" },
          deliveryLongitude: { type: "number" },
          placedAt: { type: "string", format: "date-time" },
          acceptedAt: { type: "string", format: "date-time", nullable: true },
          readyAt: { type: "string", format: "date-time", nullable: true },
          pickedUpAt: { type: "string", format: "date-time", nullable: true },
          deliveredAt: { type: "string", format: "date-time", nullable: true },
          cancelledAt: { type: "string", format: "date-time", nullable: true },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
          restaurant: { $ref: "#/components/schemas/OrderRestaurant" },
          items: {
            type: "array",
            items: { $ref: "#/components/schemas/OrderItem" },
          },
        },
      },
      OrderResponse: {
        type: "object",
        required: ["success", "order"],
        properties: {
          success: { type: "boolean", enum: [true] },
          order: { $ref: "#/components/schemas/Order" },
        },
      },
      OrderStatusResponse: {
        type: "object",
        required: ["success", "order"],
        properties: {
          success: { type: "boolean", enum: [true] },
          order: {
            type: "object",
            required: ["id", "status", "updatedAt"],
            properties: {
              id: { type: "string", format: "uuid" },
              status: { $ref: "#/components/schemas/OrderStatus" },
              updatedAt: { type: "string", format: "date-time" },
            },
          },
        },
      },
      RiderLocationRequest: {
        type: "object",
        additionalProperties: false,
        required: ["latitude", "longitude"],
        properties: {
          latitude: { type: "number", minimum: -90, maximum: 90 },
          longitude: { type: "number", minimum: -180, maximum: 180 },
        },
      },
      RiderLocationResponse: {
        type: "object",
        required: ["success", "location"],
        properties: {
          success: { type: "boolean", enum: [true] },
          location: {
            type: "object",
            required: ["riderId", "latitude", "longitude", "lastSeenAt"],
            properties: {
              riderId: { type: "string", format: "uuid" },
              latitude: { type: "number" },
              longitude: { type: "number" },
              lastSeenAt: { type: "string", format: "date-time" },
            },
          },
        },
      },
      RiderOffersResponse: {
        type: "object",
        required: ["offers"],
        properties: {
          offers: {
            type: "array",
            items: {
              type: "object",
              required: ["offer_id", "order_id"],
              properties: {
                offer_id: { type: "string", format: "uuid" },
                order_id: { type: "string", format: "uuid" },
              },
            },
          },
        },
      },
      AcceptedOfferResponse: {
        type: "object",
        required: ["success", "offer"],
        properties: {
          success: { type: "boolean", enum: [true] },
          offer: {
            type: "object",
            required: ["offerId", "orderId", "riderId"],
            properties: {
              offerId: { type: "string", format: "uuid" },
              orderId: { type: "string", format: "uuid" },
              riderId: { type: "string", format: "uuid" },
            },
          },
        },
      },
      RejectedOfferResponse: {
        type: "object",
        required: ["success", "offer"],
        properties: {
          success: { type: "boolean", enum: [true] },
          offer: {
            type: "object",
            required: ["offerId", "status"],
            properties: {
              offerId: { type: "string", format: "uuid" },
              status: { type: "string", enum: ["REJECTED"] },
            },
          },
        },
      },
      TrackingSnapshot: {
        type: "object",
        required: ["orderId", "status", "order", "riderLocation", "etaMinutes", "timestamp"],
        properties: {
          orderId: { type: "string", format: "uuid" },
          status: { $ref: "#/components/schemas/OrderStatus" },
          order: { $ref: "#/components/schemas/Order" },
          riderLocation: {
            nullable: true,
            type: "object",
            required: ["latitude", "longitude", "timestamp"],
            properties: {
              latitude: { type: "number" },
              longitude: { type: "number" },
              timestamp: { type: "string", format: "date-time" },
            },
          },
          etaMinutes: { type: "integer", nullable: true },
          timestamp: { type: "string", format: "date-time" },
        },
      },
      PaymentWebhookRequest: {
        type: "object",
        additionalProperties: false,
        required: ["id", "type", "data"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 255 },
          type: { type: "string", enum: ["payment.succeeded"] },
          data: {
            type: "object",
            additionalProperties: false,
            required: ["order_id", "amount"],
            properties: {
              order_id: { type: "string", format: "uuid" },
              amount: {
                type: "number",
                minimum: 0,
                exclusiveMinimum: true,
                maximum: 99_999_999.99,
                multipleOf: 0.01,
              },
            },
          },
        },
      },
      PaymentWebhookResponse: {
        type: "object",
        required: ["success", "duplicate", "payment"],
        properties: {
          success: { type: "boolean", enum: [true] },
          duplicate: { type: "boolean" },
          payment: {
            type: "object",
            required: ["eventId", "orderId", "status"],
            properties: {
              eventId: { type: "string" },
              orderId: { type: "string", format: "uuid" },
              status: { type: "string", enum: ["SUCCEEDED"] },
            },
          },
        },
      },
      SupportRequest: {
        type: "object",
        additionalProperties: false,
        required: ["message"],
        properties: {
          message: { type: "string", minLength: 1, maxLength: 2000 },
          order_id: { type: "string", format: "uuid" },
        },
      },
      SupportResponse: {
        type: "object",
        required: [
          "success",
          "answer",
          "order_id",
          "order_status",
          "eta_minutes",
          "delay_classification",
          "source",
        ],
        properties: {
          success: { type: "boolean", enum: [true] },
          answer: { type: "string" },
          order_id: { type: "string", format: "uuid", nullable: true },
          order_status: {
            type: "string",
            enum: [
              "PLACED",
              "ACCEPTED",
              "READY",
              "PICKED_UP",
              "DELIVERED",
              "CANCELLED",
            ],
            nullable: true,
          },
          eta_minutes: { type: "integer", nullable: true },
          delay_classification: {
            type: "string",
            enum: ["ON_TIME", "SLIGHT_DELAY", "SIGNIFICANT_DELAY", "UNKNOWN"],
          },
          source: { type: "string", enum: ["AI", "FALLBACK"] },
        },
      },
      EvalActorsRequest: {
        type: "object",
        additionalProperties: false,
        required: ["riders", "restaurants", "customers", "near", "rider_capacity"],
        description:
          "Counts are non-negative integers; the combined count cannot exceed 30.",
        properties: {
          riders: { type: "integer", minimum: 0, maximum: 20 },
          restaurants: { type: "integer", minimum: 0, maximum: 10 },
          customers: { type: "integer", minimum: 0, maximum: 20 },
          near: {
            type: "object",
            additionalProperties: false,
            required: ["lat", "lng"],
            properties: {
              lat: { type: "number", minimum: -90, maximum: 90 },
              lng: { type: "number", minimum: -180, maximum: 180 },
            },
          },
          rider_capacity: { type: "integer", minimum: 1, maximum: 10 },
        },
      },
      EvalCustomer: {
        type: "object",
        required: ["id", "email", "password"],
        properties: {
          id: { type: "string", format: "uuid" },
          email: { type: "string", format: "email" },
          password: {
            type: "string",
            description: "One-time-generated credential returned only at creation.",
          },
        },
      },
      EvalRestaurant: {
        allOf: [
          { $ref: "#/components/schemas/EvalCustomer" },
          {
            type: "object",
            required: ["restaurant_id"],
            properties: {
              restaurant_id: { type: "string", format: "uuid" },
            },
          },
        ],
      },
      EvalRider: {
        allOf: [
          { $ref: "#/components/schemas/EvalCustomer" },
          {
            type: "object",
            required: ["rider_id", "capacity", "location"],
            properties: {
              rider_id: { type: "string", format: "uuid" },
              capacity: { type: "integer" },
              location: {
                type: "object",
                required: ["lat", "lng"],
                properties: {
                  lat: { type: "number" },
                  lng: { type: "number" },
                },
              },
            },
          },
        ],
      },
      EvalActorsResponse: {
        type: "object",
        required: ["success", "counts", "actors"],
        properties: {
          success: { type: "boolean", enum: [true] },
          counts: {
            type: "object",
            required: ["customers", "restaurants", "riders"],
            properties: {
              customers: { type: "integer" },
              restaurants: { type: "integer" },
              riders: { type: "integer" },
            },
          },
          actors: {
            type: "object",
            required: ["customers", "restaurants", "riders"],
            properties: {
              customers: {
                type: "array",
                items: { $ref: "#/components/schemas/EvalCustomer" },
              },
              restaurants: {
                type: "array",
                items: { $ref: "#/components/schemas/EvalRestaurant" },
              },
              riders: {
                type: "array",
                items: { $ref: "#/components/schemas/EvalRider" },
              },
            },
          },
        },
      },
    },
  },
  paths: {
    "/api/health": {
      get: {
        tags: ["Health"],
        summary: "Check API, PostgreSQL, and Redis health",
        operationId: "getHealth",
        responses: {
          "200": jsonResponse("All dependencies are healthy.", "HealthResponse"),
          "503": jsonResponse(
            "One or more dependencies are unhealthy.",
            "HealthResponse",
          ),
        },
      },
    },
    "/api/auth/register": {
      post: {
        tags: ["Authentication"],
        summary: "Register a customer account",
        operationId: "registerCustomer",
        requestBody: jsonRequest(
          "RegisterRequest",
          "Public registration always creates a CUSTOMER account.",
        ),
        responses: {
          "201": jsonResponse("Customer registered.", "UserResponse"),
          "400": errorResponse("Invalid registration request."),
          "409": errorResponse("Email is already registered."),
          "500": errorResponse("Unexpected server error."),
        },
      },
    },
    "/api/auth/login": {
      post: {
        tags: ["Authentication"],
        summary: "Log in and receive a JWT",
        operationId: "login",
        requestBody: jsonRequest("LoginRequest", "Email and password."),
        responses: {
          "200": jsonResponse("Login successful.", "LoginResponse"),
          "400": errorResponse("Invalid login request."),
          "401": errorResponse("Invalid email or password."),
          "500": errorResponse("Unexpected server error."),
        },
      },
    },
    "/api/auth/me": {
      get: {
        tags: ["Authentication"],
        summary: "Get the authenticated user's profile",
        operationId: "getCurrentUser",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": jsonResponse("Authenticated user profile.", "UserResponse"),
          "401": errorResponse("Missing, invalid, or expired JWT."),
          "500": errorResponse("Unexpected server error."),
        },
      },
    },
    "/api/orders": {
      post: {
        tags: ["Orders"],
        summary: "Create an order",
        description:
          "Requires a CUSTOMER JWT. The server calculates the total from item quantities and unit prices.",
        operationId: "createOrder",
        security: [{ bearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
        requestBody: jsonRequest(
          "CreateOrderRequest",
          "Order details and delivery coordinates.",
        ),
        responses: {
          "201": jsonResponse("Order created or idempotently replayed.", "CreateOrderResponse"),
          "400": errorResponse("Invalid request body or missing/invalid Idempotency-Key."),
          "401": errorResponse("Authentication required."),
          "403": errorResponse("Only customers may create orders."),
          "404": errorResponse("Restaurant not found or inactive."),
          "409": errorResponse("Idempotency-Key reused with a different request."),
          "500": errorResponse("Unexpected server error."),
        },
      },
    },
    "/api/orders/{id}": {
      get: {
        tags: ["Orders"],
        summary: "Get an order visible to the caller",
        description:
          "Visible to the customer who owns it, its restaurant owner, its assigned rider, or an ADMIN.",
        operationId: "getOrder",
        security: [{ bearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/OrderId" }],
        responses: {
          "200": jsonResponse("Order details.", "OrderResponse"),
          "400": errorResponse("Invalid order ID."),
          "401": errorResponse("Authentication required."),
          "403": errorResponse("Order is not visible to this user."),
          "404": errorResponse("Order not found."),
          "500": errorResponse("Unexpected server error."),
        },
      },
    },
    "/api/orders/{id}/status": {
      post: {
        tags: ["Orders"],
        summary: "Advance or cancel an order",
        description:
          "Restaurant owners may set ACCEPTED or READY; the assigned rider may set PICKED_UP or DELIVERED. The owning customer or restaurant may cancel before pickup; an ADMIN may cancel any nonterminal order.",
        operationId: "updateOrderStatus",
        security: [{ bearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/OrderId" }],
        requestBody: jsonRequest(
          "UpdateOrderStatusRequest",
          "Requested next status.",
        ),
        responses: {
          "200": jsonResponse("Order status updated.", "OrderStatusResponse"),
          "400": errorResponse("Invalid order ID or status request."),
          "401": errorResponse("Authentication required."),
          "403": errorResponse("Caller is not permitted to update this order."),
          "404": errorResponse("Order not found."),
          "409": errorResponse("Illegal transition or order changed concurrently."),
          "500": errorResponse("Unexpected server error."),
        },
      },
    },
    "/api/orders/{id}/track": {
      get: {
        tags: ["Orders"],
        summary: "Stream order tracking events",
        description:
          "Server-Sent Events with JSON event data. The stream sends snapshot, status, location, heartbeat, and tracking-error events, and closes after DELIVERED or CANCELLED.",
        operationId: "trackOrder",
        security: [{ bearerAuth: [] }],
        parameters: [
          { $ref: "#/components/parameters/OrderId" },
          {
            name: "Accept",
            in: "header",
            required: false,
            schema: { type: "string", example: "text/event-stream" },
          },
        ],
        responses: {
          "200": {
            description: "Server-Sent Events stream.",
            content: {
              "text/event-stream": {
                schema: { type: "string" },
                example:
                  "event: heartbeat\ndata: {\"orderId\":\"00000000-0000-4000-8000-000000000001\",\"timestamp\":\"2026-01-01T00:00:15.000Z\"}\n\n",
              },
            },
          },
          "400": errorResponse("Invalid order ID."),
          "401": errorResponse("Authentication required."),
          "403": errorResponse("Order is not visible to this user."),
          "404": errorResponse("Order not found."),
          "500": errorResponse("Unexpected server error before the stream starts."),
        },
      },
    },
    "/api/riders/{id}/location": {
      post: {
        tags: ["Riders"],
        summary: "Update the authenticated rider's location",
        description: "The rider ID must belong to the authenticated RIDER user.",
        operationId: "updateRiderLocation",
        security: [{ bearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/RiderId" }],
        requestBody: jsonRequest(
          "RiderLocationRequest",
          "GPS coordinates supplied by the rider.",
        ),
        responses: {
          "200": jsonResponse("Location recorded.", "RiderLocationResponse"),
          "400": errorResponse("Invalid rider ID or coordinates."),
          "401": errorResponse("Authentication required."),
          "403": errorResponse("Only the rider who owns this profile may update it."),
          "404": errorResponse("Rider not found."),
          "500": errorResponse("Unexpected server error."),
        },
      },
    },
    "/api/riders/{id}/offers": {
      get: {
        tags: ["Riders"],
        summary: "List the authenticated rider's current offers",
        description:
          "Returns only PENDING offers whose expiry is in the future. The rider ID must belong to the authenticated RIDER user.",
        operationId: "getRiderOffers",
        security: [{ bearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/RiderId" }],
        responses: {
          "200": jsonResponse("Pending, unexpired offers.", "RiderOffersResponse"),
          "400": errorResponse("Invalid rider ID."),
          "401": errorResponse("Authentication required."),
          "403": errorResponse("Only the rider who owns this profile may view it."),
          "404": errorResponse("Rider not found."),
          "500": errorResponse("Unexpected server error."),
        },
      },
    },
    "/api/riders/{id}/offers/{offerId}/accept": {
      post: {
        tags: ["Riders"],
        summary: "Accept a dispatch offer",
        description:
          "Requires the JWT owner of the rider profile. Acceptance is subject to offer expiry and rider capacity.",
        operationId: "acceptRiderOffer",
        security: [{ bearerAuth: [] }],
        parameters: [
          { $ref: "#/components/parameters/RiderId" },
          { $ref: "#/components/parameters/OfferId" },
        ],
        responses: {
          "200": jsonResponse("Offer accepted.", "AcceptedOfferResponse"),
          "400": errorResponse("Invalid rider ID or offer ID."),
          "401": errorResponse("Authentication required."),
          "403": errorResponse("Offer does not belong to the authenticated rider."),
          "404": errorResponse("Rider, offer, or order not found."),
          "409": errorResponse("Offer is no longer pending, order is assigned, or rider is at capacity."),
          "410": errorResponse("Offer has expired."),
          "500": errorResponse("Unexpected server error."),
        },
      },
    },
    "/api/riders/{id}/offers/{offerId}/reject": {
      post: {
        tags: ["Riders"],
        summary: "Reject a dispatch offer",
        operationId: "rejectRiderOffer",
        security: [{ bearerAuth: [] }],
        parameters: [
          { $ref: "#/components/parameters/RiderId" },
          { $ref: "#/components/parameters/OfferId" },
        ],
        responses: {
          "200": jsonResponse("Offer rejected.", "RejectedOfferResponse"),
          "400": errorResponse("Invalid rider ID or offer ID."),
          "401": errorResponse("Authentication required."),
          "403": errorResponse("Offer does not belong to the authenticated rider."),
          "404": errorResponse("Rider, offer, or order not found."),
          "409": errorResponse("Offer is no longer pending."),
          "410": errorResponse("Offer has expired."),
          "500": errorResponse("Unexpected server error."),
        },
      },
    },
    "/api/payments/webhook": {
      post: {
        tags: ["Payments"],
        summary: "Receive a successful-payment webhook",
        description:
          "Verifies X-Signature against the exact raw JSON body using the configured webhook secret. This route does not use JWT bearer authentication.",
        operationId: "paymentWebhook",
        parameters: [{ $ref: "#/components/parameters/WebhookSignature" }],
        requestBody: jsonRequest(
          "PaymentWebhookRequest",
          "A payment.succeeded event. The signed bytes must match this JSON payload exactly.",
        ),
        responses: {
          "200": jsonResponse("Payment recorded or duplicate event acknowledged.", "PaymentWebhookResponse"),
          "400": errorResponse("Malformed JSON or invalid payload."),
          "401": errorResponse("Missing, invalid, or expired signature."),
          "404": errorResponse("Order not found."),
          "409": errorResponse("Event ID conflict or order already paid."),
          "422": errorResponse("Payment amount does not match the order total."),
          "500": errorResponse("Unexpected server error."),
        },
      },
    },
    "/api/support/chat": {
      post: supportOperation("Answer an order-support question", "supportChat"),
    },
    "/api/support/ask": {
      post: supportOperation(
        "Ask an order-support question (compatibility alias)",
        "supportAsk",
      ),
    },
    "/api/eval/actors": {
      post: {
        tags: ["Evaluation"],
        summary: "Create evaluation actors",
        description:
          "Available only when ENABLE_EVAL_ENDPOINTS=true; otherwise this route is not registered and returns 404. Creates users and profiles in the configured database and initializes rider locations. Rate-limited to five requests per minute. Returned passwords are one-time credentials; the response is marked no-store.",
        operationId: "createEvaluationActors",
        requestBody: jsonRequest(
          "EvalActorsRequest",
          "Counts, a nearby coordinate, and rider capacity.",
        ),
        responses: {
          "201": {
            ...jsonResponse("Actors created.", "EvalActorsResponse"),
            headers: {
              "Cache-Control": {
                description: "Set to no-store.",
                schema: { type: "string", enum: ["no-store"] },
              },
            },
          },
          "400": errorResponse("Invalid actor counts, coordinates, or capacity."),
          "404": errorResponse("Evaluation endpoint is disabled."),
          "429": errorResponse("Too many evaluation requests."),
          "503": errorResponse(
            "Actors were created but some rider locations could not be registered.",
          ),
          "500": errorResponse("Unexpected server error."),
        },
      },
    },
  },
};

export const openApiSpecification = swaggerJSDoc({
  definition,
  apis: [],
}) as swaggerJSDoc.OAS3Definition;
