import express, { Router, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { getDatabase } from "../../config/database.js";
import { env } from "../../config/env.js";
import { requireAuthentication, requireBuyerAccess, requireRoles } from "../auth/auth.middleware.js";
import { presentPayments } from "./payment-presenters.js";
import { parseAdminPaymentQuery } from "./admin-payment-query.js";
import {
  cancelCheckoutSession,
  constructStripeWebhookEvent,
  createCheckoutSession,
  ensurePaymentIndexes,
  PaymentServiceError,
  processStripeWebhookEvent,
  refundPayment,
} from "./payment.service.js";
import type { PaymentRecord } from "./payment.types.js";

export const paymentsRouter = Router();
export const paymentWebhookRouter = Router();

const objectIdPattern = /^[\da-f]{24}$/i;
const checkoutSchema = z.object({
  orderId: z.string().regex(objectIdPattern, "Choose a valid order."),
}).strict();
const cancelSchema = z.object({
  sessionId: z.string().regex(/^cs_(?:test_)?[A-Za-z0-9]+$/, "Choose a valid Stripe checkout session."),
}).strict();
function isValidId(value: unknown): value is string {
  return typeof value === "string" && objectIdPattern.test(value);
}

function serviceError(response: Response, error: unknown): boolean {
  if (!(error instanceof PaymentServiceError)) {
    return false;
  }
  response.status(error.statusCode).json({ error: error.code, message: error.message });
  return true;
}

async function loadPayments(query: Record<string, unknown>, response: Response, next: (error: unknown) => void) {
  try {
    await ensurePaymentIndexes();
    const records = await getDatabase().collection<PaymentRecord>("payments")
      .find(query)
      .sort({ createdAt: -1 })
      .limit(100)
      .toArray();
    response.json({ items: await presentPayments(records) });
  } catch (error) {
    next(error);
  }
}

paymentWebhookRouter.post("/webhook", express.raw({ type: "application/json", limit: "1mb" }), async (request, response, next) => {
  if (
    !env.stripeWebhookSecret ||
    !env.stripeSecretKey ||
    !env.stripeSecretKey.startsWith("sk_test_")
  ) {
    response.status(503).json({
      error: "PAYMENT_CONFIGURATION_ERROR",
      message: "Stripe test credentials and webhook secret are not configured.",
    });
    return;
  }
  const signature = request.get("stripe-signature");
  if (!signature || !Buffer.isBuffer(request.body)) {
    response.status(400).json({ error: "INVALID_WEBHOOK", message: "A signed raw Stripe event is required." });
    return;
  }

  let event;
  try {
    event = constructStripeWebhookEvent(request.body, signature, env.stripeWebhookSecret);
  } catch {
    response.status(400).json({ error: "INVALID_WEBHOOK_SIGNATURE", message: "Stripe signature verification failed." });
    return;
  }

  try {
    const result = await processStripeWebhookEvent(event);
    response.status(200).json({ received: true, duplicate: result.duplicate });
  } catch (error) {
    next(error);
  }
});

paymentsRouter.post("/checkout-session", requireAuthentication, requireBuyerAccess, async (request, response, next) => {
  const parsed = checkoutSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({
      error: "VALIDATION_ERROR",
      message: "Provide a valid order ID.",
      issues: parsed.error.issues.map(({ path, message }) => ({ path, message })),
    });
    return;
  }
  const user = request.authUser;
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid buyer session is required." });
    return;
  }
  try {
    const session = await createCheckoutSession(new ObjectId(parsed.data.orderId), user.id);
    response.status(201).json(session);
  } catch (error) {
    if (!serviceError(response, error)) {
      next(error);
    }
  }
});

paymentsRouter.post(
  "/checkout-session/cancel",
  requireAuthentication,
  requireBuyerAccess,
  async (request, response, next) => {
    const parsed = cancelSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({
        error: "VALIDATION_ERROR",
        message: "Provide a valid Stripe checkout session ID.",
      });
      return;
    }
    const user = request.authUser;
    if (!user) {
      response.status(401).json({ error: "UNAUTHORIZED", message: "A valid buyer session is required." });
      return;
    }
    try {
      response.json({ status: await cancelCheckoutSession(parsed.data.sessionId, user.id) });
    } catch (error) {
      if (!serviceError(response, error)) {
        next(error);
      }
    }
  },
);

