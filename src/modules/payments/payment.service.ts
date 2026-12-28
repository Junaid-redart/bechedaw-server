import Stripe from "stripe";
import { ObjectId, type ClientSession, type Db, type MongoClient } from "mongodb";
import { env } from "../../config/env.js";
import { getDatabase, getMongoClient } from "../../config/database.js";
import type { OrderRecord } from "../orders/order.types.js";
import type { PaymentEventRecord, PaymentRecord, PaymentRecordStatus } from "./payment.types.js";
import { insertNotification } from "../notifications/notifications.service.js";

const currency = "bdt" as const;

export class PaymentServiceError extends Error {
  constructor(
    readonly code:
      | "PAYMENT_CONFIGURATION_ERROR"
      | "ORDER_NOT_FOUND"
      | "ORDER_NOT_PAYABLE"
      | "PAYMENT_NOT_FOUND"
      | "PAYMENT_NOT_REFUNDABLE"
      | "PAYMENT_IN_PROGRESS"
      | "PAYMENT_PROVIDER_ERROR",
    message: string,
    readonly statusCode: 400 | 404 | 409 | 502 | 503,
  ) {
    super(message);
    this.name = "PaymentServiceError";
  }
}

let stripeClient: Stripe | undefined;
let paymentIndexesPromise: Promise<void> | undefined;

export function getStripeClient(): Stripe {
  if (!env.stripeSecretKey) {
    throw new PaymentServiceError(
      "PAYMENT_CONFIGURATION_ERROR",
      "Stripe test credentials are not configured.",
      503,
    );
  }
  if (!env.stripeSecretKey.startsWith("sk_test_")) {
    throw new PaymentServiceError(
      "PAYMENT_CONFIGURATION_ERROR",
      "Only Stripe test-mode secret keys are accepted.",
      503,
    );
  }
  stripeClient ??= new Stripe(env.stripeSecretKey);
  return stripeClient;
}

export function toStripeMinorUnits(amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new PaymentServiceError("ORDER_NOT_PAYABLE", "The order amount is invalid.", 409);
  }
  const minorUnits = Math.round(amount * 100);
  if (!Number.isSafeInteger(minorUnits) || minorUnits < 1) {
    throw new PaymentServiceError("ORDER_NOT_PAYABLE", "The order amount cannot be charged.", 409);
  }
  return minorUnits;
}

export function ensurePaymentIndexes(database = getDatabase()): Promise<void> {
  if (!paymentIndexesPromise) {
    const payments = database.collection("payments");
    const events = database.collection("paymentEvents");
    paymentIndexesPromise = Promise.all([
      payments.createIndex({ transactionId: 1 }, { unique: true, name: "payment_transaction_unique" }),
      payments.createIndex({ stripeCheckoutSessionId: 1 }, {
        unique: true,
        sparse: true,
        name: "payment_checkout_session_unique",
      }),
      payments.createIndex({ stripePaymentIntentId: 1 }, {
        unique: true,
        sparse: true,
        name: "payment_intent_unique",
      }),
      payments.createIndex({ orderId: 1 }, {
        unique: true,
        partialFilterExpression: { status: "pending" },
        name: "payment_order_pending_unique",
      }),
      payments.createIndex({ orderId: 1 }, {
        unique: true,
        partialFilterExpression: { status: "paid" },
        name: "payment_order_paid_unique",
      }),
      payments.createIndex({ buyerId: 1, createdAt: -1 }, { name: "payment_buyer_created" }),
      payments.createIndex({ sellerId: 1, createdAt: -1 }, { name: "payment_seller_created" }),
      events.createIndex({ eventId: 1 }, { unique: true, name: "payment_event_id_unique" }),
    ])
      .then(() => undefined)
      .catch((error: unknown) => {
        paymentIndexesPromise = undefined;
        throw error;
      });
  }
  return paymentIndexesPromise;
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === 11000;
}

function stripeProviderError(error: unknown): PaymentServiceError {
  if (error instanceof PaymentServiceError) {
    return error;
  }
  const errorName = error instanceof Error ? error.name : "UnknownError";
  console.error(`Stripe request failed (${errorName}).`);
  return new PaymentServiceError(
    "PAYMENT_PROVIDER_ERROR",
    "Stripe could not complete the payment request. Please try again.",
    502,
  );
}

