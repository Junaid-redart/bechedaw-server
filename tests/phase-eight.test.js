import assert from "node:assert/strict";
import { once } from "node:events";
import { ObjectId } from "mongodb";
import { test } from "node:test";
import { app } from "../dist/app.js";
import { assistantRequestSchema } from "../dist/modules/assistant/assistant.routes.js";
import {
  answerMarketplaceQuestion,
  assistantListingSearchFilter,
  detectAssistantIntent,
  findActiveCategories,
  findEligibleListings,
  generateGeminiModelOutput,
  parseAssistantModelOutput,
} from "../dist/modules/assistant/assistant.service.js";
import {
  dashboardMonthRange,
  fillDashboardMonths,
  getAdminDashboardAnalyticsFromDatabase,
  getBuyerMonthlyAnalyticsFromDatabase,
  getSellerMonthlyAnalyticsFromDatabase,
} from "../dist/modules/dashboard/dashboard.analytics.js";

const now = new Date("2026-02-28T23:59:59.000Z");

test("dashboard analytics uses a rolling twelve-month UTC window and zero-fills missing months", () => {
  const range = dashboardMonthRange(now);
  assert.equal(range.start.toISOString(), "2025-03-01T00:00:00.000Z");
  assert.equal(range.end.toISOString(), "2026-03-01T00:00:00.000Z");

  const months = fillDashboardMonths([
    { _id: "2025-03", orders: 2, revenue: 150 },
    { _id: "2026-02", orders: 1, revenue: 0 },
  ], now);
  assert.equal(months.length, 12);
  assert.equal(months[0]._id, "2025-03");
  assert.equal(months[0].orders, 2);
  assert.equal(months[0].revenue, 150);
  assert.equal(months[1].orders, 0);
  assert.equal(months.at(-1)?._id, "2026-02");
});

test("buyer monthly dashboard values come from buyer-scoped paid-order aggregation", async () => {
  let pipeline;
  const database = {
    collection(name) {
      assert.equal(name, "orders");
      return {
        aggregate(receivedPipeline) {
          pipeline = receivedPipeline;
          return { async toArray() { return [{ _id: "2026-02", orders: 2, revenue: 900 }]; } };
        },
      };
    },
  };
  const rows = await getBuyerMonthlyAnalyticsFromDatabase(database, "buyer-1", now);
  assert.equal(rows.length, 12);
  assert.equal(rows.at(-1).orders, 2);
  assert.equal(rows.at(-1).revenue, 900);
  assert.equal(rows[0].orders, 0);
  assert.equal(pipeline[0].$match.buyerId, "buyer-1");
  assert.deepEqual(pipeline[1].$group.revenue.$sum.$cond[0], { $eq: ["$paymentStatus", "paid"] });
});

test("assistant recognizes natural-language product requests and separates FAQs", () => {
  assert.equal(detectAssistantIntent("Do you have a used bicycle?"), "listing");
  assert.equal(detectAssistantIntent("I need an affordable laptop"), "listing");
  assert.equal(detectAssistantIntent("Find a refurbished camera under BDT 20,000"), "listing");
  assert.equal(detectAssistantIntent("Show listings for cameras"), "listing");
  assert.equal(detectAssistantIntent("Which category should I browse?"), "category");
  assert.equal(detectAssistantIntent("How do reviews work?"), "reviews");
  assert.equal(detectAssistantIntent("How do I buy an item?"), "buying");

  const bicycleFilter = assistantListingSearchFilter("Do you have a used bicycle?");
  assert.equal(bicycleFilter.status, "approved");
  assert.equal(bicycleFilter.condition, "used");
  assert.deepEqual(bicycleFilter.deletedAt, { $exists: false });
  assert.ok(bicycleFilter.$or.some((clause) => clause.title?.source === "bicycle"));

  const laptopFilter = assistantListingSearchFilter("I need an affordable laptop");
  assert.ok(laptopFilter.$or.some((clause) => clause.title?.source === "laptop"));
  const cameraFilter = assistantListingSearchFilter("Find a refurbished camera under BDT 20,000");
  assert.deepEqual(cameraFilter.price, { $lte: 20_000 });
  assert.equal(cameraFilter.condition, "refurbished");
  assert.deepEqual(cameraFilter.$or.map((clause) => Object.values(clause)[0].source), ["camera", "camera"]);
  assert.equal(assistantListingSearchFilter("How do reviews work?"), null);
});