paymentsRouter.get("/mine", requireAuthentication, requireBuyerAccess, async (request, response, next) => {
  const user = request.authUser;
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid buyer session is required." });
    return;
  }
  const orderId = request.query.orderId;
  if (orderId !== undefined && !isValidId(orderId)) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The order ID is invalid." });
    return;
  }
  await loadPayments(
    { buyerId: user.id, ...(typeof orderId === "string" ? { orderId: new ObjectId(orderId) } : {}) },
    response,
    next,
  );
});

paymentsRouter.get("/mine/:paymentId", requireAuthentication, requireBuyerAccess, async (request, response, next) => {
  const user = request.authUser;
  const { paymentId } = request.params;
  if (!isValidId(paymentId)) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The payment ID is invalid." });
    return;
  }
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid buyer session is required." });
    return;
  }
  try {
    await ensurePaymentIndexes();
    const payment = await getDatabase().collection<PaymentRecord>("payments").findOne({
      _id: new ObjectId(paymentId),
      buyerId: user.id,
    });
    if (!payment) {
      response.status(404).json({ error: "PAYMENT_NOT_FOUND", message: "The payment was not found." });
      return;
    }
    response.json({ payment: (await presentPayments([payment]))[0] });
  } catch (error) {
    next(error);
  }
});

paymentsRouter.get("/sales", requireAuthentication, requireRoles("seller"), async (request, response, next) => {
  const user = request.authUser;
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid seller session is required." });
    return;
  }
  await loadPayments({ sellerId: user.id }, response, next);
});

paymentsRouter.get("/admin", requireAuthentication, requireRoles("admin"), async (request, response, next) => {
  const parsed = parseAdminPaymentQuery(request.query);
  if (!parsed.success) {
    response.status(400).json({
      error: "VALIDATION_ERROR",
      message: "The transaction filters or pagination are invalid.",
      issues: parsed.issues,
    });
    return;
  }
  try {
    await ensurePaymentIndexes();
    const collection = getDatabase().collection<PaymentRecord>("payments");
    const total = await collection.countDocuments(parsed.data.filter);
    const totalPages = Math.max(1, Math.ceil(total / parsed.data.limit));
    const page = Math.min(parsed.data.page, totalPages);
    const records = await collection.find(parsed.data.filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * parsed.data.limit)
      .limit(parsed.data.limit)
      .toArray();
    response.json({
      items: await presentPayments(records),
      pagination: {
        page,
        limit: parsed.data.limit,
        total,
        totalPages,
        hasPreviousPage: page > 1,
        hasNextPage: page < totalPages,
      },
    });
  } catch (error) {
    next(error);
  }
});

paymentsRouter.get(
  "/admin/:paymentId",
  requireAuthentication,
  requireRoles("admin"),
  async (request, response, next) => {
    const { paymentId } = request.params;
    if (!isValidId(paymentId)) {
      response.status(400).json({ error: "VALIDATION_ERROR", message: "The payment ID is invalid." });
      return;
    }
    try {
      await ensurePaymentIndexes();
      const payment = await getDatabase().collection<PaymentRecord>("payments").findOne({
        _id: new ObjectId(paymentId),
      });
      if (!payment) {
        response.status(404).json({ error: "PAYMENT_NOT_FOUND", message: "The payment was not found." });
        return;
      }
      response.json({ payment: (await presentPayments([payment]))[0] });
    } catch (error) {
      next(error);
    }
  },
);

paymentsRouter.post(
  "/admin/:paymentId/refund",
  requireAuthentication,
  requireRoles("admin"),
  async (request: Request, response: Response, next) => {
    const { paymentId } = request.params;
    if (!isValidId(paymentId)) {
      response.status(400).json({ error: "VALIDATION_ERROR", message: "The payment ID is invalid." });
      return;
    }
    try {
      const result = await refundPayment(new ObjectId(paymentId));
      response.json({
        payment: (await presentPayments([result.payment]))[0],
        refundStatus: result.refundStatus,
      });
    } catch (error) {
      if (!serviceError(response, error)) {
        next(error);
      }
    }
  },
);
