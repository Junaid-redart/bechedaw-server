import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { app } from "../dist/app.js";
import { canAccessOrder, nextOrderStatus } from "../dist/modules/orders/order-workflow.js";

test("order lifecycle allows only the intended actor and next state", () => {
  assert.equal(nextOrderStatus("pending", "confirm", "seller"), "confirmed");
  assert.equal(nextOrderStatus("confirmed", "ship", "seller"), "shipped");
  assert.equal(nextOrderStatus("shipped", "deliver", "buyer"), "delivered");
  assert.equal(nextOrderStatus("pending", "cancel", "buyer"), "cancelled");
  assert.equal(nextOrderStatus("pending", "ship", "seller"), null);
  assert.equal(nextOrderStatus("confirmed", "cancel", "buyer"), null);
  assert.equal(nextOrderStatus("shipped", "deliver", "seller"), null);
  assert.equal(nextOrderStatus("delivered", "ship", "seller"), null);
  assert.equal(nextOrderStatus("refunded", "deliver", "buyer"), null);
});

test("order access is restricted to its buyer and seller", () => {
  const order = { buyerId: "buyer-1", sellerId: "seller-1" };
  assert.equal(canAccessOrder(order, "buyer-1"), true);
  assert.equal(canAccessOrder(order, "seller-1"), true);
  assert.equal(canAccessOrder(order, "other-account"), false);
});

test("orders, wishlist, dashboards, and profile updates require authentication", async (t) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const requests = [
    fetch(`${baseUrl}/api/wishlist`),
    fetch(`${baseUrl}/api/orders/mine`),
    fetch(`${baseUrl}/api/orders/sales`),
    fetch(`${baseUrl}/api/payments/mine`),
    fetch(`${baseUrl}/api/payments/admin`),
    fetch(`${baseUrl}/api/notifications`),
    fetch(`${baseUrl}/api/notifications/read-all`, { method: "PATCH" }),
    fetch(`${baseUrl}/api/notifications/0123456789abcdef01234567/read`, { method: "PATCH" }),
    fetch(`${baseUrl}/api/dashboard/buyer`),
    fetch(`${baseUrl}/api/dashboard/seller`),
    fetch(`${baseUrl}/api/auth/profile`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Changed Name" }),
    }),
    fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        listingId: "0123456789abcdef01234567",
        shippingAddress: "1 Test Road, Dhaka",
      }),
    }),
  ];
  const responses = await Promise.all(requests);
  assert.deepEqual(responses.map((response) => response.status), Array(requests.length).fill(401));
});
