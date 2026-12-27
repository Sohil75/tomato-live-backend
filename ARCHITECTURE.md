
# Tomato Live — Architecture

## 1. System overview

Tomato Live is a TypeScript/Express backend for food ordering, rider dispatch, delivery tracking, payment events, and customer support.

### Technology

- **Runtime:** Node.js
- **Language:** TypeScript
- **API:** Express
- **Database:** PostgreSQL with Prisma ORM
- **Queue and geospatial lookup:** Redis and BullMQ
- **API documentation:** OpenAPI 3.0.3 and Swagger UI
- **Live tracking:** Server-Sent Events (SSE)

### High-level architecture

```mermaid
flowchart TD
    Client[Customer / Restaurant / Rider clients] --> API[Express API]
    API --> Auth[JWT authentication and role authorization]
    Auth --> DB[(PostgreSQL)]
    API --> Redis[(Redis)]
    API --> Outbox[Dispatch outbox]
    Outbox --> Worker[BullMQ dispatch worker]
    Worker --> Redis
    Worker --> DB
    Rider[Rider location updates] --> API
    API --> SSE[SSE order tracking]
    SSE --> Client
    Payment[Payment provider webhook] --> API
    Support[Customer support] --> API