test("assistant extracts product, budget, location, and condition from natural phrasing", () => {
  const phone = assistantListingSearchFilter("I need an iPhone under 30000 taka in Dhaka.");
  assert.equal(detectAssistantIntent("I need an iPhone under 30000 taka in Dhaka."), "listing");
  assert.equal(phone.location.source, "dhaka");
  assert.deepEqual(phone.price, { $lte: 30_000 });
  assert.ok(phone.$or.some((clause) => clause.title?.source === "iphone"));
  assert.equal(phone.$or.some((clause) => clause.title?.source === "dhaka"), false);

  const furniture = assistantListingSearchFilter("Show me affordable furniture");
  assert.ok(furniture.$or.some((clause) => clause.title?.source === "furniture"));

  const laptop = assistantListingSearchFilter("Find a laptop in good condition");
  assert.equal(laptop.condition, "used");
  assert.ok(laptop.$or.some((clause) => clause.title?.source === "laptop"));
  assert.equal(laptop.location, undefined);

  const bicycle = assistantListingSearchFilter("Where can I get a bicycle around Chattogram?");
  assert.equal(detectAssistantIntent("Where can I get a bicycle around Chattogram?"), "listing");
  assert.equal(bicycle.location.source, "chattogram");
  assert.ok(bicycle.$or.some((clause) => clause.title?.source === "bicycle"));
});

test("assistant ignores marketplace context as a location while preserving geographic extraction", () => {
  for (const request of [
    "Show me all available products in my marketplace.",
    "Show me all available products from my marketplace.",
    "Show me all available products in the marketplace.",
    "Show me all available products from the marketplace.",
  ]) {
    assert.equal(assistantListingSearchFilter(request).location, undefined, request);
  }

  assert.equal(assistantListingSearchFilter("Find products in Dhaka").location.source, "dhaka");
  assert.equal(assistantListingSearchFilter("Show me sellers near Mirpur").location.source, "mirpur");
  assert.equal(assistantListingSearchFilter("Show me available items in Chattogram").location.source, "chattogram");
});

test("assistant request validation accepts bounded messages and rejects empty or malformed history", () => {
  assert.equal(assistantRequestSchema.safeParse({ message: "How do reviews work?" }).success, true);
  assert.equal(assistantRequestSchema.safeParse({ message: " " }).success, false);
  assert.equal(assistantRequestSchema.safeParse({ message: "A" }).success, false);
  assert.equal(assistantRequestSchema.safeParse({ message: "How do reviews work?", history: [{ role: "system", content: "no" }] }).success, false);
  assert.equal(assistantRequestSchema.safeParse({ message: "How do reviews work?", unexpected: true }).success, false);
});

test("eligible listing lookup filters availability and returns only canonical safe fields", async () => {
  const categoryId = new ObjectId();
  const sellerObjectId = new ObjectId();
  const sellerId = String(sellerObjectId);
  let listingFilter;
  let categoryFilter;
  let sellerFilter;
  const listingRecord = {
    _id: new ObjectId(),
    categoryId,
    title: "Used bicycle",
    description: "A bicycle in good condition.",
    images: ["private-field-not-forwarded"],
    price: 12_500,
    condition: "used",
    location: "Dhaka",
    sellerId,
    status: "approved",
    createdAt: now,
  };
  const database = {
    collection(name) {
      if (name === "listings") return {
        find(filter) {
          listingFilter = filter;
          return { sort() { return this; }, limit() { return this; }, async toArray() { return [listingRecord]; } };
        },
      };
      if (name === "categories") return {
        find(filter) {
          categoryFilter = filter;
          return { project() { return this; }, async toArray() { return [{ _id: categoryId, name: "Bicycles" }]; } };
        },
      };
      if (name === "users") return {
        find(filter) {
          sellerFilter = filter;
          return { project() { return this; }, async toArray() { return [{ _id: sellerObjectId, name: "Verified Seller" }]; } };
        },
      };
      throw new Error(`Unexpected collection: ${name}`);
    },
  };

  const candidates = await findEligibleListings("Do you have a used bicycle?", database);
  assert.equal(listingFilter.status, "approved");
  assert.deepEqual(listingFilter.deletedAt, { $exists: false });
  assert.equal(categoryFilter.isActive, true);
  assert.equal(sellerFilter.role, "seller");
  assert.equal(sellerFilter.sellerStatus, "approved");
  assert.equal(sellerFilter.isBanned, false);
  assert.deepEqual(candidates, [{
    id: String(listingRecord._id),
    categoryId: String(categoryId),
    title: "Used bicycle",
    price: 12_500,
    condition: "used",
    location: "Dhaka",
    category: "Bicycles",
    sellerName: "Verified Seller",
  }]);
});

