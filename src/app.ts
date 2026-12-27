import cors from "cors";
import express from "express";
import helmet from "helmet";
import swaggerUi from "swagger-ui-express";
import { errorHandler } from "./middleware/error-handler";
import { authRouter } from "./modules/auth/auth.routes";
import { orderRouter } from "./modules/orders/order.routes";
import { paymentRouter } from "./modules/payments/payment.routes";
import { riderRouter } from "./modules/riders/rider.routes";
import { supportRouter } from "./modules/support/support.routes";
import { env } from "./config/env";
import { createEvalRouter } from "./modules/eval/eval.routes";
import { healthRouter } from "./routes/health.routes";
import { openApiSpecification } from "./openapi";

export const app = express();

app.use(helmet());
app.use(
  cors({
    origin:
      env.CORS_ORIGINS.length > 0
        ? env.CORS_ORIGINS
        : env.NODE_ENV !== "production",
  }),
);
app.use(
  "/api/payments/webhook",
  express.raw({ type: "application/json", limit: "100kb", inflate: false }),
);
app.use(express.json());
app.use("/api", healthRouter);
app.use("/api/auth", authRouter);
app.use("/api/orders", orderRouter);
app.use("/api/payments", paymentRouter);
app.use("/api/riders", riderRouter);
app.use("/api/support", supportRouter);
app.use("/api/eval", createEvalRouter(env.ENABLE_EVAL_ENDPOINTS));
app.get("/docs/openapi.json", (_req, res) => {
  res.type("application/json").send(openApiSpecification);
});
app.use(
  "/docs",
  swaggerUi.serve,
  swaggerUi.setup(openApiSpecification, { customSiteTitle: "Tomato Live API" }),
);

app.use((_req, res) => {
  res.status(404).json({
    success: false,
    error: { code: "NOT_FOUND", message: "Route not found" },
  });
});

app.use(errorHandler);
