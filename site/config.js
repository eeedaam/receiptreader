/*
 * The receipt API is routed through this website's own domain at /api/*.
 * Do not point this at the separate workers.dev hostname: same-origin requests
 * allow Cloudflare Access to use the browser's first-party sign-in session.
 */
window.RECEIPT_SPLITTER_CONFIG = {
  apiUrl: window.location.origin
};
