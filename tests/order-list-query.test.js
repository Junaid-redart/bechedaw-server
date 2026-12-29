import assert from "node:assert/strict";
import test from "node:test";
import {
  buildOrderListFilter,
  getOrderListPagination,
  orderListQuerySchema,
} from "../dist/modules/orders/order-list-query.js";

test("order list query defaults and validates bounded pagination and independent statuses", () => {
  assert.deepEqual(orderListQuerySchema.parse({}), { page: 1, limit: 12 });
  assert.deepEqual(orderListQuerySchema.parse({ page: "2", limit: "25", status: "shipped", paymentStatus: "paid" }), {
    page: 2,
    limit: 25,
    status: "shipped",
    paymentStatus: "paid",
  });
  assert.equal(orderListQuerySchema.safeParse({ page: "0" }).success, false);
  assert.equal(orderListQuerySchema.safeParse({ limit: "51" }).success, false);
  assert.equal(orderListQuerySchema.safeParse({ status: "unknown" }).success, false);
  assert.equal(orderListQuerySchema.safeParse({ extra: "ignored" }).success, false);
});

test("buyer and seller order filters stay scoped to their owner and requested statuses", () => {
  const query = orderListQuerySchema.parse({ status: "shipped", paymentStatus: "paid" });
  assert.deepEqual(buildOrderListFilter("buyer-1", "buyer", query), {
    buyerId: "buyer-1",
    status: "shipped",
    paymentStatus: "paid",
  });
  assert.deepEqual(buildOrderListFilter("seller-1", "seller", query), {
    sellerId: "seller-1",
    status: "shipped",
    paymentStatus: "paid",
  });
});

test("order pagination clamps stale pages and reports navigation flags", () => {
  assert.deepEqual(getOrderListPagination(31, 99, 12), {
    page: 3,
    limit: 12,
    total: 31,
    totalPages: 3,
    hasPreviousPage: true,
    hasNextPage: false,
  });
  assert.deepEqual(getOrderListPagination(0, 1, 12), {
    page: 1,
    limit: 12,
    total: 0,
    totalPages: 1,
    hasPreviousPage: false,
    hasNextPage: false,
  });
});
