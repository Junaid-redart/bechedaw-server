import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import { test } from "node:test";

const { parseAdminPaymentQuery } = await import("../dist/modules/payments/admin-payment-query.js");

test("admin payment query defaults to a bounded newest-first page", () => {
  const parsed = parseAdminPaymentQuery({});
  assert.equal(parsed.success, true);
  assert.equal(parsed.data.page, 1);
  assert.equal(parsed.data.limit, 20);
  assert.deepEqual(parsed.data.filter, {});
});

test("admin payment query combines status, escaped transaction search, and order ID", () => {
  const orderId = new ObjectId().toHexString();
  const parsed = parseAdminPaymentQuery({ status: "paid", search: "cs_test.+", page: "3", limit: "25" });
  assert.equal(parsed.success, true);
  assert.equal(parsed.data.page, 3);
  assert.equal(parsed.data.limit, 25);
  assert.equal(parsed.data.filter.status, "paid");
  assert.equal(parsed.data.filter.$or[0].transactionId.$regex, "cs_test\\.\\+");

  const byOrder = parseAdminPaymentQuery({ search: orderId });
  assert.equal(byOrder.success, true);
  assert.equal(String(byOrder.data.filter.$or[1].orderId), orderId);
});

test("admin payment query rejects invalid status, repeated/unknown fields, and oversized pages", () => {
  assert.equal(parseAdminPaymentQuery({ status: "unknown" }).success, false);
  assert.equal(parseAdminPaymentQuery({ page: ["1", "2"] }).success, false);
  assert.equal(parseAdminPaymentQuery({ search: "x", extra: "no" }).success, false);
  assert.equal(parseAdminPaymentQuery({ limit: "101" }).success, false);
  assert.equal(parseAdminPaymentQuery({ page: "0" }).success, false);
});