function createCheckoutParameters(order: OrderRecord, payment: PaymentRecord, clientOrigin: string) {
  const orderId = order._id.toHexString();
  const paymentId = payment._id.toHexString();
  const orderUrl = `${clientOrigin}/dashboard/user/orders/${orderId}`;
  return {
    mode: "payment" as const,
    allowed_payment_method_types: ["card"],
    line_items: [{
      quantity: 1,
      price_data: {
        currency,
        unit_amount: payment.stripeAmount,
        product_data: { name: order.listing.title.slice(0, 250) },
      },
    }],
    success_url: `${orderUrl}?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${orderUrl}?checkout=cancelled&session_id={CHECKOUT_SESSION_ID}`,
    metadata: { paymentId, orderId, buyerId: payment.buyerId },
    payment_intent_data: { metadata: { paymentId, orderId, buyerId: payment.buyerId } },
  };
}

async function createOrReuseStripeSession(
  order: OrderRecord,
  payment: PaymentRecord,
  database: Db,
  stripe: Stripe,
): Promise<{ payment: PaymentRecord; checkoutUrl: string }> {
  const parameters = createCheckoutParameters(order, payment, env.clientOrigins[0]);
  let checkoutSession: Stripe.Checkout.Session;
  try {
    checkoutSession = await stripe.checkout.sessions.create(parameters, {
      idempotencyKey: `checkout_${payment._id.toHexString()}`,
    });
  } catch (error) {
    if (error instanceof Stripe.errors.StripeInvalidRequestError) {
      await setPaymentOutcome(database, getMongoClient(), payment._id, "failed", {
        eventType: "checkout.session.create_failed",
      });
    }
    throw stripeProviderError(error);
  }
  if (!checkoutSession.url || checkoutSession.currency !== currency) {
    throw new PaymentServiceError(
      "PAYMENT_PROVIDER_ERROR",
      "Stripe returned an incomplete checkout session.",
      502,
    );
  }

  const updated = await database.collection<PaymentRecord>("payments").findOneAndUpdate(
    { _id: payment._id, status: "pending" },
    {
      $set: {
        transactionId: checkoutSession.id,
        stripeCheckoutSessionId: checkoutSession.id,
        checkoutUrl: checkoutSession.url,
        updatedAt: new Date(),
        "gatewayResponse.checkoutSessionStatus": checkoutSession.status ?? "open",
      },
    },
    { returnDocument: "after" },
  );
  if (!updated) {
    throw new PaymentServiceError("PAYMENT_IN_PROGRESS", "This payment attempt has changed. Refresh and try again.", 409);
  }
  return { payment: updated, checkoutUrl: checkoutSession.url };
}

async function setPaymentOutcome(
  database: Db,
  mongoClient: MongoClient,
  paymentId: ObjectId,
  outcome: Extract<PaymentRecordStatus, "paid" | "failed" | "cancelled" | "refunded">,
  gatewayResponse: PaymentRecord["gatewayResponse"],
  paymentIntentId?: string,
): Promise<void> {
  const session = mongoClient.startSession();
  try {
    await session.withTransaction(async () => {
      await applyPaymentOutcome(database, session, paymentId, outcome, gatewayResponse, paymentIntentId);
    });
  } finally {
    await session.endSession();
  }
}

