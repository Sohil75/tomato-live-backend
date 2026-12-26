# Order tracking (Server-Sent Events)

Connect to `GET /api/orders/:id/track` with a bearer token. The endpoint uses
the same customer, restaurant-owner, assigned-rider, and admin access rules as
`GET /api/orders/:id`.

```sh
curl -N \
  -H "Authorization: Bearer <access-token>" \
  http://localhost:3000/api/orders/<order-id>/track
```

The stream sends:

- `snapshot`: current visible order, assigned rider location (if fresh), and
  `etaMinutes`.
- `status`: `{ "orderId": "...", "status": "READY", "timestamp": "..." }`.
- `location`: `{ "orderId": "...", "riderLocation": { "latitude": 12.9,
  "longitude": 77.5, "timestamp": "..." }, "etaMinutes": 8, "timestamp": "..." }`.
- `heartbeat`: `{ "orderId": "...", "timestamp": "..." }`.
- `tracking-error`: a generic stream error when a post-header read fails.

An example snapshot is:

```json
{
  "orderId": "00000000-0000-4000-8000-000000000001",
  "status": "PICKED_UP",
  "order": {},
  "riderLocation": {
    "latitude": 12.9,
    "longitude": 77.5,
    "timestamp": "2026-12-25T10:00:00.000Z"
  },
  "etaMinutes": 8,
  "timestamp": "2026-12-25T10:00:01.000Z"
}
```

ETA is straight-line Haversine distance divided by an assumed average speed of
25 km/h, rounded up to whole minutes. Before pickup, the destination is the
restaurant; after pickup, it is the customer's delivery coordinates. It is a
rough estimate, not traffic-aware. Missing or stale rider location or missing
destination coordinates produces `null`.

Status events are published after the status transaction commits. Location
events are published only to channels for orders assigned to the rider after
the GPS update is stored in Redis GEO. Redis Pub/Sub is transient; reconnecting
clients receive a fresh snapshot rather than replayed events. Streams close
when an order is delivered or cancelled.