test("assistant retrieves marketplace products by keyword and budget, then falls back for natural-language synonyms", async () => {
  const categoryId = new ObjectId();
  const sellerObjectId = new ObjectId();
  const sellerId = String(sellerObjectId);
  const listingRecords = [
    {
      _id: new ObjectId(), categoryId, title: "Android mobile phone", description: "Pre-owned handset with charger.",
      price: 18_000, condition: "used", location: "Dhaka", sellerId, status: "approved", createdAt: now,
    },
    {
      _id: new ObjectId(), categoryId, title: "Android phone with larger storage", description: "Lightly used phone.",
      price: 33_000, condition: "used", location: "Dhaka", sellerId, status: "approved", createdAt: now,
    },
    {
      _id: new ObjectId(), categoryId, title: "Budget smartphone", description: "Affordable phone.",
      price: 12_000, condition: "used", location: "Dhaka", sellerId, status: "pending", createdAt: now,
    },
  ];
  const listingQueries = [];
  const database = {
    collection(name) {
      if (name === "listings") return {
        find(filter) {
          listingQueries.push(filter);
          return {
            sort() { return this; },
            limit() { return this; },
            async toArray() {
              return listingRecords.filter((listing) => {
                if (filter.status && listing.status !== filter.status) return false;
                if (filter.deletedAt?.$exists === false && listing.deletedAt !== undefined) return false;
                if (filter.price?.$lte !== undefined && listing.price > filter.price.$lte) return false;
                if (filter.$or && !filter.$or.some((condition) => {
                  const [field, expression] = Object.entries(condition)[0];
                  return expression.test(listing[field]);
                })) return false;
                return true;
              });
            },
          };
        },
      };
      if (name === "categories") return {
        find(filter) {
          return {
            project() { return this; },
            async toArray() {
              return filter.isActive
                ? [{ _id: categoryId, name: "Electronics" }]
                : [];
            },
          };
        },
      };
      if (name === "users") return {
        find(filter) {
          assert.equal(filter.role, "seller");
          assert.equal(filter.sellerStatus, "approved");
          assert.equal(filter.isBanned, false);
          return {
            project() { return this; },
          async toArray() { return [{ _id: sellerObjectId, name: "Seller owner", businessName: "Demo Electronics" }]; },
          };
        },
      };
      throw new Error(`Unexpected collection: ${name}`);
    },
  };

  const keywordResults = await findEligibleListings("Find an Android phone", database);
  assert.equal(keywordResults.length, 2);
  assert.ok(keywordResults.every((listing) => listing.category === "Electronics" && listing.sellerName === "Demo Electronics"));

  const budgetResults = await findEligibleListings("Find a phone under BDT 20,000", database);
  assert.deepEqual(budgetResults.map((listing) => listing.price), [18_000]);

  const broadResults = await findEligibleListings("Show me products", database);
  assert.equal(broadResults.length, 2);

  const synonymResults = await findEligibleListings("Can you recommend a smartphone under BDT 20,000?", database);
  assert.deepEqual(synonymResults.map((listing) => listing.price), [18_000]);
  assert.equal(listingQueries.length, 5);
  assert.equal(listingQueries[2].$or, undefined);
  assert.deepEqual(listingQueries[2].status, "approved");
  assert.deepEqual(listingQueries[2].deletedAt, { $exists: false });
  assert.ok(listingQueries[3].$or);
  assert.equal(listingQueries[4].$or, undefined);
  assert.deepEqual(listingQueries[4].price, { $lte: 20_000 });
  assert.equal(listingQueries[4].status, "approved");
  assert.deepEqual(listingQueries[4].deletedAt, { $exists: false });
});

