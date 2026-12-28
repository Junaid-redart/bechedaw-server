import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import express from "express";
import { decryptSensitiveValue, encryptSensitiveValue } from "../dist/shared/sensitive-data.js";

test("document references are authenticated-encrypted and invalid API tokens fail closed", async (t) => {
  const key = Buffer.alloc(32, 19).toString("base64");
  const encrypted = encryptSensitiveValue("private-document-reference", key);
  assert.equal(decryptSensitiveValue(encrypted, key), "private-document-reference");
  const segments = encrypted.split(".");
  segments[2] = `${segments[2][0] === "A" ? "B" : "A"}${segments[2].slice(1)}`;
  assert.throws(() => decryptSensitiveValue(segments.join("."), key));

  process.env.MONGODB_URI = "";
  const issuer = "http://bechedaw-auth.test";
  process.env.BETTER_AUTH_ISSUER = issuer;
  process.env.BETTER_AUTH_AUDIENCE = issuer;

  const { publicKey, privateKey } = await generateKeyPair("EdDSA");
  const publishedKey = { ...(await exportJWK(publicKey)), kid: "auth-test", alg: "EdDSA", use: "sig" };
  const jwksServer = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ keys: [publishedKey] }));
  });
  jwksServer.listen(0, "127.0.0.1");
  await once(jwksServer, "listening");
  const jwksAddress = jwksServer.address();
  assert.ok(jwksAddress && typeof jwksAddress !== "string");
  process.env.BETTER_AUTH_JWKS_URL = `http://127.0.0.1:${jwksAddress.port}/api/auth/jwks`;

  let apiServer;
  let rbacServer;
  try {
    const { app } = await import("../dist/app.js");
    const { requireRoles } = await import("../dist/modules/auth/auth.middleware.js");
    apiServer = app.listen(0, "127.0.0.1");
    await once(apiServer, "listening");
    const apiAddress = apiServer.address();
    assert.ok(apiAddress && typeof apiAddress !== "string");
    const baseUrl = `http://127.0.0.1:${apiAddress.port}`;

    const missingToken = await fetch(`${baseUrl}/api/auth/me`);
    assert.equal(missingToken.status, 401);

    const validToken = await new SignJWT({ role: "admin" })
      .setProtectedHeader({ alg: "EdDSA", kid: "auth-test" })
      .setIssuer(issuer)
      .setAudience(issuer)
      .setSubject("0123456789abcdef01234567")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

    const validTokenWithoutDatabase = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { authorization: `Bearer ${validToken}` },
    });
    assert.equal(validTokenWithoutDatabase.status, 503);
    assert.equal((await validTokenWithoutDatabase.json()).error, "AUTH_STORE_UNAVAILABLE");

    const { privateKey: impostorKey } = await generateKeyPair("EdDSA");
    const forgedToken = await new SignJWT({ role: "admin" })
      .setProtectedHeader({ alg: "EdDSA", kid: "auth-test" })
      .setIssuer(issuer)
      .setAudience(issuer)
      .setSubject("0123456789abcdef01234567")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(impostorKey);
    const forgedResponse = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { authorization: `Bearer ${forgedToken}` },
    });
    assert.equal(forgedResponse.status, 401);

    const sellerPostWithoutToken = await fetch(`${baseUrl}/api/auth/seller-application`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(sellerPostWithoutToken.status, 401);

    const documentUploadWithoutToken = await fetch(`${baseUrl}/api/auth/seller-application/document`, {
      method: "POST",
      headers: { "content-type": "application/pdf" },
      body: Buffer.from("%PDF-1.7\n%%EOF", "ascii"),
    });
    assert.equal(documentUploadWithoutToken.status, 401);

    const rbacApp = express();
    const attachUser = (role, sellerStatus = "none") => (request, _response, next) => {
      request.authUser = {
        id: "role-test-user",
        name: "Role Test",
        email: "role@example.test",
        image: null,
        role,
        sellerStatus,
        isBanned: false,
      };
      next();
    };
    rbacApp.get("/admin", attachUser("user"), requireRoles("admin"), (_request, response) => response.sendStatus(204));
    rbacApp.get("/admin-allowed", attachUser("admin"), requireRoles("admin"), (_request, response) => response.sendStatus(204));
    rbacApp.get("/buyer-allowed", attachUser("user"), requireRoles("user"), (_request, response) => response.sendStatus(204));
    rbacApp.get("/seller", attachUser("seller", "pending"), requireRoles("seller"), (_request, response) => response.sendStatus(204));
    rbacApp.get("/seller-approved", attachUser("seller", "approved"), requireRoles("seller"), (_request, response) => response.sendStatus(204));
    rbacServer = rbacApp.listen(0, "127.0.0.1");
    await once(rbacServer, "listening");
    const rbacAddress = rbacServer.address();
    assert.ok(rbacAddress && typeof rbacAddress !== "string");
    const rbacBase = `http://127.0.0.1:${rbacAddress.port}`;
    const buyerOnAdminRoute = await fetch(`${rbacBase}/admin`);
    assert.equal(buyerOnAdminRoute.status, 403);
    assert.equal((await buyerOnAdminRoute.json()).error, "FORBIDDEN");
    const buyerOnBuyerRoute = await fetch(`${rbacBase}/buyer-allowed`);
    assert.equal(buyerOnBuyerRoute.status, 204);
    const adminOnAdminRoute = await fetch(`${rbacBase}/admin-allowed`);
    assert.equal(adminOnAdminRoute.status, 204);
    const pendingSeller = await fetch(`${rbacBase}/seller`);
    assert.equal(pendingSeller.status, 403);
    assert.equal((await pendingSeller.json()).error, "SELLER_NOT_APPROVED");
    const approvedSeller = await fetch(`${rbacBase}/seller-approved`);
    assert.equal(approvedSeller.status, 204);
  } finally {
    if (rbacServer?.listening) {
      await new Promise((resolve, reject) => {
        rbacServer.close((error) => error ? reject(error) : resolve());
      });
    }
    if (apiServer?.listening) {
      await new Promise((resolve, reject) => {
        apiServer.close((error) => error ? reject(error) : resolve());
      });
    }
    await new Promise((resolve, reject) => {
      jwksServer.close((error) => error ? reject(error) : resolve());
    });
  }
});
