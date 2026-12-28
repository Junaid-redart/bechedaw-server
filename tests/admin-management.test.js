import assert from "node:assert/strict";
import { once } from "node:events";
import { ObjectId } from "mongodb";
import { test } from "node:test";
import { app } from "../dist/app.js";
import { canChangeAccountStatus, canPromoteToSeller } from "../dist/modules/admin/admin.workflow.js";
import { parseAdminOrderQuery } from "../dist/modules/admin/admin-order-query.js";
import { sellerApplicationDecision } from "../dist/modules/auth/seller-application.workflow.js";
import { categoryHasListings, createCategorySchema, updateCategorySchema } from "../dist/modules/categories/categories.routes.js";
import {
  canModerateListing,
  blockingListingOrderStatuses,
  listingStatusAfterRemoval,
  moderationBlockedOrderStatuses,
} from "../dist/modules/listings/listing-moderation.workflow.js";
import { sellerAccountCanSell } from "../dist/modules/orders/order.service.js";

test("admin account safeguards block self changes, administrator mutations, and ineligible promotions", () => {
  assert.equal(canChangeAccountStatus("admin-1", "admin-1", "admin"), false);
  assert.equal(canChangeAccountStatus("admin-1", "admin-2", "admin"), false);
  assert.equal(canChangeAccountStatus("admin-1", "buyer-1", "user"), true);
  assert.equal(canPromoteToSeller({ role: "user", sellerStatus: "none", isBanned: false }, null), true);
  assert.equal(canPromoteToSeller({ role: "user", sellerStatus: "none", isBanned: false }, "pending"), false);
  assert.equal(canPromoteToSeller({ role: "user", sellerStatus: "rejected", isBanned: false }, "rejected"), false);
  assert.equal(canPromoteToSeller({ role: "user", sellerStatus: "approved", isBanned: false }, "approved"), true);
  assert.equal(canPromoteToSeller({ role: "user", sellerStatus: "none", isBanned: true }, null), false);
});

test("banned or unapproved sellers cannot fulfill new listing orders", () => {
  assert.equal(sellerAccountCanSell({ role: "seller", sellerStatus: "approved", isBanned: false }), true);
  assert.equal(sellerAccountCanSell({ role: "seller", sellerStatus: "approved", isBanned: true }), false);
  assert.equal(sellerAccountCanSell({ role: "seller", sellerStatus: "pending", isBanned: false }), false);
  assert.equal(sellerAccountCanSell(null), false);
});

test("seller application decisions allow pending review and idempotent repeats only", () => {
  assert.equal(sellerApplicationDecision("pending", "approved"), "apply");
  assert.equal(sellerApplicationDecision("approved", "approved"), "repeat");
  assert.equal(sellerApplicationDecision("rejected", "rejected"), "repeat");
  assert.equal(sellerApplicationDecision("approved", "rejected"), "conflict");
});

test("admin order query validates filters and escapes user search text", () => {
  const parsed = parseAdminOrderQuery({
    q: "[used",
    status: "pending",
    paymentStatus: "unpaid",
    dateFrom: "2026-01-02",
    dateTo: "2026-01-09",
    page: "2",
    limit: "8",
  });
  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  assert.equal(parsed.data.page, 2);
  assert.equal(parsed.data.limit, 8);
  assert.equal(parsed.data.filter.status, "pending");
  assert.equal(parsed.data.filter.paymentStatus, "unpaid");
  assert.equal(parsed.data.filter.createdAt.$gte.toISOString(), "2026-01-02T00:00:00.000Z");
  assert.equal(parsed.data.filter.createdAt.$lt.toISOString(), "2026-01-10T00:00:00.000Z");
  assert.equal(parsed.data.filter.$or?.[0]?.["listing.title"]?.test("[used item"), true);
  assert.equal(parsed.data.filter.$or?.[0]?.["listing.title"]?.test("xused item"), false);

  assert.equal(parseAdminOrderQuery({ status: "in-progress" }).success, false);
  assert.equal(parseAdminOrderQuery({ paymentStatus: ["paid", "unpaid"] }).success, false);
  assert.equal(parseAdminOrderQuery({ page: "0" }).success, false);
  assert.equal(parseAdminOrderQuery({ dateFrom: "2026-02-01", dateTo: "2026-01-01" }).success, false);
  assert.equal(parseAdminOrderQuery({ dateFrom: "2026-02-30" }).success, false);
  assert.equal(parseAdminOrderQuery({ unknown: "field" }).success, false);
});

test("listing moderation blocks order-backed changes and preserves sold history on removal", () => {
  assert.equal(canModerateListing("pending", 0), true);
  assert.equal(canModerateListing("pending", 1), false);
  assert.equal(canModerateListing("approved", 0), false);
  assert.ok(blockingListingOrderStatuses.includes("confirmed"));
  assert.ok(moderationBlockedOrderStatuses.includes("delivered"));
  assert.equal(listingStatusAfterRemoval("sold"), "sold");
  assert.equal(listingStatusAfterRemoval("approved"), "rejected");
});

test("category CRUD schemas validate fields and deletion protection checks references", () => {
  assert.equal(createCategorySchema.safeParse({
    name: "Books",
    description: "Pre-owned books.",
    image: "",
  }).success, true);
  assert.equal(createCategorySchema.safeParse({
    name: " ",
    description: "",
    unknown: "field",
  }).success, false);
  assert.equal(updateCategorySchema.safeParse({ isActive: false }).success, true);
  assert.equal(updateCategorySchema.safeParse({}).success, false);
  assert.equal(categoryHasListings(0), false);
  assert.equal(categoryHasListings(1), true);
});

test("administrative user, seller, listing, review, and category write routes require authentication", async (t) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const id = new ObjectId().toHexString();

  const responses = await Promise.all([
    fetch(`${base}/api/admin/users`),
    fetch(`${base}/api/admin/orders`),
    fetch(`${base}/api/admin/orders/${id}`),
    fetch(`${base}/api/admin/sellers/${id}/document`),
    fetch(`${base}/api/admin/users/${id}/ban`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ isBanned: true }),
    }),
    fetch(`${base}/api/admin/users/${id}/role`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "seller" }),
    }),
    fetch(`${base}/api/admin/sellers?status=pending`),
    fetch(`${base}/api/auth/seller-applications/${id}/status`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "approved" }),
    }),
    fetch(`${base}/api/listings/${id}/moderation`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "approved" }),
    }),
    fetch(`${base}/api/categories`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Test", description: "Test category." }),
    }),
  ]);
  assert.deepEqual(responses.map((response) => response.status), Array(responses.length).fill(401));
});
