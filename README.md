# Tomato Live backend

Tomato Live is a TypeScript/Express API with PostgreSQL, Prisma, Redis, and a
BullMQ dispatch worker. They run as separate processes during local development;
the production `npm start` entrypoint can run both in one process.

## Local development

Requirements: Node.js, npm, and Docker Compose.

1. Copy `.env.example` to `.env` and replace the local placeholder password and
   JWT/webhook secrets with non-production values.
2. Start PostgreSQL and Redis:

   ```powershell
   docker compose up -d postgres redis
   ```

3. Generate Prisma Client, apply development migrations, and start both
   processes in separate terminals:

   ```powershell
   npm ci
   npm run db:generate
   npm run db:migrate
   npm run dev
   ```

   ```powershell
   npm run worker
   ```

The development migration command (`npm run db:migrate`) uses
`prisma migrate dev`. Do not use it for production.

## Environment variables

The safe variable template is `.env.example`. Runtime validation requires:

| Variable                | Purpose                                                                                                                                               |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`              | `development`, `test`, or `production`. Set explicitly in deployment.                                                                                 |
| `PORT`                  | HTTP listener port; defaults to `3000`.                                                                                                               |
| `DATABASE_URL`          | PostgreSQL connection URL.                                                                                                                            |
| `REDIS_URL`             | Redis connection URL (`rediss://` is recommended for managed production Redis).                                                                       |
| `JWT_SECRET`            | At least 32 characters; production rejects common placeholders and weak repeated-character values.                                                    |
| `JWT_EXPIRES_IN`        | JWT lifetime accepted by `jsonwebtoken`, for example `1h`.                                                                                            |
| `WEBHOOK_SECRET`        | Webhook HMAC secret. Production requires at least 32 characters, except the exact evaluation secret when evaluation endpoints are explicitly enabled. |
| `ENABLE_EVAL_ENDPOINTS` | `true` or `false`; defaults to `false`. Enable in a dedicated evaluation environment when required.                                                   |

`CORS_ORIGINS` is optional and accepts a comma-separated list of exact origins.
Production allows only configured HTTPS origins; if unset, browser CORS is
disabled. Local development allows all origins when no list is configured.

`SUPPORT_LLM_API_KEY` is optional. If provided, both
`SUPPORT_LLM_BASE_URL` and `SUPPORT_LLM_MODEL` are required. Without a provider
configuration, support uses the documented database-grounded deterministic
fallback.

For secrets, generate unique random values rather than reusing the template:

```powershell
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
```

Never commit `.env` or put production secrets in source control. Keep
`ENABLE_EVAL_ENDPOINTS=false` except in an evaluation deployment that
intentionally provides `POST /api/eval/actors`. The endpoint returns
one-time-generated actor passwords; expose it only over HTTPS and only for the
required evaluation window. Configure the webhook secret to the required
assessment value in that environment; production validation permits that
specific value only when evaluation endpoints are enabled.

## API and worker commands

Development:

```powershell
npm run dev
npm run worker
```

Production after building, for a combined API/worker service:

```powershell
npm start
```

For separate API and worker services, use the matching command in each:

```powershell
npm run start:api
npm run start:worker
```

`npm start` runs the API and dispatch worker together through one lifecycle
owner. `npm run start:api` and `npm run start:worker` run them independently
when separate services are preferred. Shutdown stops HTTP acceptance and
outbox polling, waits for in-flight work, then closes shared dependencies.

## Database migrations

Development:

```powershell
npm run db:migrate
```

Production uses the additive migrations already committed to
`prisma/migrations`:

```powershell
npm run db:migrate:deploy
```

`db:migrate:deploy` runs `prisma migrate deploy` and never creates a migration.
Run migrations once as a deployment/release step, not concurrently from every
API or worker replica.

## Production deployment sequence

Provide managed PostgreSQL and Redis, TLS/private networking where available,
and production secrets through the deployment platform's secret manager. For a
build/release environment with development dependencies installed:

```powershell
npm ci
npm run db:generate
npm run build
npm run db:migrate:deploy
npm prune --omit=dev
```

Then start the combined API and worker in one Render Web Service:

```powershell
npm start
```

Set `NODE_ENV=production`, configure `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`,
`JWT_EXPIRES_IN`, `WEBHOOK_SECRET`, and any required `CORS_ORIGINS` before
starting the service. Run Prisma migrations once before bringing up new API or
worker instances. The API-only and worker-only commands remain available for
deployments that use separate Render services; use the platform to restart
failed services and forward termination signals.

## Important evaluation endpoints

Enable the evaluation actor endpoint with `ENABLE_EVAL_ENDPOINTS=true` in the
evaluation environment. It is not disabled by production mode; explicit
configuration controls availability. See [evaluation actors](./docs/evaluation-actors.md)
for one-time actor credentials and login.

The assessment workflows include:

- OpenAPI and interactive Swagger UI at `GET /docs`; JSON specification at
  `GET /docs/openapi.json`
- `POST /api/orders` with `Idempotency-Key`
- `POST /api/orders/:id/status` and `GET /api/orders/:id`
- `GET /api/orders/:id/track` (SSE)
- `POST /api/riders/:id/location`
- `GET /api/riders/:id/offers`
- `POST /api/riders/:id/offers/:offerId/accept`
- `POST /api/payments/webhook`
- `POST /api/support/chat` (compatibility alias: `POST /api/support/ask`)
- `POST /api/eval/actors` (only when explicitly enabled)

Additional API details are in the `docs` directory.

## AI usage disclosure

AI tools used during development:

- **GitHub Copilot:** Assisted with code implementation, debugging, refactoring, and test development.
- **ChatGPT:** Assisted with architecture discussions, implementation planning, debugging analysis, documentation, and reviewing design decisions.

AI-generated suggestions were reviewed and tested before being incorporated. The application logic, integration, configuration, and final verification were handled as part of the project development process.
