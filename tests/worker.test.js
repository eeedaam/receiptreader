import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/index.js";

const ORIGIN = "https://receipts.adamhare.ca";
const API = "https://api.receipts.adamhare.ca";

const receiptResult = {
  merchant: "Coffee Shop",
  date: "2026-12-22",
  currency: "CAD",
  items: [
    { name: "Coffee", quantity: 1, unit_price: 3.5, total: 3.5, taxable: true }
  ],
  subtotal: 3.5,
  tax: 0.46,
  tip: 0,
  fees: 0,
  discounts: 0,
  total: 3.96,
  notes: []
};

function makeEnv({ allowedOrigins = ORIGIN, aiResult = receiptResult, onAiRun } = {}) {
  return {
    ALLOWED_ORIGINS: allowedOrigins,
    RECEIPT_LIMITER: { limit: async () => ({ success: true }) },
    AI: {
      run: async (...args) => {
        onAiRun?.(...args);
        return { response: JSON.stringify(aiResult) };
      }
    }
  };
}

function accessContext(email = "tester@example.com") {
  return { access: { getIdentity: async () => ({ email }) } };
}

function makePost(body, { contentType = "application/json", contentLength, accessCode } = {}) {
  const headers = {
    Origin: ORIGIN,
    "Content-Type": contentType
  };
  if (contentLength) headers["Content-Length"] = String(contentLength);
  if (accessCode !== undefined) headers["X-App-Password"] = accessCode;
  return new Request(API + "/api/receipt", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body)
  });
}

const validJpeg = "data:image/jpeg;base64,/9j/2Q==";

test("preflight reflects only the exact configured origin", async () => {
  const response = await worker.fetch(
    new Request(API + "/api/receipt", { method: "OPTIONS", headers: { Origin: ORIGIN } }),
    makeEnv(),
    {}
  );
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.equal(response.headers.get("Access-Control-Allow-Credentials"), "true");
});

test("wildcard CORS configuration is not accepted for credentialed requests", async () => {
  const response = await worker.fetch(
    new Request(API + "/api/receipt", { method: "OPTIONS", headers: { Origin: ORIGIN } }),
    makeEnv({ allowedOrigins: "*" }),
    {}
  );
  assert.equal(response.status, 403);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
});

test("receipt endpoint rejects requests without a Cloudflare Access identity", async () => {
  let aiCalled = false;
  const env = makeEnv({ onAiRun: () => { aiCalled = true; } });
  const response = await worker.fetch(makePost({ image: validJpeg }), env, {});
  assert.equal(response.status, 401);
  assert.equal(aiCalled, false);
});

test("receipt endpoint accepts a valid image only after Access authentication", async () => {
  let aiCalled = false;
  const env = makeEnv({ onAiRun: () => { aiCalled = true; } });
  const response = await worker.fetch(makePost({ image: validJpeg }), env, accessContext());
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(aiCalled, true);
  assert.equal(payload.receipt.items.length, 1);
  assert.equal(payload.receipt.subtotal, 3.5);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
});

test("receipt endpoint rejects image data URLs whose bytes do not match their MIME type", async () => {
  let aiCalled = false;
  const env = makeEnv({ onAiRun: () => { aiCalled = true; } });
  const response = await worker.fetch(
    makePost({ image: "data:image/jpeg;base64,SGVsbG8=" }),
    env,
    accessContext()
  );
  assert.equal(response.status, 400);
  assert.equal(aiCalled, false);
});

test("oversized request bodies receive HTTP 413", async () => {
  const env = makeEnv();
  const request = makePost({ image: validJpeg }, { contentLength: 8 * 1024 * 1024 + 1 });
  const response = await worker.fetch(request, env, accessContext());
  assert.equal(response.status, 413);
});


test("incorrect shared access-code attempts still consume the IP rate limit", async () => {
  let limiterCalled = false;
  let aiCalled = false;
  const env = makeEnv({ onAiRun: () => { aiCalled = true; } });
  env.APP_PASSWORD = "correct-secret";
  env.RECEIPT_LIMITER = {
    limit: async () => {
      limiterCalled = true;
      return { success: true };
    }
  };
  const response = await worker.fetch(
    makePost({ image: validJpeg }, { accessCode: "wrong-secret" }),
    env,
    accessContext()
  );
  assert.equal(response.status, 401);
  assert.equal(limiterCalled, true);
  assert.equal(aiCalled, false);
});

test("unreasonably large AI monetary values are not returned as receipt items", async () => {
  const env = makeEnv({
    aiResult: {
      merchant: "Test",
      currency: "CAD",
      items: [{ name: "Impossible item", quantity: 1, unit_price: 1e100, total: 1e100 }],
      subtotal: 1e100,
      tax: 0,
      tip: 0,
      fees: 0,
      discounts: 0,
      total: 1e100,
      notes: []
    }
  });
  const response = await worker.fetch(makePost({ image: validJpeg }), env, accessContext());
  assert.equal(response.status, 422);
});