test("production-style marketplace request falls back to eligible listings and sends them to Gemini", async () => {
  const categoryId = new ObjectId();
  const sellerObjectId = new ObjectId();
  const sellerId = String(sellerObjectId);
  const listingRecords = [
    { _id: new ObjectId(), categoryId, title: "Basmati rice", description: "Premium rice", price: 2_400, condition: "new", location: "Dhaka", sellerId, status: "approved", createdAt: now },
    { _id: new ObjectId(), categoryId, title: "LED fog lights", description: "Motorcycle accessory", price: 3_500, condition: "new", location: "Dhaka", sellerId, status: "approved", createdAt: now },
    { _id: new ObjectId(), categoryId, title: "Guppy fish pair", description: "Healthy aquarium fish", price: 500, condition: "new", location: "Dhaka", sellerId, status: "approved", createdAt: now },
  ];
  const listingQueries = [];
  const database = {
    collection(name) {
      if (name === "listings") return {
        find(filter) {
          listingQueries.push(filter);
          return {
            sort() { return this; },
            limit() { return this; },
            async toArray() {
              return listingRecords.filter((listing) => {
                if (filter.status && listing.status !== filter.status) return false;
                if (filter.deletedAt?.$exists === false && listing.deletedAt !== undefined) return false;
                if (filter.location && !filter.location.test(listing.location)) return false;
                if (filter.$or && !filter.$or.some((condition) => {
                  const [field, expression] = Object.entries(condition)[0];
                  return expression.test(listing[field]);
                })) return false;
                return true;
              });
            },
          };
        },
      };
      if (name === "categories") return {
        find() { return { project() { return this; }, async toArray() { return [{ _id: categoryId, name: "Demo category" }]; } }; },
      };
      if (name === "users") return {
        find() { return { project() { return this; }, async toArray() { return [{ _id: sellerObjectId, name: "Demo seller", businessName: "Demo shop" }]; } }; },
      };
      throw new Error(`Unexpected collection: ${name}`);
    },
  };
  const diagnosticLines = [];
  const originalInfo = console.info;
  console.info = (line) => diagnosticLines.push(JSON.parse(line));
  try {
    const request = "Show me all available products in my marketplace.";
    const filter = assistantListingSearchFilter(request);
    assert.equal(filter.status, "approved");
    assert.deepEqual(filter.deletedAt, { $exists: false });
    assert.deepEqual(filter.$or.map((clause) => Object.values(clause)[0].source), ["all", "all"]);
    assert.equal(filter.location, undefined);

    let promptReceived = "";
    let providerCalled = false;
    const response = await answerMarketplaceQuestion(request, [], {
      apiKey: "test-only",
      findListings: (message) => findEligibleListings(message, database, "test-request"),
      generateModelOutput: async (prompt) => {
        providerCalled = true;
        promptReceived = prompt;
        const candidates = JSON.parse(prompt.split("Eligible public listings:\n")[1].split("\n\n")[0]);
        return JSON.stringify({ listingIds: candidates.map((candidate) => candidate.id), categoryIds: [] });
      },
    }, "test-request");

    assert.equal(listingQueries.length, 2);
    assert.ok(listingQueries[0].$or);
    assert.equal(listingQueries[1].$or, undefined);
    assert.equal(listingQueries[0].location, undefined);
    assert.equal(listingQueries[1].location, undefined);
    assert.equal(response.recommendations.length, 3);
    assert.equal(providerCalled, true);
    assert.match(promptReceived, /Basmati rice/);
    assert.match(promptReceived, /LED fog lights/);
    assert.match(promptReceived, /Guppy fish pair/);
    assert.deepEqual(diagnosticLines.map(({ stage, queryType }) => [stage, queryType]), [
      ["candidate_query", "exact"],
      ["candidate_query", "fallback"],
      ["candidates_sent_to_gemini", undefined],
      ["model_selection", undefined],
      ["listings_returned", undefined],
    ]);
    assert.equal(diagnosticLines[0].listingCount, 0);
    assert.equal(diagnosticLines[0].hasLocationFilter, false);
    assert.equal(diagnosticLines[1].listingCount, 3);
    assert.equal(diagnosticLines[1].hasKeywordFilter, false);
    assert.equal(diagnosticLines[1].hasLocationFilter, false);
    assert.equal(diagnosticLines[2].candidateCount, 3);
    assert.equal(diagnosticLines[3].selectedListingCount, 3);
    assert.equal(diagnosticLines[4].returnedCount, 3);
    assert.equal(JSON.stringify(diagnosticLines).includes(request), false);
    assert.equal(JSON.stringify(diagnosticLines).includes(sellerId), false);
    assert.equal(JSON.stringify(diagnosticLines).includes(listingRecords[0]._id.toString()), false);
  } finally {
    console.info = originalInfo;
  }
});