async function applyPaymentOutcome(
  database: Db,
  session: ClientSession,
  paymentId: ObjectId,
  outcome: Extract<PaymentRecordStatus, "paid" | "failed" | "cancelled" | "refunded">,
  gatewayResponse: PaymentRecord["gatewayResponse"],
  paymentIntentId?: string,
): Promise<void> {
  const payments = database.collection<PaymentRecord>("payments");
  const orders = database.collection<OrderRecord>("orders");
  const payment = await payments.findOne({ _id: paymentId }, { session });
  if (!payment) {
    throw new Error("A verified Stripe event references an unknown payment.");
  }
  if (payment.status === outcome || (outcome === "failed" && payment.status === "cancelled")) {
    return;
  }

  const now = new Date();
  const setPayment: Record<string, unknown> = {
    status: outcome,
    updatedAt: now,
    ...(gatewayResponse ? { gatewayResponse: { ...payment.gatewayResponse, ...gatewayResponse } } : {}),
    ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}),
    ...(outcome === "paid" ? { paidAt: now } : {}),
    ...(outcome === "refunded" ? { refundedAt: now } : {}),
  };
  const paymentUpdate = await payments.updateOne(
    { _id: paymentId, status: payment.status },
    { $set: setPayment },
    { session },
  );
  if (paymentUpdate.matchedCount !== 1) {
    throw new Error("Payment state changed while applying a verified Stripe event.");
  }

  if (outcome === "paid" || outcome === "failed" || outcome === "cancelled" || outcome === "refunded") {
    const order = await orders.findOne({ _id: payment.orderId }, { session });
    if (!order) {
      throw new Error("A payment record references an unknown order.");
    }
    if (outcome === "paid") {
      if (
        order.status !== "pending" ||
        order.paymentStatus !== "pending" ||
        String(order.activePaymentId) !== paymentId.toHexString()
      ) {
        throw new Error("A paid Stripe session does not match an order awaiting payment.");
      }
      const orderUpdate = await orders.updateOne(
        {
          _id: payment.orderId,
          status: "pending",
          paymentStatus: "pending",
          activePaymentId: paymentId,
        },
        {
          $set: { status: "confirmed", paymentStatus: "paid", updatedAt: now },
          $unset: { activePaymentId: "" },
          $push: { statusHistory: { status: "confirmed", at: now, actorId: "stripe" } },
        },
        { session },
      );
      if (orderUpdate.matchedCount !== 1) {
        throw new Error("Order state changed while applying a verified payment.");
      }
      await insertNotification(
        database,
        payment.buyerId,
        payment.orderId,
        "payment_succeeded",
        "user",
        order.listing.title,
        now,
        session,
      );
      return;
    }
    if (outcome === "refunded") {
      if (order.paymentStatus !== "paid") {
        throw new Error("A refund cannot be applied to an order without a successful payment.");
      }
      const orderUpdate = await orders.updateOne(
        { _id: payment.orderId, paymentStatus: "paid" },
        {
          $set: { status: "refunded", paymentStatus: "refunded", updatedAt: now },
          $push: { statusHistory: { status: "refunded", at: now, actorId: "stripe" } },
        },
        { session },
      );
      if (orderUpdate.matchedCount !== 1) {
        throw new Error("Order state changed while applying a verified refund.");
      }
      return;
    }
    if (
      order.paymentStatus !== "pending" ||
      String(order.activePaymentId) !== paymentId.toHexString()
    ) {
      return;
    }
    const orderUpdate = await orders.updateOne(
      { _id: payment.orderId, paymentStatus: "pending", activePaymentId: paymentId },
      { $set: { paymentStatus: outcome, updatedAt: now }, $unset: { activePaymentId: "" } },
      { session },
    );
    if (orderUpdate.matchedCount !== 1) {
      throw new Error("Order state changed while applying a payment result.");
    }
  }
}

