# Receipt Splitter

A small, standalone receipt scanner and itemized bill splitter.

- **Frontend:** plain HTML, CSS, and JavaScript, hosted on GitHub Pages.
- **Receipt extraction:** Cloudflare Workers AI using `@cf/meta/llama-3.2-11b-vision-instruct`.
- **Backend:** one Cloudflare Worker; no database, file bucket, user account, framework, or build step.
- **Splitting:** assign items to one or more people; item prices are split equally among selected people. Tax, tip, and fees/discounts are distributed proportionally by each person's item share, with cent-level rounding reconciliation.
- **Storage:** receipt images and extracted receipt data are held in browser memory only. The Worker does not write them to storage. The Worker URL setting is saved in browser local storage.

## Project structure

```text
receipt-splitter/
├── .github/workflows/pages.yml   # Deploys only /site to GitHub Pages
├── site/
│   ├── index.html
│   ├── styles.css
│   ├── app.js
│   └── config.js                 # Worker URL for the website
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

Edit `worker/wrangler.jsonc` and replace:

```jsonc
"ALLOWED_ORIGINS": "https://YOUR-GITHUB-USERNAME.github.io"
```

with the origin for your GitHub Pages site. For a project page such as `https://myname.github.io/receipt-splitter/`, the origin is just `https://myname.github.io` (do not add the repository path). You can add multiple origins separated by commas, for example:

```jsonc
"ALLOWED_ORIGINS": "https://myname.github.io,http://localhost:5500"
```

The Worker also has a rate-limit binding configured for **8 receipt scans per minute per client IP, per Cloudflare location**. Cloudflare documents these limits as approximate and location-local, not a guaranteed global quota. The request limit is separate from Workers AI's daily free allocation. People sharing the same public IP may share this limit.

For a private group, you can additionally enable a shared access code. After the first Worker deployment, run:

```bash
npx wrangler secret put APP_PASSWORD --config worker/wrangler.jsonc
```

Enter a long, unique password when prompted, then share that code only with the people who should use the app. App users enter it once per browser session under the gear icon → **Connection settings**. The value is sent in a request header over HTTPS and is not saved in the site's source code. To disable this requirement, remove the secret with `npx wrangler secret delete APP_PASSWORD --config worker/wrangler.jsonc`.

## 3. Deploy the Worker from Cloudflare Workers Builds

This repository keeps the Worker source under `worker/`, while `package.json` is at the repository root. In your Cloudflare dashboard, open **Workers & Pages → receiptreader → Settings → Build** and use:

| Setting | Value |
|---|---|
| Root directory | `/` |
| Build command | Leave blank |
| Deploy command | `npx wrangler deploy --config worker/wrangler.jsonc` |

Save the settings and retry the build. The explicit `--config` path is important: the Wrangler file is not in the repository root. Cloudflare's default `npx wrangler deploy` would not select this nested configuration.

The Worker name shown in the Cloudflare dashboard should be `receiptreader`. The deployed URL for this setup is:

```text
https://receiptreader.hi-my-name-is-adam1.workers.dev
```

After deployment, verify that the Worker responds by opening:

```text
https://receiptreader.hi-my-name-is-adam1.workers.dev/health
```

The expected response contains `"ok": true` and the model name.

Alternatively, for local development or a manual CLI deployment, run these commands from the repository root:

```bash
npm install
npx wrangler login
npx wrangler deploy --config worker/wrangler.jsonc
```

For local development, run:

```bash
npx wrangler dev --config worker/wrangler.jsonc
```

**Note:** Workers AI has no local model simulator. Local Worker development still sends inference requests to Cloudflare and consumes the account's Workers AI allocation.

## 4. Connect the Cloudflare Pages frontend

The frontend uses the website's own origin as its API base URL. The Worker route in `worker/wrangler.jsonc` maps:

```text
https://receipts.adamhare.ca/api/*
```

to the `receiptreader` Worker. Cloudflare Pages continues serving the rest of the website. Keeping the browser and API on the same origin lets the browser send the Cloudflare Access session cookie without cross-origin CORS preflight requests.

Deploy the `site/` directory through the Cloudflare Pages project and deploy the Worker using the Cloudflare Workers Build settings in section 3. Do not change the API back to the separate `workers.dev` hostname in `site/config.js`.

## 5. Use the app

1. Open `https://receipts.adamhare.ca`.
2. Upload a JPG, PNG, or WebP receipt photo, or use **Take photo** on a phone.
3. Select **Scan receipt with AI**.
4. Review the extracted merchant, date, item names, quantities, and prices. Correct anything the model misread.
5. Add the people in the group.
6. Tap names under each item to assign it to the people who shared it.
7. Check tax, tip, fees/discounts, and the final totals.
8. Copy the breakdown to send to the group.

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
- The Worker restricts browser origins using `ALLOWED_ORIGINS`, validates image data and request size, and applies a basic per-IP rate limit. It also requires a verified Cloudflare Access identity (`ctx.access.getIdentity()`) before processing a receipt. Configure Worker-level Access for **All traffic** and attach the reusable allow policy containing only the exact approved email addresses. Use One-time PIN as the login method. Do not leave a broad email-domain or Everyone policy attached. CORS is not authentication; the Worker performs its own Access identity check before calling Workers AI.
- Never put a Cloudflare API token or other secret in `site/`. The frontend is public by design.

## Free-tier note

Cloudflare's published Workers AI pricing currently includes **10,000 Neurons per day** at no charge on Workers Free. The daily allowance is shared across the account and model cost per scan varies. If the allocation or a model-specific limit is reached, scanning may fail until usage resets or account settings change. Verify current details in [Cloudflare Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/).

The chosen Llama 3.2 Vision model is prompted to return JSON, but the model can still misread blurry, angled, faded, or complex receipts. Treat extraction as a draft and verify it before settling a bill.

## Troubleshooting

- **“Origin is not allowed” / browser network error:** check that `ALLOWED_ORIGINS` matches the exact website origin, including `https://`, but without a path or trailing slash. Redeploy the Worker after editing it.
- **Worker URL missing:** set it in `site/config.js` and push the change, or use the gear button in the app to save it in the current browser.
- **Model licence error:** run the one-time Meta licence acceptance command in section 1.
- **No items detected:** take a brighter, sharper, straight-on picture with the entire receipt visible; crop out the table/background if needed.
- **Quota or model error:** check Workers AI usage and the current model availability in your Cloudflare dashboard.

## License

The project code is provided under the MIT License. The AI model remains subject to Meta's licence and Cloudflare's platform terms.
