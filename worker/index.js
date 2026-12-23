const MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_CHARS = 7_500_000;
const MAX_RECEIPT_AMOUNT = 1_000_000;

const INSTRUCTIONS = `Read the receipt image and return ONLY one valid JSON object. Do not write a heading, introduction, explanation, Markdown, bullet list, or code fence. Your entire response must begin with { and end with }. If some fields are unknown, use null or an empty array; never switch to prose.

Use this exact shape:
{
  "merchant": string|null,
  "date": string|null,
  "currency": string|null,
  "items": [
    {"name": string, "quantity": integer, "unit_price": number|null, "total": number, "taxable": boolean|null}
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
- Read each printed product description and its price as a single horizontal row. Match a price to the description on the SAME baseline/row, not to the nearest description above or below. Do not shift prices by one row.
- Receipt descriptions are usually on the left and amounts in a right-aligned column. Keep tax flags separate from the price; use a visible flag to classify taxable only when its meaning is clear from the receipt.
- Each purchased product or service is one item. Do not treat subtotal, tax, tip, payment, card, change, or total lines as items.
- Quantity defaults to 1 if not printed and must be an integer from 1 to 100. unit_price is the per-unit amount; total is the positive extended line price BEFORE tax and discounts.
- IMPORTANT BUNDLE-PRICE RULE: A notation such as "2 @ 2/$8.50", "2 for $8.50", or "2/$8.50" means quantity=2 for a combined line total of $8.50. Return total=8.50 and unit_price=4.25. Do NOT interpret it as two units at $8.50 each. Only treat a price as per-unit when the receipt clearly says "each"/"ea." or the arithmetic confirms it.
- When a printed line total is visible, it is authoritative. Set unit_price = total / quantity, rounded to two decimals, so quantity × unit_price equals the printed line total.
- Set taxable=true when the receipt clearly marks the line as taxable; set taxable=false only when it clearly marks the line as tax-exempt/non-taxable. If per-item tax flags are missing/ambiguous but the printed HST total can be matched to 13% of a unique subset of visible item line totals (within $0.02), mark only those matching items taxable and mark the other items non-taxable. Do not infer taxability from product type alone. If it cannot be reconciled unambiguously, return taxable=null so the app defaults the Tax checkbox to checked.
- IMPORTANT: A printed amount with a trailing minus sign (for example 5.00-) or a leading minus sign is a CREDIT/REFUND/DISCOUNT, never a product price. Never attach that negative amount to the next product.
- A separate negative amount printed directly below a product, or a line such as "3 @ 3.00" followed by a 9.00- credit, is a discount for the preceding product/quantity unless the receipt clearly indicates otherwise. Add the absolute value to the top-level "discounts" total. Do not create a negative-priced product.
- Keep discounts separate from item prices. The "discounts" field must be a positive number representing the sum of visible discounts/credits. Keep tax, tip, and fees separate too.
- If a discount can be associated with a product, mention the association in notes (for example, "3.00 each discount applied to KS VIT C 500; total discount 9.00").
- Do not mistake a quantity/price annotation such as "3 @ 14.99" for a separate product. Use it to determine the preceding/associated product's quantity and unit price where the receipt layout makes that association clear.
- Use decimal currency values, not cents. Monetary values must be JSON numbers, never strings.
- Identify currency only when supported by a visible symbol/code or clear context; otherwise null.
- Use YYYY-MM-DD for unambiguous dates; otherwise preserve the printed date text.
- Add concise notes for blurry, ambiguous, or uncertain product/price associations. Do not guess a tip or tax rate.`;

function originAllowed(origin, env) {
  const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  // Credentialed browser requests must use an explicit origin, never "*".
  return Boolean(origin) && allowed.includes(origin);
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
  if (allowed) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Credentials", "true");
  }
  return headers;
}