export async function createCheckoutSession(
  orderId: ObjectId,
  buyerId: string,
): Promise<{ paymentId: string; checkoutUrl: string }> {
  const database = getDatabase();
  const mongoClient = getMongoClient();
  await ensurePaymentIndexes(database);
  const order = await database.collection<OrderRecord>("orders").findOne({ _id: orderId, buyerId });
  if (!order) {
    throw new PaymentServiceError("ORDER_NOT_FOUND", "The order was not found.", 404);
  }
  if (
    order.status !== "pending" ||
    !["unpaid", "failed", "cancelled", "pending"].includes(order.paymentStatus)
  ) {
    throw new PaymentServiceError("ORDER_NOT_PAYABLE", "This order is not available for payment.", 409);
  }
  const stripe = getStripeClient();

  const payments = database.collection<PaymentRecord>("payments");
  let payment = await payments.findOne({ orderId, status: "pending" });
  if (payment?.stripeCheckoutSessionId) {
    let existingSession: Stripe.Checkout.Session;
    try {
      existingSession = await stripe.checkout.sessions.retrieve(payment.stripeCheckoutSessionId);
    } catch (error) {
      throw stripeProviderError(error);
    }
    if (existingSession.status === "open" && existingSession.url) {
      return { paymentId: payment._id.toHexString(), checkoutUrl: existingSession.url };
    }
    if (existingSession.status === "complete") {
      throw new PaymentServiceError(
        "PAYMENT_IN_PROGRESS",
        "Stripe is confirming this payment. Refresh the order shortly.",
        409,
      );
    }
    await setPaymentOutcome(database, mongoClient, payment._id, "cancelled", {
      checkoutSessionStatus: "expired",
    });
  }

  payment = payment?.status === "pending" && !payment.stripeCheckoutSessionId
    ? payment
    : null;
  if (!payment) {
    const paymentId = new ObjectId();
    const now = new Date();
    const amount = order.amount;
    const newPayment: PaymentRecord = {
      _id: paymentId,
      orderId,
      buyerId,
      sellerId: order.sellerId,
      transactionId: `attempt_${paymentId.toHexString()}`,
      amount,
      stripeAmount: toStripeMinorUnits(amount),
      currency,
      method: "stripe",
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };
    const session = mongoClient.startSession();
    try {
      await session.withTransaction(async () => {
        const currentOrder = await database.collection<OrderRecord>("orders").findOne(
          { _id: orderId, buyerId },
          { session },
        );
        if (
          !currentOrder ||
          currentOrder.status !== "pending" ||
          !["unpaid", "failed", "cancelled"].includes(currentOrder.paymentStatus)
        ) {
          throw new PaymentServiceError("ORDER_NOT_PAYABLE", "This order is not available for payment.", 409);
        }
        await payments.insertOne(newPayment, { session });
        const updatedOrder = await database.collection<OrderRecord>("orders").updateOne(
          {
            _id: orderId,
            buyerId,
            status: "pending",
            paymentStatus: { $in: ["unpaid", "failed", "cancelled"] },
          },
          {
            $set: { paymentStatus: "pending", activePaymentId: paymentId, updatedAt: now },
          },
          { session },
        );
        if (updatedOrder.matchedCount !== 1) {
          throw new PaymentServiceError("ORDER_NOT_PAYABLE", "This order is not available for payment.", 409);
        }
      });
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        throw new PaymentServiceError(
          "PAYMENT_IN_PROGRESS",
          "A payment attempt is already being prepared. Please try again shortly.",
          409,
        );
      }
      throw error;
    } finally {
      await session.endSession();
    }
    payment = newPayment;
  }

  const result = await createOrReuseStripeSession(order, payment, database, stripe);
  return { paymentId: result.payment._id.toHexString(), checkoutUrl: result.checkoutUrl };
}

export async function cancelCheckoutSession(
  checkoutSessionId: string,
  buyerId: string,
): Promise<PaymentRecordStatus> {
  const database = getDatabase();
  const payment = await database.collection<PaymentRecord>("payments").findOne({
    stripeCheckoutSessionId: checkoutSessionId,
    buyerId,
  });
  if (!payment) {
    throw new PaymentServiceError("PAYMENT_NOT_FOUND", "The payment was not found.", 404);
  }
  if (payment.status !== "pending") {
    return payment.status;
  }

  let checkoutSession: Stripe.Checkout.Session;
  try {
    checkoutSession = await getStripeClient().checkout.sessions.retrieve(checkoutSessionId);
    if (checkoutSession.status === "open") {
      checkoutSession = await getStripeClient().checkout.sessions.expire(checkoutSessionId);
    }
  } catch (error) {
    throw stripeProviderError(error);
  }
  if (checkoutSession.status === "complete") {
    return "pending";
  }
  if (checkoutSession.status !== "expired") {
    return "pending";
  }
  await setPaymentOutcome(database, getMongoClient(), payment._id, "cancelled", {
    checkoutSessionStatus: "expired",
  });
  return "cancelled";
}

export async function processStripeWebhookEvent(
  event: Stripe.Event,
  suppliedDatabase?: Db,
  suppliedMongoClient?: MongoClient,
): Promise<{ duplicate: boolean }> {
  if (event.livemode) {
    throw new Error("Live-mode Stripe events are not accepted.");
  }
  const database = suppliedDatabase ?? getDatabase();
  const mongoClient = suppliedMongoClient ?? getMongoClient();
  await ensurePaymentIndexes(database);
  const session = mongoClient.startSession();
  try {
    await session.withTransaction(async () => {
      const eventRecord: PaymentEventRecord = {
        _id: new ObjectId(),
        eventId: event.id,
        eventType: event.type,
        receivedAt: new Date(),
        processedAt: new Date(),
      };
      await database.collection<PaymentEventRecord>("paymentEvents").insertOne(eventRecord, { session });
      await applyStripeEvent(event, database, session);
    });
    return { duplicate: false };
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      const eventExists = await database.collection<PaymentEventRecord>("paymentEvents")
        .findOne({ eventId: event.id });
      if (eventExists) {
        return { duplicate: true };
      }
    }
    throw error;
  } finally {
    await session.endSession();
  }
}

