/*
 * The receipt API is hosted on a separate Worker custom domain.
 * Browser requests include the Cloudflare Access session cookie.
 */
window.RECEIPT_SPLITTER_CONFIG = {
  apiUrl: "https://api.receipts.adamhare.ca"
};
