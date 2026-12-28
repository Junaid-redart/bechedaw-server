import assert from "node:assert/strict";
import { test } from "node:test";
import express from "express";
import { createRateLimit } from "../dist/shared/rate-limit.js";

test("API rate limiter returns a structured 429 after the configured request limit", async () => {
  const app = express();
  app.use(createRateLimit({ windowMs: 60_000, limit: 2 }));
  app.get("/resource", (_request, response) => response.json({ ok: true }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");

  try {
    const url = `http://127.0.0.1:${address.port}/resource`;
    assert.equal((await fetch(url)).status, 200);
    assert.equal((await fetch(url)).status, 200);
    const limited = await fetch(url);
    assert.equal(limited.status, 429);
    assert.match(limited.headers.get("ratelimit-policy") ?? "", /2;/);
    assert.deepEqual(await limited.json(), {
      error: "RATE_LIMITED",
      message: "Too many requests. Please wait and try again.",
    });
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
