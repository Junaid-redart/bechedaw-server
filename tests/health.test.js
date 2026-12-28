import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { app } from "../dist/app.js";

test("health endpoints report liveness, readiness, CORS, and unknown routes", async (t) => {
  const server = app.listen(0);
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const healthResponse = await fetch(`${baseUrl}/api/health`, {
    headers: { origin: "http://localhost:3000" },
  });
  assert.equal(healthResponse.status, 200);
  assert.equal(healthResponse.headers.get("access-control-allow-origin"), "http://localhost:3000");
  assert.equal((await healthResponse.json()).service, "bechedaw-api");

  const readinessResponse = await fetch(`${baseUrl}/api/health/ready`);
  assert.equal(readinessResponse.status, 503);
  assert.equal((await readinessResponse.json()).status, "not-ready");

  const missingRouteResponse = await fetch(`${baseUrl}/api/unknown`);
  assert.equal(missingRouteResponse.status, 404);
  assert.deepEqual(await missingRouteResponse.json(), { error: "Route not found." });
});
