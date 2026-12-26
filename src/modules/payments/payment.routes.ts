import { Router } from "express";
import { paymentWebhook } from "./payment.controller";

export const paymentRouter = Router();

paymentRouter.post("/webhook", paymentWebhook);
