# Receipt Splitter

A small, standalone receipt scanner and itemized bill splitter.

- **Frontend:** plain HTML, CSS, and JavaScript, hosted on Cloudflare Pages at `https://receipts.adamhare.ca`.
- **Backend API:** a Cloudflare Worker on the custom domain `https://api.receipts.adamhare.ca`.
- **Receipt extraction:** Cloudflare Workers AI using `@cf/meta/llama-3.2-11b-vision-instruct`.
- **Storage:** receipt images and extracted receipt data are held in browser memory only. The Worker does not write them to storage.

## Project structure

```text
receipt-splitter/
├── site/
│   ├── index.html
│   ├── styles.css
│   ├── app.js
│   └── config.js                 # API hostname used by the frontend
├── worker/
│   ├── index.js                  # Cloudflare Worker API
│   └── wrangler.jsonc            # Workers AI and rate-limit bindings
├── package.json
└── README.md
```

## 1. Set up Cloudflare Workers AI

1. Create or sign in to a Cloudflare account.
2. Enable Workers AI for the account.
3. Accept Meta's Llama 3.2 Vision licence once. Cloudflare's current model tutorial documents this command:

   ```bash
   npm install --global cf
   cf auth login
   cf ai run @cf/meta/llama-3.2-11b-vision-instruct --body '{ "prompt": "agree" }'
   ```

   The `cf` command opens a browser for sign-in. The licence acceptance is a one-time account action. See [Cloudflare's Llama Vision tutorial](https://developers.cloudflare.com/workers-ai/guides/tutorials/llama-vision-tutorial/).

## 2. Configure the Worker

The frontend is served from `https://receipts.adamhare.ca`. Set the Worker’s `ALLOWED_ORIGINS` variable in `worker/wrangler.jsonc` to that exact website origin:

```jsonc
"ALLOWED_ORIGINS": "https://receipts.adamhare.ca"
```

Do not add the API hostname to this list. Browser requests originate from the website hostname, while the API is hosted separately.

The Worker also has a rate-limit binding configured for **8 receipt scans per minute per client IP, per Cloudflare location**. Cloudflare documents these limits as approximate and location-local, not a guaranteed global quota. The request limit is separate from Workers AI's daily free allocation. People sharing the same public IP may share this limit.

For a private group, you can additionally enable a shared access code. After the first Worker deployment, run:

```bash
npx wrangler secret put APP_PASSWORD --config worker/wrangler.jsonc
```

Enter a long, unique password when prompted, then share that code only with the people who should use the app. App users enter it using **Connection settings** in the page header. The value is sent in a request header over HTTPS and is kept only for the current browser tab. Leave the field blank and save to clear it. To disable this requirement, remove the secret with:

```bash
npx wrangler secret delete APP_PASSWORD --config worker/wrangler.jsonc
```

## 3. Deploy the Worker

This repository keeps the Worker source under `worker/`, while `package.json` is at the repository root. In the Cloudflare dashboard, open **Workers & Pages → receiptreader → Settings → Build** and use:

| Setting | Value |
|---|---|
| Root directory | `/` |
| Build command | Leave blank |
| Deploy command | `npx wrangler deploy --config worker/wrangler.jsonc` |

The explicit `--config` path is important because the Wrangler file is not in the repository root.

The Worker’s custom domain is:

```text
https://api.receipts.adamhare.ca
```

The custom domain is managed under **Workers & Pages → receiptreader → Domains**. Keep it attached to the `receiptreader` Worker. The Wrangler configuration sets `workers_dev` to `false`; use the custom domain rather than a `workers.dev` address.

After deployment, verify the Worker by opening:

```text
https://api.receipts.adamhare.ca/health
```

The expected response contains `"ok": true` and the model name.

For local development, run these commands from the repository root:

```bash
npm install
npx wrangler login
npx wrangler dev --config worker/wrangler.jsonc
```

**Note:** Workers AI has no local model simulator. Local Worker development still sends inference requests to Cloudflare and consumes the account's Workers AI allocation.

## 4. Connect the Cloudflare Pages frontend

The application uses two hostnames:

| Purpose | Hostname | Cloudflare service |
|---|---|---|
| Website | `receipts.adamhare.ca` | Cloudflare Pages project `receiptreader-site` |
| API | `api.receipts.adamhare.ca` | Cloudflare Worker `receiptreader` |

The API URL is set in `site/config.js`. The frontend sends requests to the API hostname and includes browser credentials so Cloudflare Access can identify the signed-in user.

The Worker’s CORS allowlist must contain the exact website origin, `https://receipts.adamhare.ca`. Credentialed CORS responses must return that specific origin and `Access-Control-Allow-Credentials: true`; do not use a wildcard origin with credentials.

Protect the Worker with Cloudflare Access. Configure Worker-level Access for **All traffic** and attach the policy containing only the exact approved email addresses. Use the login methods configured for the application, such as One-time PIN or passkeys. Do not leave a broad email-domain or Everyone policy attached. The Access application must include the `receiptreader` Worker destination. The Access CORS setting **Bypass OPTIONS requests to origin** should be enabled so browser preflight requests can reach the Worker.

The website remains on its Cloudflare Pages custom domain. The API remains on its separate Worker custom domain; no Pages path route is needed for the API.

## 5. Use the app

1. Open `https://receipts.adamhare.ca`.
2. Select **Sign in** and complete Cloudflare Access authentication using an allowlisted email address.
3. Upload a JPG, PNG, or WebP receipt photo, or use **Take photo** on a phone.
4. Select **Scan receipt with AI**.
5. Review the extracted merchant, date, item names, quantities, and prices. Correct anything the model misread.
6. Add the people in the group.
7. Tap names under each item to assign it to the people who shared it.
8. Check tax, tip, fees/discounts, and the final totals.
9. Copy the breakdown to send to the group.

The app uses CAD. The split is not considered complete while any item remains unassigned; the app displays a warning and the value of unassigned items.

## How the calculation works

- Each item's line total (`quantity × unit price`) is divided evenly among the people assigned to it.
- Tax, tip, and the net fees/discounts adjustment are allocated proportionally to each person's assigned item subtotal.
- Allocation uses integer cents and distributes remaining cents so the assigned shares add up exactly to the assigned amount.
- If one or more items have no assignees, the summary shows an unassigned warning. Assign every item before using the breakdown to settle up.

## Privacy and security notes

- Receipt images are prepared in the browser, preserving their readable width. Long, narrow receipts are automatically split into overlapping sections and sent to the Worker one at a time; short images are sent as a single section. Overlap helps keep item descriptions and prices together at crop boundaries, and matching items repeated across adjacent sections are deduplicated. Images and extracted data remain in browser memory only; image sections are sent to your Cloudflare Worker over HTTPS for AI processing.
- This project does not upload receipts to a database or object store and does not save receipt data to local storage. Refreshing or closing the page clears the in-memory receipt.
- The image is processed by Cloudflare Workers AI. This is not on-device AI. Cloudflare's model listing marks the selected Llama Vision model as **zero data retention**, but review Cloudflare's [Workers AI data usage documentation](https://developers.cloudflare.com/workers-ai/platform/data-usage/) and the model licence before sending sensitive receipts.
- The Worker restricts browser origins using the exact `ALLOWED_ORIGINS` allowlist (do not use `*`), validates image data and request size, bounds model-returned monetary values, and applies a basic per-IP rate limit. The browser rejects decoded images above 40 megapixels before cropping. The Worker also requires a verified Cloudflare Access identity (`ctx.access.getIdentity()`) before processing a receipt. CORS is not authentication; the Worker performs its own Access identity check before calling Workers AI.
- Cloudflare Pages serves the frontend with a Content Security Policy and standard browser security headers from `site/_headers`.
- Never put a Cloudflare API token or other secret in `site/`. The frontend is public by design.

## Free-tier note

Cloudflare's published Workers AI pricing currently includes **10,000 Neurons per day** at no charge on Workers Free. The daily allowance is shared across the account and model cost per scan varies. If the allocation or a model-specific limit is reached, scanning may fail until usage resets or account settings change. Verify current details in [Cloudflare Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/).

The chosen Llama 3.2 Vision model is prompted to return JSON, but the model can still misread blurry, angled, faded, or complex receipts. Treat extraction as a draft and verify it before settling a bill.

## Troubleshooting

- **“Origin is not allowed” / browser network error:** check that `ALLOWED_ORIGINS` is exactly `https://receipts.adamhare.ca` (including `https://`, without a path or trailing slash), then redeploy the Worker.
- **API URL missing:** check that `site/config.js` points to `https://api.receipts.adamhare.ca`.
- **Cloudflare Access login problem:** check the Worker-level Access application, its allow policy, and its Worker destination.
- **Model licence error:** run the one-time Meta licence acceptance command in section 1.
- **No items detected:** take a brighter, sharper, straight-on picture with the entire receipt visible; crop out the table/background if needed.
- **Quota or model error:** check Workers AI usage and the current model availability in your Cloudflare dashboard.

## License

The project code is provided under the MIT License. The AI model remains subject to Meta's licence and Cloudflare's platform terms.
