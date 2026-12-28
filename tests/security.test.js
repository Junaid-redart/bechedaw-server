import assert from "node:assert/strict";
import { after, before, test } from "node:test";

let server;
let baseUrl;

before(async () => {
  process.env.CLIENT_ORIGIN = "http://localhost:3000";
  const { app } = await import("../dist/app.js");
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("denied CORS origins receive a generic 403 without internal error details", async () => {
  const response = await fetch(`${baseUrl}/api/health`, {
    headers: { Origin: "https://attacker.invalid" },
  });

  assert.equal(response.status, 403);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(await response.json(), {
    error: "ORIGIN_NOT_ALLOWED",
    message: "This request origin is not allowed.",
  });
});
