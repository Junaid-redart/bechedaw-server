import assert from "node:assert/strict";
import { once } from "node:events";
import { ObjectId } from "mongodb";
import { test } from "node:test";

process.env.STRIPE_SECRET_KEY = "sk_test_bechedaw_unit_tests";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_bechedaw_unit_tests";

const [{ default: Stripe }, paymentService, { app }] = await Promise.all([
  import("stripe"),
  import("../dist/modules/payments/payment.service.js"),
  import("../dist/app.js"),
]);
const { env } = await import("../dist/config/env.js");

const testStripe = new Stripe("sk_test_bechedaw_unit_tests");

function matches(document, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    const actual = document[key];
    if (expected && typeof expected === "object" && "$in" in expected) {
      return expected.$in.some((candidate) => String(candidate) === String(actual));
    }
    return String(expected) === String(actual);
  });
}

class MemoryCollection {
  constructor(documents = []) {
    this.documents = documents;
  }

  async createIndex() {
    return "test_index";
  }

  async findOne(filter) {
    return this.documents.find((document) => matches(document, filter)) ?? null;
  }

  async insertOne(document) {
    if (this.documents.some((current) => current.eventId && current.eventId === document.eventId)) {
      throw Object.assign(new Error("Duplicate event ID."), { code: 11000 });
    }
    this.documents.push(document);
    return { insertedId: document._id };
  }

  async updateOne(filter, update) {
    const document = this.documents.find((current) => matches(current, filter));
    if (!document) {
      return { matchedCount: 0, modifiedCount: 0 };
    }
    for (const [path, value] of Object.entries(update.$set ?? {})) {
      const parts = path.split(".");
      let target = document;
      while (parts.length > 1) {
        const part = parts.shift();
        target[part] ??= {};
        target = target[part];
      }
      target[parts[0]] = value;
    }
    for (const [path, value] of Object.entries(update.$push ?? {})) {
      document[path] ??= [];
      if (value && typeof value === "object" && Array.isArray(value.$each)) {
        document[path].push(...value.$each);
        if (typeof value.$slice === "number") {
          document[path] = value.$slice < 0
            ? document[path].slice(value.$slice)
            : document[path].slice(0, value.$slice);
        }
      } else {
        document[path].push(value);
      }
    }
    for (const path of Object.keys(update.$unset ?? {})) {
      delete document[path];
    }
    return { matchedCount: 1, modifiedCount: 1 };
  }
}

class MemoryDatabase {
  constructor(payment, order) {
    this.collections = new Map([
      ["payments", new MemoryCollection([payment])],
      ["orders", new MemoryCollection([order])],
      ["paymentEvents", new MemoryCollection()],
      ["users", new MemoryCollection([{ _id: new ObjectId(payment.buyerId), notifications: [] }])],
    ]);
  }

  collection(name) {
    return this.collections.get(name);
  }
}

const memoryClient = {
  startSession() {
    return {
      async withTransaction(callback) {
        await callback();
      },
      async endSession() {},
    };
  },
};