function response(data, status, headers) {
  const h = new Headers(headers);
  h.set("Content-Type", "application/json; charset=utf-8");
  h.set("Cache-Control", "no-store");
  h.set("X-Content-Type-Options", "nosniff");
  h.set("X-Frame-Options", "DENY");
  h.set("Referrer-Policy", "no-referrer");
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
  if (declared > MAX_BODY_BYTES) {
    throw Object.assign(new Error("Upload too large. Use a smaller receipt image."), { status: 413 });
  }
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
        throw Object.assign(new Error("Upload too large. Use a smaller receipt image."), { status: 413 });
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

function validImageDataUrl(value) {
  if (typeof value !== "string" || value.length > MAX_IMAGE_CHARS) return false;
  const match = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(value);
  if (!match) return false;
  const mime = match[1].toLowerCase();
  const encoded = match[2];
  if (encoded.length % 4 !== 0) return false;

  let binary;
  try {
    binary = atob(encoded);
  } catch (_) {
    return false;
  }
  if (mime === "jpeg" || mime === "jpg") {
    return binary.length >= 3 &&
      binary.charCodeAt(0) === 0xff &&
      binary.charCodeAt(1) === 0xd8 &&
      binary.charCodeAt(2) === 0xff;
  }
  if (mime === "png") {
    return binary.length >= 8 &&
      binary.charCodeAt(0) === 0x89 &&
      binary.slice(1, 4) === "PNG" &&
      binary.charCodeAt(4) === 0x0d &&
      binary.charCodeAt(5) === 0x0a &&
      binary.charCodeAt(6) === 0x1a &&
      binary.charCodeAt(7) === 0x0a;
  }
  return binary.length >= 12 &&
    binary.slice(0, 4) === "RIFF" &&
    binary.slice(8, 12) === "WEBP";
}

function modelText(result) {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return String(result ?? "");

  // Workers AI can return either its native { response: "..." } shape
  // or an OpenAI-compatible chat-completion wrapper.
  if (typeof result.response === "string") return result.response;
  if (typeof result.result === "string") return result.result;
  if (typeof result.output === "string") return result.output;

  const choice = Array.isArray(result.choices) ? result.choices[0] : null;
  const message = choice?.message;
  if (typeof message?.content === "string") return message.content;
  if (Array.isArray(message?.content)) {
    const text = message.content
      .filter((part) => typeof part?.text === "string")
      .map((part) => part.text)
      .join("\n");
    if (text) return text;
  }
  if (typeof choice?.text === "string") return choice.text;

  // Some compatible responses place JSON in a function/tool call.
  const calls = message?.tool_calls ?? result.tool_calls;
  if (Array.isArray(calls)) {
    for (const call of calls) {
      const args = call?.function?.arguments ?? call?.arguments;
      if (typeof args === "string") return args;
      if (args && typeof args === "object") return JSON.stringify(args);
    }
  }

  if (result.response && typeof result.response === "object") return modelText(result.response);
  if (result.result && typeof result.result === "object") return modelText(result.result);
  return JSON.stringify(result);
}

function parseModelJson(value) {
  const fence = new RegExp(String.fromCharCode(96).repeat(3) + "(?:json)?", "gi");
  const cleaned = String(value || "").replace(fence, "").trim();
  try { return JSON.parse(cleaned); } catch (_) {}
  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try { return JSON.parse(cleaned.slice(first, last + 1)); } catch (_) {}
  }

  // Llama Vision sometimes ignores the JSON-only instruction and returns
  // a readable Markdown item list. Recover those line items instead of
  // discarding a successful visual extraction.
  const items = [];
  const lines = cleaned.split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/^\s*[*\-•]\s+(?:\*\*)?(.+?)(?:\*\*)?\s*:\s*(?:(\d+(?:\.\d+)?)\s*(?:units?|pcs?|pieces?|x)\s*,?\s*)?.*?([$€£]\s?[\d,]+\.\d{2})\s*$/i);
    if (!match) continue;
    const quantity = Math.max(1, Number(match[2] || 1));
    const total = Number(match[3].replace(/[^\d.]/g, ""));
    if (!Number.isFinite(total)) continue;
    items.push({
      name: match[1].replace(/^\*+|\*+$/g, "").trim(),
      quantity,
      unit_price: Math.round(total / quantity * 100) / 100,
      total: Math.round(total * 100) / 100
    });
  }
  if (items.length) {
    return {
      merchant: null, date: null, currency: null, items,
      subtotal: null, tax: null, tip: null, fees: null,
      discounts: null, total: null,
      notes: ["AI returned a Markdown item list; line items were recovered, but receipt totals were not reliably structured."]
    };
  }
  throw new Error("AI returned unreadable receipt data. Try a clearer, straighter photo.");
}
function money(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || Math.abs(n) > MAX_RECEIPT_AMOUNT) return null;
  const rounded = Math.round(n * 100) / 100;
  return Number.isFinite(rounded) ? rounded : null;
}

