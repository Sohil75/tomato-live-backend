# Evaluation actors API

`POST /api/eval/actors` is disabled by default. Set
`ENABLE_EVAL_ENDPOINTS=true` in the environment before starting the API to
enable it. Keep it disabled in production unless the deployment is explicitly
intended for evaluation. The endpoint is limited to five requests per minute.

Example:

```sh
curl -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{
    "riders": 5,
    "restaurants": 2,
    "customers": 5,
    "near": { "lat": 12.9716, "lng": 77.5946 },
    "rider_capacity": 2
  }'
```

Counts must be non-negative integers, coordinates must be valid latitude and
longitude, capacity must be between 1 and 10, and each request can create at
most 30 actors. Individual limits are 20 riders, 10 restaurants, and 20
customers.

Example response:

```json
{
  "success": true,
  "counts": { "customers": 5, "restaurants": 2, "riders": 5 },
  "actors": {
    "customers": [
      {
        "id": "user-uuid",
        "email": "eval-customer-unique@tomato-live.test",
        "password": "<one-time-generated-password>"
      }
    ],
    "restaurants": [
      {
        "id": "user-uuid",
        "email": "eval-restaurant-unique@tomato-live.test",
        "password": "<one-time-generated-password>",
        "restaurant_id": "restaurant-uuid"
      }
    ],
    "riders": [
      {
        "id": "user-uuid",
        "email": "eval-rider-unique@tomato-live.test",
        "password": "<one-time-generated-password>",
        "rider_id": "rider-uuid",
        "capacity": 2,
        "location": { "lat": 12.9715, "lng": 77.5945 }
      }
    ]
  }
}
```

The IDs can be used to inspect relationships and evaluate dispatch. Riders are
marked available and their nearby coordinates are registered through the
normal Redis GEO and last-seen location path. Each call creates new actors and
does not update or delete existing users. Each actor receives an independent,
cryptographically random password. Only its bcrypt hash is stored; the
plaintext password is included once in this creation response and is not
available from a retrieval endpoint. The response sets `Cache-Control:
no-store`; use HTTPS in a live evaluation environment and treat these returned
passwords as credentials.

Log in using each actor's returned email and password with the normal endpoint:

```sh
curl -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"<actor-email>","password":"<actor-password>"}'
```

Use the returned bearer token with that actor's permitted endpoints. For
example, customers can access their own orders, restaurant users can update
their restaurant's order status, and riders can access their own offers and
update their own locations. No shared evaluation password or production secret
is returned.

Actor rows are created in one database transaction. Redis location writes
happen after that commit, since PostgreSQL and Redis cannot share an atomic
transaction. If a location write fails, the API returns `503` and logs only
the number of affected riders; the already-created database actors remain and
can be located by calling the endpoint again to create a fresh set.