async function applyStripeEvent(event: Stripe.Event, database: Db, session: ClientSession): Promise<void> {
  if (event.type === "payment_intent.payment_failed") {
    const intent = event.data.object as Stripe.PaymentIntent;
    const paymentId = intent.metadata?.paymentId;
    const payment = paymentId && /^[\da-f]{24}$/i.test(paymentId)
      ? await database.collection<PaymentRecord>("payments").findOne(
          { _id: new ObjectId(paymentId) },
          { session },
        )
      : await database.collection<PaymentRecord>("payments").findOne(
          { stripePaymentIntentId: intent.id },
          { session },
        );
    if (!payment) {
      throw new Error("A signed Stripe payment failure references an unknown payment.");
    }
    if (
      intent.amount !== payment.stripeAmount ||
      intent.currency !== payment.currency ||
      (payment.stripePaymentIntentId && payment.stripePaymentIntentId !== intent.id)
    ) {
      throw new Error("A failed Stripe PaymentIntent does not match the stored payment.");
    }
    await database.collection<PaymentRecord>("payments").updateOne(
      { _id: payment._id, status: "pending" },
      {
        $set: {
          stripePaymentIntentId: intent.id,
          gatewayResponse: {
            ...payment.gatewayResponse,
            eventId: event.id,
            eventType: event.type,
            ...(intent.last_payment_error?.code
              ? { paymentIntentFailureCode: intent.last_payment_error.code }
              : {}),
          },
          updatedAt: new Date(),
        },
      },
      { session },
    );
    return;
  }

  if (
    event.type === "checkout.session.completed" ||
    event.type === "checkout.session.async_payment_succeeded" ||
    event.type === "checkout.session.async_payment_failed" ||
    event.type === "checkout.session.expired"
  ) {
    const checkout = event.data.object as Stripe.Checkout.Session;
    const paymentId = checkout.metadata?.paymentId;
    const payment = paymentId && /^[\da-f]{24}$/i.test(paymentId)
      ? await database.collection<PaymentRecord>("payments").findOne(
          { _id: new ObjectId(paymentId) },
          { session },
        )
      : await database.collection<PaymentRecord>("payments").findOne(
          { stripeCheckoutSessionId: checkout.id },
          { session },
        );
    if (!payment) {
      throw new Error("A signed Stripe checkout event references an unknown payment.");
    }
    if (payment.stripeCheckoutSessionId && payment.stripeCheckoutSessionId !== checkout.id) {
      throw new Error("A signed Stripe event does not match the stored checkout session.");
    }
    if (
      (event.type === "checkout.session.expired" && checkout.status !== "expired") ||
      (event.type !== "checkout.session.expired" && checkout.status !== "complete")
    ) {
      throw new Error("A signed Stripe event does not match the checkout session state.");
    }
    if (
      checkout.amount_total !== null &&
      checkout.amount_total !== payment.stripeAmount
    ) {
      throw new Error("Stripe's checkout amount does not match the trusted order amount.");
    }
    if (checkout.currency && checkout.currency !== payment.currency) {
      throw new Error("Stripe's checkout currency does not match the stored payment.");
    }

    const paymentIntentId = typeof checkout.payment_intent === "string"
      ? checkout.payment_intent
      : checkout.payment_intent?.id;
    const gatewayResponse = {
      eventId: event.id,
      eventType: event.type,
      checkoutSessionStatus: checkout.status ?? undefined,
    };
    if (event.type === "checkout.session.completed" && checkout.payment_status !== "paid") {
      await database.collection<PaymentRecord>("payments").updateOne(
        { _id: payment._id, status: "pending" },
        {
          $set: {
            stripeCheckoutSessionId: checkout.id,
            transactionId: checkout.id,
            ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}),
            gatewayResponse: { ...payment.gatewayResponse, ...gatewayResponse },
            updatedAt: new Date(),
          },
        },
        { session },
      );
      return;
    }

    if (
      event.type === "checkout.session.completed" ||
      event.type === "checkout.session.async_payment_succeeded"
    ) {
      if (checkout.payment_status !== "paid") {
        throw new Error("Stripe reported successful payment without a paid checkout session.");
      }
      await database.collection<PaymentRecord>("payments").updateOne(
        { _id: payment._id, status: "pending" },
        {
          $set: {
            stripeCheckoutSessionId: checkout.id,
            transactionId: checkout.id,
            ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}),
            gatewayResponse: { ...payment.gatewayResponse, ...gatewayResponse },
            updatedAt: new Date(),
          },
        },
        { session },
      );
      await applyPaymentOutcome(database, session, payment._id, "paid", gatewayResponse, paymentIntentId);
      return;
    }

    const outcome = event.type === "checkout.session.expired" ? "cancelled" : "failed";
    await database.collection<PaymentRecord>("payments").updateOne(
      { _id: payment._id, status: "pending" },
      {
        $set: {
          stripeCheckoutSessionId: checkout.id,
          transactionId: checkout.id,
          gatewayResponse: { ...payment.gatewayResponse, ...gatewayResponse },
          updatedAt: new Date(),
        },
      },
      { session },
    );
    await applyPaymentOutcome(database, session, payment._id, outcome, gatewayResponse, paymentIntentId);
    return;
  }

  if (event.type === "refund.updated") {
    const refund = event.data.object as Stripe.Refund;
    const paymentIntentId = typeof refund.payment_intent === "string"
      ? refund.payment_intent
      : refund.payment_intent?.id;
    if (!paymentIntentId) {
      return;
    }
    const payment = await database.collection<PaymentRecord>("payments").findOne(
      { stripePaymentIntentId: paymentIntentId },
      { session },
    );
    if (!payment) {
      throw new Error("A signed Stripe refund event references an unknown payment.");
    }
    const response = {
      eventId: event.id,
      eventType: event.type,
      refundId: refund.id,
      refundStatus: refund.status ?? undefined,
    };
    if (refund.status === "succeeded" && refund.amount === payment.stripeAmount) {
      await database.collection<PaymentRecord>("payments").updateOne(
        { _id: payment._id, status: "paid" },
        { $set: { gatewayResponse: { ...payment.gatewayResponse, ...response } } },
        { session },
      );
      await applyPaymentOutcome(database, session, payment._id, "refunded", response);
    } else {
      await database.collection<PaymentRecord>("payments").updateOne(
        { _id: payment._id },
        {
          $set: {
            gatewayResponse: { ...payment.gatewayResponse, ...response },
            updatedAt: new Date(),
          },
        },
        { session },
      );
    }
  }
}