function normalize(parsed) {
  // Vision models sometimes wrap the requested object or use a different
  // common label for the line-item collection. Normalize those variations.
  let source = parsed;
  if (Array.isArray(source)) source = { items: source };
  if (source && typeof source === "object" && !Array.isArray(source)) {
    if (source.receipt && typeof source.receipt === "object") source = source.receipt;
    else if (source.data && typeof source.data === "object" && !Array.isArray(source.data)) source = source.data;
  }

  const itemKeys = ["items", "line_items", "lineItems", "products", "purchased_items", "purchasedItems", "order_items", "entries"];
  let rawItems = null;
  for (const key of itemKeys) {
    if (Array.isArray(source?.[key])) { rawItems = source[key]; break; }
    if (source?.[key] && typeof source[key] === "object") { rawItems = Object.values(source[key]); break; }
  }
  if (!rawItems) {
    const fields = source && typeof source === "object" ? Object.keys(source).slice(0, 16).join(", ") : typeof source;
    throw new Error("AI returned structured data without a line-item list. Response fields: " + (fields || "none"));
  }

  let detectedDiscounts = 0;
  const items = rawItems.filter((item) => item !== null && item !== undefined).slice(0, 120).flatMap((item) => {
    if (typeof item === "string") return [{ name: item.slice(0, 160), quantity: 1, unit_price: 0, total: 0 }];
    const nameValue = item.name ?? item.description ?? item.product ?? item.item ?? item.label ?? "Item";
    const q = Number(item.quantity ?? item.qty ?? item.count ?? 1);
    const quantity = Number.isFinite(q) && q > 0 ? Math.max(1, Math.min(Math.round(q), 100)) : 1;
    const rawLine = item.total ?? item.line_total ?? item.lineTotal ?? item.amount ?? item.extended_price;
    const line = money(rawLine);
    const rawUnit = item.unit_price ?? item.unitPrice ?? item.price_each ?? item.priceEach;
    const unit = money(rawUnit);
    const hasRawLine = rawLine !== null && rawLine !== undefined && rawLine !== "";
    const hasRawUnit = rawUnit !== null && rawUnit !== undefined && rawUnit !== "";
    // Do not turn implausibly large AI numbers into zero-priced line items.
    if ((hasRawLine && line === null && Number.isFinite(Number(rawLine))) ||
        (hasRawUnit && unit === null && Number.isFinite(Number(rawUnit)))) return [];

    // Negative line amounts are credits, not purchased items. Preserve them
    // in the receipt-level discount total instead of assigning them to a product.
    if ((line !== null && line < 0) || (unit !== null && unit < 0)) {
      const credit = Math.abs(line !== null && line < 0 ? line : unit * quantity);
      detectedDiscounts += credit;
      return [];
    }
    const safeUnit = line !== null
      ? Math.round(line / quantity * 100) / 100
      : (unit ?? money(item.price) ?? 0);
    return [{
      name: String(nameValue).trim().slice(0, 160) || "Item",
      quantity,
      unit_price: safeUnit,
      total: line ?? Math.round(safeUnit * quantity * 100) / 100,
      taxable: typeof item.taxable === "boolean" ? item.taxable : null
    }];
  });

  const sourceDiscounts = money(source.discounts ?? source.discount);
  return {
    merchant: source.merchant || source.store || source.business || null,
    date: source.date || source.transaction_date || source.transactionDate || null,
    currency: source.currency ? String(source.currency).toUpperCase().slice(0, 8) : null,
    items,
    subtotal: money(source.subtotal ?? source.sub_total ?? source.subTotal),
    tax: money(source.tax ?? source.sales_tax),
    tip: money(source.tip ?? source.gratuity),
    fees: money(source.fees ?? source.service_charge ?? source.serviceCharge),
    discounts: money(Math.max(sourceDiscounts || 0, detectedDiscounts)) || null,
    total: money(source.total ?? source.grand_total ?? source.grandTotal),
    notes: Array.isArray(source.notes) ? source.notes.map((n) => String(n).slice(0, 240)).slice(0, 12) : []
  };
}
async function accessEmail(ctx) {
  if (!ctx?.access || typeof ctx.access.getIdentity !== "function") return null;
  try {
    const identity = await ctx.access.getIdentity();
    const email = typeof identity?.email === "string" ? identity.email.trim().toLowerCase() : "";
    return email || null;
  } catch (_) {
    return null;
  }
}

