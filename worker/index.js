const MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_CHARS = 7_500_000;

const INSTRUCTIONS = `Read the receipt image and return ONLY valid JSON. Do not use markdown or explanatory prose.

Use this exact shape:
{
  "merchant": string|null,
  "date": string|null,
  "currency": string|null,
  "items": [
    {"name": string, "quantity": number, "unit_price": number|null, "total": number}
  ],
  "subtotal": number|null,
  "tax": number|null,
  "tip": number|null,
  "fees": number|null,
  "discounts": number|null,
  "total": number|null,
  "notes": string[]
}

Rules:
- Extract only values visible in the receipt; never invent missing values. Use null for unknown totals.
- Each purchased product or service is one item. Do not treat subtotal, tax, tip, payment, card, change, or total lines as items.
- Quantity defaults to 1 if not printed. unit_price is per unit; total is the extended item price.
- Use decimal currency values, not cents. Monetary values must be JSON numbers, never strings.
- Keep tax, tip, fees, and discounts separate from item line totals.
- Identify currency only when supported by a visible symbol/code or clear context; otherwise null.
- Use YYYY-MM-DD for unambiguous dates; otherwise preserve the printed date text.
- Add concise notes for blurry or ambiguous text. Do not guess a tip or tax rate.`;

function originAllowed(origin, env) {
  const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return allowed.includes("*") || allowed.includes(origin);
}

function cors(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = originAllowed(origin, env);
  const headers = new Headers({
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-App-Password",
    "Access-Control-Max-Age": "86400"
  });
  if (allowed) headers.set("Access-Control-Allow-Origin", originAllowed("*", env) ? "*" : origin);
  return headers;
}

function response(data, status, headers) {
  const h = new Headers(headers);
  h.set("Content-Type", "application/json; charset=utf-8");
  h.set("Cache-Control", "no-store");
  h.set("X-Content-Type-Options", "nosniff");
  return new Response(JSON.stringify(data), { status, headers: h });
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

async function readLimited(request) {
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > MAX_BODY_BYTES) throw new Error("Upload too large. Use a smaller receipt image.");
  if (!request.body) throw new Error("Request body is empty.");
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new Error("Upload too large. Use a smaller receipt image.");
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

function modelText(result) {
  if (typeof result === "string") return result;
  if (typeof result?.response === "string") return result.response;
  if (typeof result?.result === "string") return result.result;
  if (typeof result?.output === "string") return result.output;
  return JSON.stringify(result);
}

function parseModelJson(value) {
  const cleaned = value.replace(/```(?:json)?/gi, "").trim();
  try { return JSON.parse(cleaned); } catch (_) {}
  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try { return JSON.parse(cleaned.slice(first, last + 1)); } catch (_) {}
  }
  throw new Error("AI returned unreadable receipt data. Try a clearer, straighter photo.");
}

function money(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function normalize(parsed) {
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.items)) {
    throw new Error("AI did not return a usable item list. Try again with a clearer image.");
  }
  const items = parsed.items.filter((item) => item && String(item.name || "").trim()).slice(0, 120).map((item) => {
    const q = Number(item.quantity);
    const quantity = Number.isFinite(q) && q > 0 ? Math.min(q, 999) : 1;
    const line = money(item.total) ?? money(item.unit_price) ?? 0;
    const unit = money(item.unit_price) ?? Math.round(line / quantity * 100) / 100;
    return { name: String(item.name).trim().slice(0, 160), quantity, unit_price: unit, total: line };
  });
  return {
    merchant: parsed.merchant ? String(parsed.merchant).slice(0, 160) : null,
    date: parsed.date ? String(parsed.date).slice(0, 40) : null,
    currency: parsed.currency ? String(parsed.currency).toUpperCase().slice(0, 8) : null,
    items,
    subtotal: money(parsed.subtotal),
    tax: money(parsed.tax),
    tip: money(parsed.tip),
    fees: money(parsed.fees),
    discounts: money(parsed.discounts),
    total: money(parsed.total),
    notes: Array.isArray(parsed.notes) ? parsed.notes.map((n) => String(n).slice(0, 240)).slice(0, 12) : []
  };
}

export default {
  async fetch(request, env) {
    const headers = cors(request, env);
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: originAllowed(origin, env) ? 204 : 403, headers });
    }
    if (url.pathname === "/health" && request.method === "GET") {
      return response({ ok: true, model: MODEL }, 200, headers);
    }
    if (url.pathname !== "/api/receipt" || request.method !== "POST") {
      return response({ error: "Not found. Send POST /api/receipt." }, 404, headers);
    }
    if (!originAllowed(origin, env)) {
      return response({ error: "Website origin is not allowed. Update ALLOWED_ORIGINS in the Worker configuration." }, 403, headers);
    }
    if (env.APP_PASSWORD) {
      const supplied = request.headers.get("X-App-Password") || "";
      if (!safeEqual(supplied, env.APP_PASSWORD)) {
        return response({ error: "This app requires an access code. Add it in Settings and try again." }, 401, headers);
      }
    }
    if (env.RECEIPT_LIMITER) {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown-client";
      const limit = await env.RECEIPT_LIMITER.limit({ key: ip });
      if (!limit.success) return response({ error: "Too many scans in a short period. Wait a minute and try again." }, 429, headers);
    }

    try {
      if (!(request.headers.get("Content-Type") || "").toLowerCase().includes("application/json")) {
        return response({ error: "Send JSON containing an image data URL." }, 415, headers);
      }
      let body;
      try { body = JSON.parse(await readLimited(request)); }
      catch (error) {
        if (error instanceof SyntaxError) return response({ error: "Request body is not valid JSON." }, 400, headers);
        throw error;
      }
      const image = body?.image;
      if (typeof image !== "string" || image.length > MAX_IMAGE_CHARS) {
        return response({ error: "No image was provided, or the image is too large." }, 400, headers);
      }
      if (!/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=\r\n]+$/i.test(image)) {
        return response({ error: "Unsupported image format. Use JPG, PNG, or WebP." }, 400, headers);
      }
      if (!env.AI) return response({ error: "Workers AI binding is missing. Check worker configuration." }, 503, headers);

      const result = await env.AI.run(MODEL, {
        messages: [
          { role: "system", content: INSTRUCTIONS },
          { role: "user", content: "Extract the receipt contents using the required JSON structure. Return JSON only." }
        ],
        image,
        max_tokens: 1800,
        temperature: 0.1
      });
      const receipt = normalize(parseModelJson(modelText(result)));
      if (!receipt.items.length) {
        return response({ error: "No receipt line items detected. Try a closer photo with the full receipt visible." }, 422, headers);
      }
      return response({ receipt, model: MODEL }, 200, headers);
    } catch (error) {
      const message = String(error?.message || "Unknown error");
      const licence = /license|licence|accept|forbidden|403|5035/i.test(message);
      return response({
        error: licence
          ? "Cloudflare may require you to accept Meta's Llama Vision licence once. Follow the one-time setup step in the README, then retry."
          : message.slice(0, 500)
      }, 500, headers);
    }
  }
};
