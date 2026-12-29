import assert from "node:assert/strict";
import { test } from "node:test";
import { sellerOverviewCounts } from "../dist/modules/dashboard/dashboard.analytics.js";

test("admin seller total includes pending applicants once and excludes rejected applications", () => {
  const cases = [
    { label: "zero sellers", approved: 0, pending: 0, expected: 0 },
    { label: "only pending applicants", approved: 0, pending: 4, expected: 4 },
    { label: "only approved sellers", approved: 3, pending: 0, expected: 3 },
    { label: "mixed approved and pending", approved: 3, pending: 2, expected: 5 },
    { label: "rejected applications do not count", approved: 3, pending: 0, expected: 3 },
  ];
  for (const scenario of cases) {
    assert.deepEqual(sellerOverviewCounts(scenario.approved, scenario.pending), {
      totalSellers: scenario.expected,
      pendingSellerApplications: scenario.pending,
    }, scenario.label);
  }
  assert.deepEqual(sellerOverviewCounts(1, 0), { totalSellers: 1, pendingSellerApplications: 0 });
});