function makePaymentAndOrder() {
  const paymentId = new ObjectId();
  const orderId = new ObjectId();
  const payment = {
    _id: paymentId,
    orderId,
    buyerId: new ObjectId().toHexString(),
    sellerId: new ObjectId().toHexString(),
    transactionId: `attempt_${paymentId.toHexString()}`,
    amount: 1500,
    stripeAmount: 150000,
    currency: "bdt",
    method: "stripe",
    status: "pending",
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const order = {
    _id: orderId,
    buyerId: payment.buyerId,
    sellerId: payment.sellerId,
    amount: payment.amount,
    listing: { title: "Test camera" },
    status: "pending",
    paymentStatus: "pending",
    activePaymentId: paymentId,
    statusHistory: [{ status: "pending", at: new Date(), actorId: payment.buyerId }],
  };
  return { payment, order };
}

function makeEvent(payment, type = "checkout.session.completed", paymentStatus = "paid") {
  return {
    id: `evt_${new ObjectId().toHexString()}`,
    object: "event",
    api_version: "2025-03-31.basil",
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    pending_webhooks: 1,
    request: null,
    type,
    data: {
      object: {
        id: "cs_test_checkout_123",
        object: "checkout.session",
        amount_total: payment.stripeAmount,
        currency: payment.currency,
        metadata: { paymentId: payment._id.toHexString(), orderId: payment.orderId.toHexString() },
        payment_intent: "pi_test_payment_123",
        payment_status: paymentStatus,
        status: type === "checkout.session.expired" ? "expired" : "complete",
      },
    },
  };
}

test("Stripe amounts use the trusted BDT order value in paise", () => {
  assert.equal(paymentService.toStripeMinorUnits(1500), 150000);
  assert.equal(paymentService.toStripeMinorUnits(12.34), 1234);
  assert.throws(() => paymentService.toStripeMinorUnits(0), /amount is invalid/i);
  assert.throws(() => paymentService.toStripeMinorUnits(Number.POSITIVE_INFINITY), /amount is invalid/i);
});

test("Stripe webhook signature verification accepts signed raw bytes and rejects tampering", () => {
  const payload = JSON.stringify({ id: "evt_signature_test", type: "customer.created", data: { object: {} } });
  const secret = "whsec_signature_test";
  const signature = testStripe.webhooks.generateTestHeaderString({ payload, secret });
  const event = paymentService.constructStripeWebhookEvent(Buffer.from(payload), signature, secret);
  assert.equal(event.id, "evt_signature_test");
  assert.throws(
    () => paymentService.constructStripeWebhookEvent(Buffer.from(`${payload} `), signature, secret),
    /signature/i,
  );
});

test("live-mode Stripe events are rejected even with a valid test webhook signature", async () => {
  const event = {
    id: "evt_live_mode",
    type: "customer.created",
    livemode: true,
    data: { object: {} },
  };
  await assert.rejects(
    paymentService.processStripeWebhookEvent(event),
    /live-mode stripe events are not accepted/i,
  );
});

test("Stripe client refuses a live secret key", () => {
  const originalKey = env.stripeSecretKey;
  env.stripeSecretKey = "sk_live_never_use";
  try {
    assert.throws(() => paymentService.getStripeClient(), /only stripe test-mode secret keys/i);
  } finally {
    env.stripeSecretKey = originalKey;
  }
});

test("successful Stripe events confirm an order once and duplicate event IDs are idempotent", async () => {
  const { payment, order } = makePaymentAndOrder();
  const database = new MemoryDatabase(payment, order);
  const event = makeEvent(payment);

  assert.deepEqual(await paymentService.processStripeWebhookEvent(event, database, memoryClient), { duplicate: false });
  assert.deepEqual(await paymentService.processStripeWebhookEvent(event, database, memoryClient), { duplicate: true });

  assert.equal(payment.status, "paid");
  assert.equal(payment.stripeCheckoutSessionId, "cs_test_checkout_123");
  assert.equal(payment.stripePaymentIntentId, "pi_test_payment_123");
  assert.equal(payment.transactionId, "cs_test_checkout_123");
  assert.equal(order.status, "confirmed");
  assert.equal(order.paymentStatus, "paid");
  assert.deepEqual(order.statusHistory.map(({ status }) => status), ["pending", "confirmed"]);
  assert.equal(database.collection("paymentEvents").documents.length, 1);
  const buyerNotifications = database.collection("users").documents[0].notifications;
  assert.equal(buyerNotifications.length, 1);
  assert.equal(buyerNotifications[0].type, "payment_succeeded");
  assert.equal(buyerNotifications[0].audience, "user");
});

test("failed, expired, and not-yet-paid Stripe events keep payment and order states separate", async () => {
  for (const [type, paymentStatus, expectedStatus] of [
    ["checkout.session.async_payment_failed", "unpaid", "failed"],
    ["checkout.session.expired", "unpaid", "cancelled"],
    ["checkout.session.completed", "unpaid", "pending"],
  ]) {
    const { payment, order } = makePaymentAndOrder();
    const database = new MemoryDatabase(payment, order);
    await paymentService.processStripeWebhookEvent(
      makeEvent(payment, type, paymentStatus),
      database,
      memoryClient,
    );
    assert.equal(payment.status, expectedStatus);
    assert.equal(order.status, "pending");
    assert.equal(order.paymentStatus, expectedStatus);
  }
});

test("a delayed failure from an older attempt cannot overwrite the current payment attempt", async () => {
  const { payment, order } = makePaymentAndOrder();
  const database = new MemoryDatabase(payment, order);
  const newerPaymentId = new ObjectId();
  const newerPayment = {
    ...payment,
    _id: newerPaymentId,
    transactionId: `attempt_${newerPaymentId.toHexString()}`,
  };
  database.collection("payments").documents.push(newerPayment);
  order.activePaymentId = newerPaymentId;

  await paymentService.processStripeWebhookEvent(
    makeEvent(payment, "checkout.session.async_payment_failed", "unpaid"),
    database,
    memoryClient,
  );

  assert.equal(payment.status, "failed");
  assert.equal(order.paymentStatus, "pending");
  assert.equal(String(order.activePaymentId), newerPaymentId.toHexString());
});

test("a declined card attempt is recorded without closing a still-open Checkout session", async () => {
  const { payment, order } = makePaymentAndOrder();
  const database = new MemoryDatabase(payment, order);
  const event = {
    id: `evt_${new ObjectId().toHexString()}`,
    type: "payment_intent.payment_failed",
    livemode: false,
    data: {
      object: {
        id: "pi_test_payment_123",
        amount: payment.stripeAmount,
        currency: payment.currency,
        metadata: { paymentId: payment._id.toHexString() },
        last_payment_error: { code: "card_declined" },
      },
    },
  };
  await paymentService.processStripeWebhookEvent(event, database, memoryClient);
  assert.equal(payment.status, "pending");
  assert.equal(payment.stripePaymentIntentId, "pi_test_payment_123");
  assert.equal(payment.gatewayResponse.paymentIntentFailureCode, "card_declined");
  assert.equal(order.status, "pending");
  assert.equal(order.paymentStatus, "pending");
  assert.equal(String(order.activePaymentId), payment._id.toHexString());
});

test("signed checkout events with a mismatched amount cannot mark an order paid", async () => {
  const { payment, order } = makePaymentAndOrder();
  const database = new MemoryDatabase(payment, order);
  const event = makeEvent(payment);
  event.data.object.amount_total -= 100;
  await assert.rejects(
    paymentService.processStripeWebhookEvent(event, database, memoryClient),
    /does not match the trusted order amount/i,
  );
  assert.equal(payment.status, "pending");
  assert.equal(order.status, "pending");
  assert.equal(order.paymentStatus, "pending");
});

test("payments endpoints reject unauthenticated history and admin requests", async (t) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const [buyerHistory, adminTransactions, adminTransactionDetails, checkout] = await Promise.all([
    fetch(`${baseUrl}/api/payments/mine`),
    fetch(`${baseUrl}/api/payments/admin`),
    fetch(`${baseUrl}/api/payments/admin/${new ObjectId().toHexString()}`),
    fetch(`${baseUrl}/api/payments/checkout-session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: new ObjectId().toHexString() }),
    }),
  ]);
  assert.deepEqual(
    [buyerHistory.status, adminTransactions.status, adminTransactionDetails.status, checkout.status],
    [401, 401, 401, 401],
  );
});

test("Stripe webhook route receives the raw body and rejects an invalid signature", async (t) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const response = await fetch(`http://127.0.0.1:${address.port}/api/payments/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=invalid" },
    body: JSON.stringify({ id: "evt_invalid", type: "customer.created", data: { object: {} } }),
  });
  assert.equal(response.status, 400);
});