export async function refundPayment(paymentId: ObjectId): Promise<{ payment: PaymentRecord; refundStatus: string }> {
  const database = getDatabase();
  const payment = await database.collection<PaymentRecord>("payments").findOne({ _id: paymentId });
  if (!payment) {
    throw new PaymentServiceError("PAYMENT_NOT_FOUND", "The payment was not found.", 404);
  }
  if (payment.status !== "paid" || !payment.stripePaymentIntentId) {
    throw new PaymentServiceError("PAYMENT_NOT_REFUNDABLE", "Only a verified paid transaction can be refunded.", 409);
  }
  if (payment.gatewayResponse?.refundId) {
    throw new PaymentServiceError("PAYMENT_NOT_REFUNDABLE", "A refund has already been requested for this transaction.", 409);
  }

  let refund: Stripe.Refund;
  try {
    refund = await getStripeClient().refunds.create(
      {
        payment_intent: payment.stripePaymentIntentId,
        reason: "requested_by_customer",
        metadata: { paymentId: payment._id.toHexString(), orderId: payment.orderId.toHexString() },
      },
      { idempotencyKey: `refund_${payment._id.toHexString()}` },
    );
  } catch (error) {
    throw stripeProviderError(error);
  }
  const gatewayResponse = {
    refundId: refund.id,
    refundStatus: refund.status ?? undefined,
  };
  if (refund.status === "succeeded" && refund.amount === payment.stripeAmount) {
    await setPaymentOutcome(database, getMongoClient(), payment._id, "refunded", gatewayResponse);
  } else {
    await database.collection<PaymentRecord>("payments").updateOne(
      { _id: payment._id, status: "paid" },
      { $set: { gatewayResponse: { ...payment.gatewayResponse, ...gatewayResponse }, updatedAt: new Date() } },
    );
  }
  const updated = await database.collection<PaymentRecord>("payments").findOne({ _id: payment._id });
  if (!updated) {
    throw new Error("The payment disappeared after Stripe processed the refund.");
  }
  return { payment: updated, refundStatus: refund.status ?? "pending" };
}

export function constructStripeWebhookEvent(rawBody: Buffer, signature: string, webhookSecret: string): Stripe.Event {
  return getStripeClient().webhooks.constructEvent(rawBody, signature, webhookSecret);
}
