import assert from "node:assert/strict";
import { test } from "node:test";
import { sellerOverviewCounts } from "../dist/modules/dashboard/dashboard.analytics.js";

test("admin seller total counts qualifying seller accounts without adding application records", () => {
  const cases = [
    { label: "approved seller account", sellerAccounts: 1, pendingApplications: 0, expected: 1 },
    { label: "pending seller account with an application", sellerAccounts: 1, pendingApplications: 1, expected: 1 },
    { label: "pending seller account without an application", sellerAccounts: 1, pendingApplications: 0, expected: 1 },
    { label: "account and application representation is counted once", sellerAccounts: 1, pendingApplications: 1, expected: 1 },
    { label: "non-seller account is excluded", sellerAccounts: 0, pendingApplications: 1, expected: 0 },
  ];
  for (const scenario of cases) {
    assert.deepEqual(sellerOverviewCounts(scenario.sellerAccounts, scenario.pendingApplications), {
      totalSellers: scenario.expected,
      pendingSellerApplications: scenario.pendingApplications,
    }, scenario.label);
  }
});