export default {
  async fetch(request, env, ctx) {
    const headers = cors(request, env);
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: originAllowed(origin, env) ? 204 : 403, headers });
    }
    if (url.pathname === "/api/auth" && request.method === "GET") {
      const email = await accessEmail(ctx);
      if (!email) return response({ error: "Cloudflare Access sign-in is required before using receipt scanning." }, 401, headers);
      const destination = new URL("https://receipts.adamhare.ca/?access=verified");
      return new Response(null, {
        status: 303,
        headers: {
          "Location": destination.toString(),
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer"
        }
      });
    }
    if (url.pathname === "/api/whoami" && request.method === "GET") {
      const email = await accessEmail(ctx);
      if (!email) return response({ authenticated: false }, 401, headers);
      return response({ authenticated: true, email }, 200, headers);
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
    const signedInEmail = await accessEmail(ctx);
    if (!signedInEmail) {
      return response({ error: "Sign in with the button at the top of the page before scanning a receipt." }, 401, headers);
    }
    // Rate-limit before checking the optional shared code so incorrect guesses
    // consume the same per-IP budget as successful scans.
    if (env.RECEIPT_LIMITER) {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown-client";
      const limit = await env.RECEIPT_LIMITER.limit({ key: ip });
      if (!limit.success) return response({ error: "Too many scans in a short period. Wait a minute and try again." }, 429, headers);
    }
    if (env.APP_PASSWORD) {
      const supplied = request.headers.get("X-App-Password") || "";
      if (!safeEqual(supplied, env.APP_PASSWORD)) {
        return response({ error: "This app requires an access code. Add it in Settings and try again." }, 401, headers);
      }
    }

    try {
      const contentType = request.headers.get("Content-Type") || "";
      if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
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
      if (!validImageDataUrl(image)) {
        return response({ error: "Unsupported or invalid image. Use a valid JPG, PNG, or WebP image." }, 400, headers);
      }
      if (!env.AI) return response({ error: "Workers AI binding is missing. Check worker configuration." }, 503, headers);

      const section = body?.section && Number.isInteger(body.section.index) &&
        Number.isInteger(body.section.total) && body.section.index >= 1 &&
        body.section.total >= body.section.index && body.section.total <= 20
        ? body.section : null;
      const sectionGuidance = section
        ? `\n\nIMPORTANT: This is image section ${section.index} of ${section.total} from one longer receipt. Extract only the purchased line items visible in this section. Do not invent or repeat items from other sections. Report subtotal, tax, tip, fees, discounts, or total only if the corresponding clearly labeled amount is actually visible in this section; otherwise use null. The application combines the sections.`
        : "";
      const result = await env.AI.run(MODEL, {
        messages: [
          { role: "system", content: INSTRUCTIONS + sectionGuidance },
          { role: "user", content: "Extract the visible receipt contents using the required JSON structure. Return JSON only." }
        ],
        image,
        max_tokens: 2600,
        temperature: 0.1
      });
      const rawModelText = modelText(result);
      let parsedModelOutput;
      try {
        parsedModelOutput = parseModelJson(rawModelText);
      } catch (parseError) {
        const sectionLabel = section ? `section ${section.index}/${section.total}` : "the receipt";
        // Include a short, escaped excerpt so failures can be diagnosed from
        // the app without exposing the full model response or server secrets.
        const excerpt = String(rawModelText || "").replace(/\s+/g, " ").slice(0, 700);
        throw new Error(`AI response for ${sectionLabel} was not valid JSON. Model output begins: ${excerpt || "[empty response]"}`);
      }
      const receipt = normalize(parsedModelOutput);
      if (!receipt.items.length) {
        return response({ error: "No receipt line items detected. Try a closer photo with the full receipt visible." }, 422, headers);
      }
      return response({ receipt, model: MODEL }, 200, headers);
    } catch (error) {
      const message = String(error?.message || "Unknown error");
      if (error?.status === 413) return response({ error: message }, 413, headers);
      const licence = /license|licence|accept|forbidden|403|5035/i.test(message);
      return response({
        error: licence
          ? "Cloudflare may require you to accept Meta's Llama Vision licence once. Follow the one-time setup step in the README, then retry."
          : message.slice(0, 500)
      }, 500, headers);
    }
  }
};