test("empty eligible listing matches return a safe empty response without calling Gemini", async () => {
  let providerCalled = false;
  const response = await answerMarketplaceQuestion("Do you have a used bicycle?", [], {
    findListings: async () => [],
    generateModelOutput: async () => { providerCalled = true; return "{}"; },
  });
  assert.match(response.answer, /couldn't match your request/i);
  assert.deepEqual(response.recommendations, []);
  assert.deepEqual(response.categorySuggestions, []);
  assert.equal(providerCalled, false);
});

test("active category suggestions come only from active category records", async () => {
  const categoryId = new ObjectId();
  let filter;
  const database = {
    collection(name) {
      assert.equal(name, "categories");
      return {
        find(receivedFilter) {
          filter = receivedFilter;
          return {
            sort() { return this; },
            limit() { return this; },
            project() { return this; },
            async toArray() { return [{ _id: categoryId, name: "Photography" }]; },
          };
        },
      };
    },
  };
  assert.deepEqual(await findActiveCategories(database), [{ id: String(categoryId), name: "Photography" }]);
  assert.deepEqual(filter, { isActive: true });
});

test("assistant accepts only canonical listing/category IDs and rejects model prose", () => {
  const listing = {
    id: "0123456789abcdef01234567",
    categoryId: "1123456789abcdef01234567",
    title: "Used camera",
    price: 18_000,
    condition: "used",
    location: "Dhaka",
    category: "Photography",
    sellerName: "Seller",
  };
  const category = { id: listing.categoryId, name: "Photography" };
  const result = parseAssistantModelOutput(JSON.stringify({
    listingIds: [listing.id],
    categoryIds: [category.id],
  }), [listing], [category]);
  assert.deepEqual(result, { recommendations: [listing], categorySuggestions: [category] });
  assert.throws(() => parseAssistantModelOutput("{not-json", [listing]), { code: "ASSISTANT_RESPONSE_INVALID" });
  assert.throws(() => parseAssistantModelOutput(JSON.stringify({
    answer: "This camera costs BDT 1 and is in stock.",
    listingIds: [listing.id],
    categoryIds: [],
  }), [listing]), { code: "ASSISTANT_RESPONSE_INVALID" });
  assert.throws(() => parseAssistantModelOutput(JSON.stringify({
    listingIds: ["fedcba987654321001234567"],
    categoryIds: [],
  }), [listing]), { code: "ASSISTANT_RESPONSE_INVALID" });
  assert.throws(() => parseAssistantModelOutput(JSON.stringify({
    listingIds: [],
    categoryIds: ["fedcba987654321001234567"],
  }), [], [category]), { code: "ASSISTANT_RESPONSE_INVALID" });
});

test("assistant accepts Gemini JSON wrapped in a markdown code fence", () => {
  const listing = {
    id: "0123456789abcdef01234567",
    categoryId: "1123456789abcdef01234567",
    title: "Used camera",
    price: 18_000,
    condition: "used",
    location: "Dhaka",
    category: "Photography",
    sellerName: "Seller",
  };
  const output = [String.fromCharCode(96).repeat(3) + "json",
    JSON.stringify({ listingIds: [listing.id], categoryIds: [] }),
    String.fromCharCode(96).repeat(3)].join("\n");
  assert.deepEqual(parseAssistantModelOutput(output, [listing]), {
    recommendations: [listing],
    categorySuggestions: [],
  });
});

test("assistant falls back to retrieved eligible listings when Gemini output is unusable", async () => {
  const candidates = Array.from({ length: 4 }, (_, index) => ({
    id: `0123456789abcdef0123456${index}`,
    categoryId: "1123456789abcdef01234567",
    title: `Verified listing ${index + 1}`,
    price: 1000 + index,
    condition: "used",
    location: "Dhaka",
    category: "Electronics",
    sellerName: "Verified Seller",
  }));
  const response = await answerMarketplaceQuestion("Show me available products", [], {
    apiKey: "test-only-placeholder",
    findListings: async () => candidates,
    generateModelOutput: async () => [String.fromCharCode(96).repeat(3) + "json", "{not-json", String.fromCharCode(96).repeat(3)].join("\n"),
  });
  assert.deepEqual(response.recommendations, candidates.slice(0, 3).map((listing) => ({
    ...listing,
    href: `/listings/${listing.id}`,
  })));
  assert.match(response.answer, /eligible listings match/i);
});

test("all FAQ answers are server-authored and cannot contain model product claims", async () => {
  let providerCalled = false;
  const response = await answerMarketplaceQuestion("How do payments work?", [], {
    generateModelOutput: async () => { providerCalled = true; return "unsupported product claims"; },
  });
  assert.match(response.answer, /server verifies payment/i);
  assert.deepEqual(response.recommendations, []);
  assert.equal(providerCalled, false);
});

test("buying, selling, payment, review, and condition/pricing FAQs use approved responses", async () => {
  const cases = [
    ["How do I buy?", /buyer dashboard/],
    ["How do I become a seller?", /seller application/],
    ["How do payments work?", /server verifies payment/],
    ["How do reviews work?", /after it is delivered/],
    ["How is listing pricing and condition shown?", /recorded condition and price in BDT/],
  ];
  for (const [message, expected] of cases) {
    const response = await answerMarketplaceQuestion(message, []);
    assert.match(response.answer, expected);
    assert.deepEqual(response.recommendations, []);
  }
});

test("category suggestions are selected from actual active categories and returned canonically", async () => {
  const category = { id: "0123456789abcdef01234567", name: "Photography" };
  const response = await answerMarketplaceQuestion("Which categories should I browse?", [], {
    apiKey: "test-only-placeholder",
    findCategories: async () => [category],
    generateModelOutput: async () => JSON.stringify({ listingIds: [], categoryIds: [category.id] }),
  });
  assert.match(response.answer, /active marketplace categories/i);
  assert.deepEqual(response.categorySuggestions, [category]);
});

test("Gemini provider errors log sanitized HTTP diagnostics and retain a safe client error", async () => {
  const providerFailures = [
    {
      httpStatus: 400,
      code: 400,
      status: "INVALID_ARGUMENT",
      message: "Invalid request for Ada Example, 17 Fictional Road, ada@example.test, +1 555 123 4567, key mock-key-marker-never-log; prompt: Find the private listing for Ada.",
    },
    { httpStatus: 401, code: 401, status: "UNAUTHENTICATED", message: "API key: mock-key-marker-never-log" },
    { httpStatus: 403, code: 403, status: "PERMISSION_DENIED", message: "Model access denied for buyer@example.test at +1 555 123 4567." },
    { httpStatus: 429, code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exceeded." },
    { httpStatus: 503, code: 503, status: "UNAVAILABLE", message: "Provider temporarily unavailable.", errorName: "Ada Example" },
    { httpStatus: 99, code: 400, status: "INVALID_ARGUMENT", message: "Out-of-range status." },
    { httpStatus: 600, code: 400, status: "INVALID_ARGUMENT", message: "Out-of-range status." },
    { httpStatus: 401.5, code: 400, status: "INVALID_ARGUMENT", message: "Non-integer status." },
  ];
  const originalConsoleInfo = console.info;
  const diagnostics = [];
  console.info = (line) => diagnostics.push(JSON.parse(line));
  try {
    for (const failure of providerFailures) {
      const requestId = `test-provider-${failure.httpStatus}`;
      const providerErrorMessage = JSON.stringify({ error: {
        code: failure.code,
        status: failure.status,
        message: failure.message,
      } });
      const providerError = Object.assign(new Error(providerErrorMessage), {
        name: failure.errorName ?? "ApiError",
        status: failure.httpStatus,
      });
      await assert.rejects(answerMarketplaceQuestion("Which categories should I browse?", [], {
        apiKey: "mock-key-marker-never-log",
        findCategories: async () => [{ id: "0123456789abcdef01234567", name: "Photography" }],
        generateModelOutput: async () => { throw providerError; },
      }, requestId), (error) => error.code === "ASSISTANT_PROVIDER_FAILED"
        && error.statusCode === 502
        && !error.message.includes("Invalid generation request")
        && !error.message.includes("mock-key-marker-never-log"));

      const diagnostic = diagnostics.find((entry) => entry.stage === "provider_failure" && entry.requestId === requestId);
      assert.ok(diagnostic);
      const expectedHttpStatus = Number.isInteger(failure.httpStatus) && failure.httpStatus >= 100 && failure.httpStatus <= 599
        ? failure.httpStatus
        : "unknown";
      assert.equal(diagnostic.providerHttpStatus, expectedHttpStatus);
      assert.equal(diagnostic.providerCode, failure.code);
      assert.equal(diagnostic.providerStatus, failure.status);
      assert.equal(diagnostic.apiKeyPresent, true);
      assert.equal(diagnostic.errorName, failure.errorName ? "ProviderError" : "ApiError");
      assert.equal(JSON.stringify(diagnostic).includes(requestId), true);
      assert.deepEqual(Object.keys(diagnostic).sort(), [
        "apiKeyPresent",
        "errorName",
        "providerCode",
        "providerHttpStatus",
        "providerStatus",
        "requestId",
        "stage",
      ]);
    }
    const serializedDiagnostics = JSON.stringify(diagnostics);
    for (const sensitiveMarker of [
      "mock-key-marker-never-log",
      "ada@example.test",
      "555 123 4567",
      "Ada Example",
      "17 Fictional Road",
      "Find the private listing for Ada",
      "Invalid request for Ada Example",
    ]) {
      assert.equal(serializedDiagnostics.includes(sensitiveMarker), false, sensitiveMarker);
    }
  } finally {
    console.info = originalConsoleInfo;
  }
});

test("Gemini mocked successful generation returns only supplied canonical listings", async () => {
  const listing = {
    id: "0123456789abcdef01234567",
    categoryId: "1123456789abcdef01234567",
    title: "Existing approved camera",
    price: 18_000,
    condition: "used",
    location: "Dhaka",
    category: "Photography",
    sellerName: "Approved seller",
  };
  const response = await answerMarketplaceQuestion("Find a used camera", [], {
    apiKey: "mocked-key-presence-only",
    findListings: async () => [listing],
    generateModelOutput: async (prompt) => {
      assert.match(prompt, /Existing approved camera/);
      return JSON.stringify({ listingIds: [listing.id], categoryIds: [] });
    },
  }, "test-successful-provider");
  assert.deepEqual(response.recommendations, [{ ...listing, href: `/listings/${listing.id}` }]);
});

test("Gemini SDK retries only configured transient HTTP statuses and then returns generated text", async () => {
  const retryableStatuses = [408, 429, 500, 502, 503, 504];
  for (const transientStatus of retryableStatuses) {
    let calls = 0;
    const output = await generateGeminiModelOutput(
      "Select the supplied listing IDs.",
      "Return valid JSON only.",
      "mocked-key-never-used-for-network",
      async () => {
        calls += 1;
        if (calls === 1) {
          return new Response(JSON.stringify({ error: {
            code: transientStatus,
            status: "UNAVAILABLE",
            message: "Transient mocked provider error.",
          } }), {
            status: transientStatus,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({
          candidates: [{
            content: { role: "model", parts: [{ text: JSON.stringify({ listingIds: [], categoryIds: [] }) }] },
            finishReason: "STOP",
            index: 0,
          }],
        }), { headers: { "content-type": "application/json" } });
      },
    );
    assert.equal(calls, 2, `HTTP ${transientStatus} should be retried once`);
    assert.equal(output, "{\"listingIds\":[],\"categoryIds\":[]}");
  }
});

test("Gemini SDK does not retry permanent HTTP errors", async () => {
  for (const permanentStatus of [400, 401, 403, 404]) {
    let calls = 0;
    await assert.rejects(generateGeminiModelOutput(
      "Select the supplied listing IDs.",
      "Return valid JSON only.",
      "mocked-key-never-used-for-network",
      async () => {
        calls += 1;
        return new Response(JSON.stringify({ error: {
          code: permanentStatus,
          status: "INVALID_ARGUMENT",
          message: "Permanent mocked provider error.",
        } }), {
          status: permanentStatus,
          headers: { "content-type": "application/json" },
        });
      },
    ), (error) => error.status === permanentStatus);
    assert.equal(calls, 1, `HTTP ${permanentStatus} should not be retried`);
  }
});

test("Gemini SDK makes no more than two retries for a persistent transient error", async () => {
  let calls = 0;
  await assert.rejects(generateGeminiModelOutput(
    "Select the supplied listing IDs.",
    "Return valid JSON only.",
    "mocked-key-never-used-for-network",
    async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: {
        code: 503,
        status: "UNAVAILABLE",
        message: "Persistent mocked provider error.",
      } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    },
  ), (error) => error.status === 503);
  assert.equal(calls, 3, "attempts includes the initial request plus exactly two retries");
});

test("seller monthly analytics uses a mocked paid-order pipeline and zero-fills months", async () => {
  let pipeline;
  const database = {
    collection(name) {
      assert.equal(name, "orders");
      return {
        aggregate(receivedPipeline) {
          pipeline = receivedPipeline;
          return { async toArray() { return [{ _id: "2026-02", orders: 3, revenue: 450 }]; } };
        },
      };
    },
  };
  const rows = await getSellerMonthlyAnalyticsFromDatabase(database, "seller-1", now);
  assert.equal(rows.length, 12);
  assert.equal(rows.at(-1).orders, 3);
  assert.equal(rows.at(-1).revenue, 450);
  assert.equal(rows[0].orders, 0);
  assert.equal(pipeline[0].$match.sellerId, "seller-1");
  assert.deepEqual(pipeline[1].$group.revenue.$sum.$cond[0], { $eq: ["$paymentStatus", "paid"] });
});

test("admin analytics counts approved and pending seller accounts once, with or without applications", async () => {
  const aggregateCalls = [];
  const sellerAccounts = [
    { id: "approved-seller", role: "seller", sellerStatus: "approved" },
    { id: "pending-with-application", role: "seller", sellerStatus: "pending" },
    { id: "pending-without-application", role: "seller", sellerStatus: "pending" },
    { id: "pending-duplicate", role: "seller", sellerStatus: "pending" },
    { id: "buyer-application", role: "user", sellerStatus: "none" },
  ];
  const pendingApplications = [
    { userId: "pending-with-application", status: "pending" },
    { userId: "pending-duplicate", status: "pending" },
    { userId: "buyer-application", status: "pending" },
  ];
  const database = {
    collection(name) {
      let aggregateIndex = 0;
      const aggregateResults = {
        orders: [
          [{ totalOrders: 4, totalRevenue: 500 }],
          [{ _id: "2026-02", orders: 2, revenue: 500 }],
        ],
        listings: [
          [{ status: "approved", count: 3 }, { status: "pending", count: 1 }, { status: "sold", count: 2 }],
          [{ _id: "2026-02", listings: 2 }],
          [{ categoryId: "cat-1", name: "Photography", count: 3 }],
        ],
        sellerApplications: [[{
          submitted: [{ _id: "2026-02", applications: 2 }],
          approved: [{ _id: "2026-02", approvals: 1 }],
        }]],
      };
      return {
        async countDocuments(filter) {
          if (name === "users" && !filter.role) return 10;
          if (name === "users" && filter.role === "seller") {
            assert.deepEqual(filter.sellerStatus, { $in: ["pending", "approved"] });
            return sellerAccounts.filter((account) =>
              account.role === filter.role && filter.sellerStatus.$in.includes(account.sellerStatus),
            ).length;
          }
          if (name === "sellerApplications") {
            assert.equal(filter.status, "pending");
            return pendingApplications.filter((application) => application.status === filter.status).length;
          }
          throw new Error(`Unexpected count collection: ${name}`);
        },
        aggregate(pipeline) {
          aggregateCalls.push({ name, pipeline });
          const result = aggregateResults[name]?.[aggregateIndex++];
          return { async toArray() { return result ?? []; } };
        },
      };
    },
  };

  const result = await getAdminDashboardAnalyticsFromDatabase(database, now);
  assert.deepEqual(result.overview, {
    totalUsers: 10,
    totalSellers: 4,
    pendingSellerApplications: 3,
    totalListings: 6,
    activeListings: 3,
    pendingListings: 1,
    soldListings: 2,
    totalOrders: 4,
    totalRevenue: 500,
  });
  assert.equal(result.monthlyOrdersAndRevenue.at(-1).revenue, 500);
  assert.equal(result.monthlyListings.at(-1).listings, 2);
  assert.equal(result.sellerApplicationTrends.at(-1).applications, 2);
  assert.equal(result.sellerApplicationTrends.at(-1).approvals, 1);
  assert.deepEqual(result.popularCategories, [{ categoryId: "cat-1", name: "Photography", count: 3 }]);
  assert.ok(aggregateCalls.some(({ name, pipeline }) => name === "orders" && pipeline.some((stage) => stage.$group)));
  assert.ok(aggregateCalls.some(({ name, pipeline }) => name === "listings" && pipeline.some((stage) => stage.$lookup?.from === "categories")));
  assert.ok(aggregateCalls.some(({ name, pipeline }) => name === "sellerApplications" && pipeline[0].$facet));
  const popularCategoryPipeline = aggregateCalls.filter(({ name }) => name === "listings").at(-1).pipeline;
  assert.deepEqual(popularCategoryPipeline[0].$match.status.$in, ["approved", "active"]);
});

test("admin analytics and assistant endpoints are not accessible without authentication", async (t) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const [analytics, assistant] = await Promise.all([
    fetch(`${baseUrl}/api/dashboard/admin`),
    fetch(`${baseUrl}/api/assistant`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3000",
      },
      body: JSON.stringify({ message: "How do reviews work?" }),
    }),
  ]);
  assert.equal(analytics.status, 401);
  assert.equal(assistant.status, 401);
});

test("malformed assistant JSON is a safe 400 and diagnostics omit its private body", async (t) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const originalConsoleError = console.error;
  const diagnosticLines = [];
  console.error = (line) => diagnosticLines.push(String(line));
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/assistant`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3000",
      },
      body: '{"message":"PRIVATE_ASSISTANT_BODY_MARKER",',
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, "INVALID_JSON");
    assert.equal(diagnosticLines.length, 1);
    const diagnostic = JSON.parse(diagnosticLines[0]);
    assert.equal(diagnostic.route, "/api/assistant");
    assert.equal(diagnostic.errorName, "SyntaxError");
    assert.match(diagnostic.message, /Malformed JSON/);
    assert.ok(diagnostic.stackLocation);
    assert.equal(diagnosticLines[0].includes("PRIVATE_ASSISTANT_BODY_MARKER"), false);
  } finally {
    console.error = originalConsoleError;
  }
});

test("valid JSON assistant requests from an allowed origin reach authentication", async (t) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const response = await fetch(`http://127.0.0.1:${address.port}/api/assistant`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://localhost:3000",
    },
    body: JSON.stringify({ message: "How do reviews work?", history: [] }),
  });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("access-control-allow-origin"), "http://localhost:3000");
});
