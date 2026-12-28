import assert from "node:assert/strict";
import { test } from "node:test";
import { notificationContent } from "../dist/modules/notifications/notifications.service.js";

test("marketplace notifications use clear event-specific messages without exposing private details", () => {
  const events = [
    ["order_placed", "New order", "A buyer placed an order for Camera."],
    ["order_confirmed", "Order confirmed", "The seller confirmed your order for Camera."],
    ["order_shipped", "Order shipped", "Your order for Camera has been shipped."],
    ["order_delivered", "Order delivered", "The buyer marked Camera as delivered."],
    ["order_cancelled", "Order cancelled", "The order for Camera was cancelled."],
    ["listing_approved", "Listing approved", "Your listing Camera is approved and visible in the marketplace."],
    ["listing_rejected", "Listing needs changes", "Your listing Camera was not approved. Review it and submit your changes."],
    ["seller_application_approved", "Seller application approved", "Your seller application for Camera was approved."],
    ["seller_application_rejected", "Seller application update", "Your seller application for Camera was not approved."],
    ["payment_succeeded", "Payment successful", "Your payment for Camera was confirmed."],
  ];
  for (const [event, title, message] of events) {
    assert.deepEqual(notificationContent(event, "Camera"), { type: event, title, message });
    assert.equal(JSON.stringify(notificationContent(event, "Camera")).includes("shippingAddress"), false);
  }
  assert.equal(notificationContent("order_shipped", "").message, "Your order for Marketplace order has been shipped.");
});
