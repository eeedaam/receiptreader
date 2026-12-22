(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  // The API has its own hostname so Cloudflare Access can protect it independently of Pages.
  localStorage.removeItem("receiptSplitterApiUrl");
  const state = {
    apiUrl: window.RECEIPT_SPLITTER_CONFIG?.apiUrl || "https://api.receipts.adamhare.ca",
    accessCode: sessionStorage.getItem("receiptSplitterAccessCode") || "",
    images: [], previewUrl: null, merchant: "", date: "", currency: "CAD",
    people: ["You"], items: [], tax: 0, tip: 0, adjustment: 0,
    extractedSubtotal: null, extractedTotal: null, notes: []
  };
  const supportedCurrencies = ["CAD"];
  const roundMoney = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const toCents = (n) => Math.round(roundMoney(n) * 100);
  const itemTotal = (item) => roundMoney(item.quantity * item.unitPrice);
  const subtotal = () => roundMoney(state.items.reduce((sum, item) => sum + itemTotal(item), 0));
  const total = () => roundMoney(subtotal() + state.tax + state.tip + state.adjustment);
  const money = (n) => new Intl.NumberFormat(undefined, { style: "currency", currency: state.currency }).format(roundMoney(n));
  const symbol = () => new Intl.NumberFormat(undefined, { style: "currency", currency: state.currency }).formatToParts(0).find((p) => p.type === "currency")?.value || "$";
  const newId = () => Math.random().toString(36).slice(2);
  let toastTimer;
  let cameraStream = null;
  let receiptSnapshot = null;

  function toast(message) {
    $("toast").textContent = message;
    $("toast").classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $("toast").classList.remove("show"), 2600);
  }
  function status(message, kind = "") {
    $("scanStatus").textContent = message;
    $("scanStatus").className = ("scan-status " + kind).trim();
  }
  async function refreshAccessStatus() {
    const statusNode = $("accessStatus");
    const signInLink = $("accessSignInLink");
    if (!statusNode || !signInLink) return false;
    try {
      const apiBase = endpoint();
      if (!apiBase) throw new Error("API URL is not configured");
      const result = await fetch(apiBase + "/api/whoami", {
        credentials: "include",
        headers: { "Accept": "application/json" }
      });
      if (!result.ok || result.redirected) throw new Error("Not signed in");
      const identity = await result.json();
      if (!identity.authenticated || !identity.email) throw new Error("Not signed in");
      statusNode.textContent = "Signed in as " + identity.email;
      signInLink.hidden = true;
      return true;
    } catch (_) {
      statusNode.textContent = "Sign in to use AI receipt scanning";
      signInLink.hidden = false;
      signInLink.target = "_blank";
      signInLink.rel = "noopener noreferrer";
      signInLink.href = endpoint() + "/api/auth";
      return false;
    }
  }

  function promptForSignIn() {
    const signInUrl = endpoint() + "/api/auth";
    const topLink = $("accessSignInLink");
    topLink.href = signInUrl;
    topLink.target = "_blank";
    topLink.rel = "noopener noreferrer";
    topLink.hidden = false;
    $("accessStatus").textContent = "Sign in required";
    const message = $("scanStatus");
    message.replaceChildren(document.createTextNode("Sign in to scan this receipt. "));
    const link = node("a", "scan-sign-in-link", "Sign in");
    link.href = signInUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    message.append(link, document.createTextNode(" in the new tab, then return here and scan again."));
    message.className = "scan-status error";
  }
  function endpoint() {
    try {
      const url = new URL(state.apiUrl);
      return /^https?:$/.test(url.protocol) ? url.href.replace(/\/$/, "") : "";
    } catch (_) { return ""; }
  }
  function setCurrency(value) {
    state.currency = supportedCurrencies.includes(value) ? value : "CAD";
    const currencyControl = $("currencySelect");
    if (currencyControl) currencyControl.value = state.currency;
    ["currencySymbol", "currencySymbolTip", "currencySymbolAdj"].forEach((id) => $(id).textContent = symbol());
  }
  function addItem(data = {}) {
    state.items.push({
      id: newId(),
      name: String(data.name || "New item").slice(0, 160),
      quantity: Math.max(0.01, Number(data.quantity) || 1),
      unitPrice: Math.max(0, roundMoney(data.unitPrice)),
      assignees: Array.isArray(data.assignees) ? data.assignees.filter((p) => state.people.includes(p)) : [state.people[0]]
    });
  }
  function showEditor() {
    $("emptyState").classList.add("hidden");
    $("receiptEditor").classList.remove("hidden");
    $("peopleSection").classList.remove("hidden");
    $("summarySection").classList.remove("hidden");
    renderAll();
  }
  function resetReceipt() {
    state.merchant = ""; state.date = ""; state.items = [];
    state.tax = 0; state.tip = 0; state.adjustment = 0;
    state.extractedSubtotal = null; state.extractedTotal = null; state.notes = [];
    setCurrency("CAD");
  }

  function hasReceiptData() {
    return state.images.length > 0 || !$("receiptEditor").classList.contains("hidden") ||
      Boolean(state.merchant || state.date || state.items.length || state.tax || state.tip || state.adjustment);
  }

  function updateReceiptNavigation() {
    $("newReceiptButton").classList.toggle("hidden", !hasReceiptData());
    $("backReceiptButton").classList.toggle("hidden", !receiptSnapshot);
  }

  function captureReceiptSnapshot() {
    return {
      images: [...state.images],
      previewUrl: state.previewUrl,
      merchant: state.merchant,
      date: state.date,
      currency: state.currency,
      people: [...state.people],
      items: state.items.map((item) => ({ ...item, assignees: [...item.assignees] })),
      tax: state.tax,
      tip: state.tip,
      adjustment: state.adjustment,
      extractedSubtotal: state.extractedSubtotal,
      extractedTotal: state.extractedTotal,
      notes: [...state.notes],
      fileName: $("fileName").textContent,
      fileSize: $("fileSize").textContent,
      editorVisible: !$("receiptEditor").classList.contains("hidden"),
      scanStatus: $("scanStatus").textContent,
      scanStatusKind: $("scanStatus").className.replace(/^scan-status\s*/, "")
    };
  }

  function startNewReceipt() {
    if (!hasReceiptData()) return;
    if (receiptSnapshot?.previewUrl && receiptSnapshot.previewUrl !== state.previewUrl) {
      URL.revokeObjectURL(receiptSnapshot.previewUrl);
    }
    receiptSnapshot = captureReceiptSnapshot();
    // Keep the previous preview URL alive so Back can restore the exact receipt.
    state.images = [];
    state.previewUrl = null;
    resetReceipt();
    $("fileName").textContent = "";
    $("fileSize").textContent = "";
    $("imagePreview").removeAttribute("src");
    $("imagePreviewWrap").classList.add("hidden");
    $("fileInput").value = "";
    $("scanButton").disabled = true;
    $("receiptEditor").classList.add("hidden");
    $("emptyState").classList.remove("hidden");
    $("peopleSection").classList.add("hidden");
    $("summarySection").classList.add("hidden");
    renderAll();
    status("Upload a new receipt or start with a blank receipt.");
    updateReceiptNavigation();
  }

  function restorePreviousReceipt() {
    if (!receiptSnapshot) return;
    const snapshot = receiptSnapshot;
    receiptSnapshot = null;
    if (state.previewUrl && state.previewUrl !== snapshot.previewUrl) URL.revokeObjectURL(state.previewUrl);
    state.images = [...snapshot.images];
    state.previewUrl = snapshot.previewUrl;
    state.merchant = snapshot.merchant;
    state.date = snapshot.date;
    state.currency = snapshot.currency;
    state.people = [...snapshot.people];
    state.items = snapshot.items.map((item) => ({ ...item, assignees: [...item.assignees] }));
    state.tax = snapshot.tax;
    state.tip = snapshot.tip;
    state.adjustment = snapshot.adjustment;
    state.extractedSubtotal = snapshot.extractedSubtotal;
    state.extractedTotal = snapshot.extractedTotal;
    state.notes = [...snapshot.notes];
    $("fileName").textContent = snapshot.fileName;
    $("fileSize").textContent = snapshot.fileSize;
    $("fileInput").value = "";
    if (state.previewUrl) {
      $("imagePreview").src = state.previewUrl;
      $("imagePreviewWrap").classList.remove("hidden");
    } else {
      $("imagePreview").removeAttribute("src");
      $("imagePreviewWrap").classList.add("hidden");
    }
    $("scanButton").disabled = !state.images.length;
    if (snapshot.editorVisible) showEditor();
    else {
      $("receiptEditor").classList.add("hidden");
      $("emptyState").classList.remove("hidden");
      $("peopleSection").classList.add("hidden");
      $("summarySection").classList.add("hidden");
      renderAll();
    }
    status(snapshot.scanStatus, snapshot.scanStatusKind);
    updateReceiptNavigation();
  }

  async function openCamera() {
    if (!navigator.mediaDevices?.getUserMedia) {
      toast("Live camera capture is not supported here. Use Choose File instead.");
      return;
    }
    try {
      cameraStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false
      });
      $("cameraVideo").srcObject = cameraStream;
      $("cameraModal").classList.remove("hidden");
      await $("cameraVideo").play().catch(() => {});
    } catch (error) {
      closeCamera();
      toast(error.name === "NotAllowedError"
        ? "Allow camera access in your browser to take a photo."
        : "Could not open the camera. Use Choose File instead.");
    }
  }

  function closeCamera() {
    if (cameraStream) cameraStream.getTracks().forEach((track) => track.stop());
    cameraStream = null;
    $("cameraVideo").srcObject = null;
    $("cameraModal").classList.add("hidden");
  }

  async function capturePhoto() {
    const video = $("cameraVideo");
    if (!video.videoWidth || !video.videoHeight) {
      toast("The camera is not ready yet. Try again in a moment.");
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const context = canvas.getContext("2d");
    if (!context) {
      toast("Could not capture the photo. Try Choose File instead.");
      return;
    }
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
    if (!blob) {
      toast("Could not capture the photo. Try again.");
      return;
    }
    const file = new File([blob], "receipt-camera.jpg", { type: "image/jpeg" });
    closeCamera();
    await chooseFile(file);
  }
  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }
  function renderPeople() {
    const list = $("peopleList");
    list.replaceChildren();
    state.people.forEach((person) => {
      const pill = node("span", "person-pill");
      pill.append(node("span", "", person));
      const remove = node("button", "", "×");
      remove.type = "button";
      remove.setAttribute("aria-label", "Remove " + person);
      remove.addEventListener("click", () => {
        if (state.people.length <= 1) return toast("Keep at least one person in the split.");
        state.people = state.people.filter((p) => p !== person);
        state.items.forEach((item) => item.assignees = item.assignees.filter((p) => p !== person));
        renderAll();
      });
      pill.append(remove);
      list.append(pill);
    });
  }
  function renderItems() {
    const list = $("itemsList");
    list.replaceChildren();
    state.items.forEach((item) => {
      const row = node("div", "item-row");
      const main = node("div", "item-main");
      const name = node("input", "item-name");
      name.value = item.name;
      name.maxLength = 160;
      name.setAttribute("aria-label", "Item name");
      name.addEventListener("change", () => { item.name = name.value.trim() || "Unnamed item"; renderSummary(); });
      const chips = node("div", "assignments");
      state.people.forEach((person) => {
        const chip = node("button", "assignee-chip" + (item.assignees.includes(person) ? " selected" : ""), person);
        chip.type = "button";
        chip.setAttribute("aria-pressed", String(item.assignees.includes(person)));
        chip.addEventListener("click", () => {
          item.assignees = item.assignees.includes(person)
            ? item.assignees.filter((p) => p !== person) : [...item.assignees, person];
          renderItems(); renderSummary();
        });
        chips.append(chip);
      });
      main.append(name, chips, node("div", "assign-hint", item.assignees.length ? "Shared by selected people" : "Not assigned yet"));
      const qty = node("input", "item-qty");
      qty.type = "number"; qty.min = "0.01"; qty.step = "0.01"; qty.value = String(item.quantity);
      qty.setAttribute("aria-label", "Quantity");
      qty.addEventListener("change", () => {
        const v = Number(qty.value);
        if (!Number.isFinite(v) || v <= 0) { qty.value = item.quantity; return; }
        item.quantity = Math.min(v, 999); renderTotals(); renderSummary();
      });
      const price = node("input", "item-price");
      price.type = "number"; price.min = "0"; price.step = "0.01"; price.value = item.unitPrice.toFixed(2);
      price.setAttribute("aria-label", "Unit price");
      price.addEventListener("change", () => {
        const v = Number(price.value);
        if (!Number.isFinite(v) || v < 0) { price.value = item.unitPrice.toFixed(2); return; }
        item.unitPrice = roundMoney(Math.min(v, 999999)); renderTotals(); renderSummary();
      });
      const remove = node("button", "delete-item", "×");
      remove.type = "button"; remove.title = "Remove item";
      remove.addEventListener("click", () => { state.items = state.items.filter((x) => x.id !== item.id); renderAll(); });
      row.append(main, qty, price, remove);
      list.append(row);
    });
  }
  function allocate(totalCents, weights) {
    const sum = weights.reduce((a, b) => a + Math.max(0, b), 0);
    const actual = sum > 0 ? weights.map((w) => Math.max(0, w)) : weights.map(() => 1);
    const denominator = sum > 0 ? sum : weights.length;
    const sign = totalCents < 0 ? -1 : 1;
    const abs = Math.abs(totalCents);
    const base = actual.map((w) => Math.floor(abs * w / denominator));
    let left = abs - base.reduce((a, b) => a + b, 0);
    const order = actual.map((w, i) => ({ i, r: abs * w / denominator - base[i] })).sort((a, b) => b.r - a.r);
    for (let i = 0; i < left; i++) base[order[i % order.length].i]++;
    return base.map((v) => v * sign);
  }
  function calculate() {
    const shares = state.people.map(() => 0);
    const unassigned = [];
    let unassignedCents = 0;
    state.items.forEach((item) => {
      const amount = toCents(itemTotal(item));
      const indices = state.people.map((p, i) => item.assignees.includes(p) ? i : -1).filter((i) => i >= 0);
      if (!indices.length) { unassigned.push(item.name); unassignedCents += amount; return; }
      const portions = allocate(amount, indices.map(() => 1));
      indices.forEach((index, j) => shares[index] += portions[j]);
    });
    const extras = allocate(toCents(state.tax + state.tip + state.adjustment), shares);
    const cards = state.people.map((name, i) => ({ name, item: shares[i], extra: extras[i], amount: shares[i] + extras[i] }));
    return { cards, unassigned, unassignedCents, assigned: cards.reduce((s, c) => s + c.amount, 0) };
  }
  function renderTotals() {
    $("itemsSubtotal").textContent = money(subtotal());
    $("taxInput").value = state.tax.toFixed(2);
    $("tipInput").value = state.tip.toFixed(2);
    $("adjustmentInput").value = state.adjustment.toFixed(2);
    $("grandTotal").textContent = money(total());
    const messages = [...state.notes];
    if (state.extractedSubtotal !== null && Math.abs(subtotal() - state.extractedSubtotal) > 0.02) {
      messages.push("Edited item subtotal differs from the amount extracted from the receipt. Check quantities and prices.");
    }
    $("receiptNote").textContent = messages.join(" ");
    $("receiptNote").classList.toggle("hidden", !messages.length);
  }
  function renderSummary() {
    const result = calculate();
    const container = $("summaryCards");
    container.replaceChildren();
    result.cards.forEach((card) => {
      const tile = node("div", "person-summary");
      const head = node("div", "person-summary-head");
      head.append(node("span", "avatar", (card.name.trim()[0] || "?").toUpperCase()));
      const identity = node("div");
      identity.append(node("div", "person-summary-name", card.name), node("small", "", "Amount to pay"));
      head.append(identity);
      tile.append(head, node("div", "share-amount", money(card.amount / 100)));
      const detail = node("div", "share-detail");
      detail.append(node("span", "", "Items + tax / tip / fees"), node("span", "", money(card.extra / 100)));
      tile.append(detail);
      container.append(tile);
    });
    const warning = $("unassignedWarning");
    if (result.unassigned.length) {
      warning.textContent = result.unassigned.length + " item(s) are not assigned: " + result.unassigned.slice(0, 4).join(", ") +
        ". Assign all items before settling. Unassigned value: " + money(result.unassignedCents / 100) + ".";
      warning.classList.remove("hidden");
    } else warning.classList.add("hidden");
    $("splitTotalLabel").textContent = money(result.assigned / 100);
  }
  function renderAll() {
    $("merchantInput").value = state.merchant;
    $("dateInput").value = state.date;
    setCurrency(state.currency);
    renderPeople(); renderItems(); renderTotals(); renderSummary();
    updateReceiptNavigation();
  }
  function updateCharge(id, key) {
    const v = Number($(id).value);
    if (!Number.isFinite(v)) return;
    state[key] = roundMoney(Math.max(key === "adjustment" ? -999999 : 0, Math.min(v, 999999)));
    renderTotals(); renderSummary();
  }
  async function makeImageSections(file) {
    if (!file || !["image/jpeg", "image/png", "image/webp"].includes(file.type)) throw new Error("Use a JPG, PNG, or WebP image.");
    if (file.size > 10 * 1024 * 1024) throw new Error("Image must be smaller than 10 MB.");
    const bitmap = await createImageBitmap(file);
    try {
      // Preserve receipt text: limit width, not the long dimension.
      const scale = Math.min(1, 1600 / bitmap.width);
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const looksLikeLongReceipt = height > 900 && height / width > 2;
      // Split long receipts into four quarters. Each crop extends 50 px
      // into the neighboring quarter so a printed row near a boundary
      // remains intact in at least one image.
      const sections = [];
      const sectionCount = looksLikeLongReceipt ? 4 : 1;
      const overlap = looksLikeLongReceipt ? 100 : 0;
      for (let index = 0; index < sectionCount; index++) {
        const coreStart = Math.floor(index * height / sectionCount);
        const coreEnd = Math.floor((index + 1) * height / sectionCount);
        const y = Math.max(0, coreStart - Math.floor(overlap / 2));
        const end = Math.min(height, coreEnd + Math.floor(overlap / 2));
        const cropHeight = Math.max(1, end - y);
        const sourceY = Math.round(y / scale);
        const sourceHeight = Math.min(bitmap.height - sourceY, Math.round(cropHeight / scale));
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = cropHeight;
        const context = canvas.getContext("2d", { alpha: false });
        if (!context) throw new Error("Your browser could not prepare the receipt image.");
        context.fillStyle = "#fff";
        context.fillRect(0, 0, width, cropHeight);
        context.drawImage(bitmap, 0, sourceY, bitmap.width, sourceHeight, 0, 0, width, cropHeight);
        const data = canvas.toDataURL("image/jpeg", 0.92);
        if (data.length > 7_500_000) throw new Error("A receipt section is still too large. Try a smaller or closer photo.");
        sections.push(data);
      }
      return sections;
    } finally {
      bitmap.close?.();
    }
  }
  async function chooseFile(file) {
    if (!file) return;
    try {
      state.images = await makeImageSections(file);
      if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
      state.previewUrl = URL.createObjectURL(file);
      $("imagePreview").src = state.previewUrl;
      $("fileName").textContent = file.name || "Camera image";
      $("fileSize").textContent = (file.size / 1048576).toFixed(2) + " MB";
      $("imagePreviewWrap").classList.remove("hidden");
      $("scanButton").disabled = false;
      status(state.images.length > 1
        ? `Image ready. It will be automatically scanned in ${state.images.length} overlapping sections.`
        : "Image ready. Select “Scan receipt with AI” to extract items.");
      updateReceiptNavigation();
    } catch (error) { toast(error.message || "Could not read the image."); }
  }
  function clearImage() {
    state.images = [];
    if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
    state.previewUrl = null;
    $("imagePreview").removeAttribute("src");
    $("imagePreviewWrap").classList.add("hidden");
    $("scanButton").disabled = true;
    $("fileInput").value = "";
    status("Your image is sent to Cloudflare AI for processing. It is not saved by this app.");
    updateReceiptNavigation();
  }
  function parseReceipt(receipt) {
    resetReceipt();
    state.merchant = receipt.merchant || "";
    state.date = receipt.date || "";
    state.extractedSubtotal = receipt.subtotal === null || receipt.subtotal === undefined ? null : roundMoney(receipt.subtotal);
    state.extractedTotal = receipt.total === null || receipt.total === undefined ? null : roundMoney(receipt.total);
    const items = Array.isArray(receipt.items) ? receipt.items : [];
    items.slice(0, 120).forEach((item) => {
      const qty = Number(item.quantity) > 0 ? Number(item.quantity) : 1;
      const unit = item.unit_price === null || item.unit_price === undefined ? Number(item.total || 0) / qty : Number(item.unit_price);
      addItem({ name: item.name || "Item", quantity: qty, unitPrice: unit });
    });
    if (!state.items.length) addItem();
    state.tax = Math.max(0, roundMoney(receipt.tax || 0));
    state.tip = Math.max(0, roundMoney(receipt.tip || 0));
    state.adjustment = roundMoney(Number(receipt.fees || 0) - Number(receipt.discounts || 0));
    if (state.extractedTotal !== null) state.adjustment = roundMoney(state.adjustment + state.extractedTotal - total());
    state.notes = Array.isArray(receipt.notes) ? receipt.notes.map(String).slice(0, 12) : [];
    // This app is configured for Canadian receipts; ignore AI currency guesses.
    setCurrency("CAD");
    showEditor();
  }
  async function scanReceipt() {
    const url = endpoint();
    if (!url) { status("The receipt service is unavailable on this page. Reload and try again.", "error"); return; }
    if (!state.images.length) return;
    // Check Access before sending the receipt. A signed-out Access gateway can
    // reject the POST itself (often as 405), so do the interactive login first.
    if (!await refreshAccessStatus()) {
      promptForSignIn();
      return;
    }
    const button = $("scanButton");
    button.disabled = true; button.classList.add("loading");
    $("newReceiptButton").disabled = true;
    $("backReceiptButton").disabled = true;
    button.querySelector(".button-label").textContent = "Reading receipt…";
    const headers = { "Content-Type": "application/json" };
    if (state.accessCode) headers["X-App-Password"] = state.accessCode;
    const combined = {
      merchant: null, date: null, currency: null, items: [],
      subtotal: null, tax: null, tip: null, fees: null, discounts: null, total: null, notes: []
    };
    const sectionAmounts = { subtotal: [], tax: [], tip: [], fees: [], discounts: [], total: [] };
    let previousSectionCounts = new Map();
    $("receiptEditor").style.pointerEvents = "none";
    $("receiptEditor").setAttribute("aria-busy", "true");
    try {
      for (let index = 0; index < state.images.length; index++) {
        const sectionNumber = index + 1;
        status(state.images.length > 1
          ? `AI is reading section ${sectionNumber} of ${state.images.length}…`
          : "AI is reading the receipt. This may take a little while.");
        const response = await fetch(url + "/api/receipt", {
          method: "POST", headers, credentials: "include",
          body: JSON.stringify({ image: state.images[index], section: { index: sectionNumber, total: state.images.length } })
        });
        const contentType = response.headers.get("content-type") || "";
        const isJson = /application\/json/i.test(contentType);
        const payload = isJson ? await response.json().catch(() => ({})) : {};
        if (response.status === 405 || response.redirected || !isJson ||
            (response.status === 401 && /sign.?in|cloudflare access/i.test(payload.error || ""))) {
          const authError = new Error("Sign in is required before the receipt can be scanned.");
          authError.requiresSignIn = true;
          throw authError;
        }
        if (!response.ok) throw new Error(payload.error || `Receipt section ${sectionNumber} failed (${response.status}).`);
        const receipt = payload.receipt || payload;
        const sectionItems = Array.isArray(receipt.items) ? receipt.items : [];
        const currentSectionCounts = new Map();
        sectionItems.forEach((item) => {
          const key = [
            String(item.name || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(),
            Number(item.quantity || 1).toFixed(2),
            Number(item.unit_price ?? item.total ?? 0).toFixed(2),
            Number(item.total ?? 0).toFixed(2)
          ].join("|");
          // Remove only the matching number of repeated rows from the adjacent overlap.
          const occurrence = currentSectionCounts.get(key) || 0;
          currentSectionCounts.set(key, occurrence + 1);
          if (index > 0 && occurrence < (previousSectionCounts.get(key) || 0)) return;
          combined.items.push(item);
        });
        previousSectionCounts = currentSectionCounts;
        ["merchant", "date", "currency"].forEach((field) => {
          if (receipt[field] !== null && receipt[field] !== undefined && receipt[field] !== "") combined[field] ||= receipt[field];
        });
        Object.keys(sectionAmounts).forEach((field) => {
          const amount = Number(receipt[field]);
          if (receipt[field] === null || receipt[field] === undefined || receipt[field] === "" || !Number.isFinite(amount)) return;
          const values = sectionAmounts[field];
          // The same printed amount may appear in both images at an overlap.
          if (!values.length || values[values.length - 1] !== amount) values.push(amount);
        });
        if (Array.isArray(receipt.notes)) receipt.notes.forEach((note) => combined.notes.push(
          state.images.length > 1 ? `Section ${sectionNumber}: ${String(note)}` : String(note)
        ));

        // Render each successful section immediately. If a later section fails,
        // the already extracted items remain in the editable receipt.
        Object.keys(sectionAmounts).forEach((field) => {
          const values = sectionAmounts[field];
          if (values.length) combined[field] = Math.round(values.reduce((sum, value) => sum + value, 0) * 100) / 100;
        });
        parseReceipt(combined);
        status(state.images.length > 1
          ? `Section ${sectionNumber} of ${state.images.length} complete — ${combined.items.length} items recovered. Reading next section…`
          : `Receipt read — ${combined.items.length} items recovered. Preparing review…`);
      }
      Object.keys(sectionAmounts).forEach((field) => {
        const values = sectionAmounts[field];
        if (values.length) combined[field] = Math.round(values.reduce((sum, value) => sum + value, 0) * 100) / 100;
      });
      if (!combined.items.length) throw new Error("No receipt line items were found. Try a closer photo.");
      parseReceipt(combined);
      status(state.images.length > 1
        ? `Receipt scanned across ${state.images.length} sections. Verify the extracted amounts before splitting.`
        : "Receipt scanned. Verify the extracted amounts before splitting.", "success");
      toast("Receipt extracted. Review the items.");
    } catch (error) {
      if (error.requiresSignIn) {
        if (combined.items.length) parseReceipt(combined);
        promptForSignIn();
        return;
      }
      if (combined.items.length) {
        // Keep all successfully processed sections available for editing.
        parseReceipt(combined);
        const failedSection = (String(error.message || "").match(/section (\d+)/i) || [])[1];
        const partialMessage = failedSection
          ? `Section ${failedSection} failed. Your ${combined.items.length} items from the earlier sections are still available to review and edit. `
          : `Scanning stopped. Your ${combined.items.length} extracted items are still available to review and edit. `;
        status(partialMessage + (error.message || "The remaining receipt sections could not be read."), "error");
      } else {
        status(error.message || "Scan failed. Check the Worker URL and try again.", "error");
      }
    } finally {
      $("receiptEditor").style.pointerEvents = "";
      $("receiptEditor").removeAttribute("aria-busy");
      button.disabled = !state.images.length; button.classList.remove("loading");
      $("newReceiptButton").disabled = false;
      $("backReceiptButton").disabled = false;
      button.querySelector(".button-label").textContent = "Scan receipt with AI";
    }
  }
  function addPerson() {
    const input = $("personInput");
    const name = input.value.trim().replace(/\s+/g, " ");
    if (!name) return;
    if (state.people.some((p) => p.toLowerCase() === name.toLowerCase())) return toast("That person is already on the list.");
    if (state.people.length >= 20) return toast("The split is limited to 20 people.");
    state.people.push(name); input.value = ""; renderAll(); input.focus();
  }
  function breakdown() {
    const result = calculate();
    const rows = [state.merchant ? "Receipt split — " + state.merchant : "Receipt split"];
    if (state.date) rows.push("Date: " + state.date);
    rows.push("");
    result.cards.forEach((c) => rows.push(c.name + ": " + money(c.amount / 100)));
    rows.push("", "Items: " + money(subtotal()), "Tax: " + money(state.tax), "Tip: " + money(state.tip),
      "Fees / discounts: " + money(state.adjustment), "Receipt total: " + money(total()));
    if (result.unassigned.length) rows.push("UNASSIGNED: " + result.unassigned.join(", "));
    return rows.join("\n");
  }
  async function copyBreakdown() {
    const text = breakdown();
    try { await navigator.clipboard.writeText(text); toast("Breakdown copied."); }
    catch (_) {
      const area = node("textarea"); area.value = text; document.body.append(area);
      area.select(); const ok = document.execCommand("copy"); area.remove();
      toast(ok ? "Breakdown copied." : "Could not copy. Select and copy manually.");
    }
  }
  function openSettings() {
    $("accessCodeInput").value = state.accessCode;
    $("settingsModal").classList.remove("hidden");
  }
  function closeSettings() { $("settingsModal").classList.add("hidden"); }

  $("dropzone").addEventListener("click", () => $("fileInput").click());
  $("dropzone").addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("fileInput").click(); } });
  $("chooseButton").addEventListener("click", () => $("fileInput").click());
  $("cameraButton").addEventListener("click", openCamera);
  $("fileInput").addEventListener("change", (e) => chooseFile(e.target.files?.[0]));
  $("closeCameraButton").addEventListener("click", closeCamera);
  $("cancelCameraButton").addEventListener("click", closeCamera);
  $("capturePhotoButton").addEventListener("click", capturePhoto);
  $("cameraModal").addEventListener("click", (e) => { if (e.target === $("cameraModal")) closeCamera(); });
  $("removeImageButton").addEventListener("click", clearImage);
  ["dragenter", "dragover"].forEach((name) => $("dropzone").addEventListener(name, (e) => { e.preventDefault(); $("dropzone").classList.add("dragover"); }));
  ["dragleave", "drop"].forEach((name) => $("dropzone").addEventListener(name, (e) => { e.preventDefault(); $("dropzone").classList.remove("dragover"); }));
  $("dropzone").addEventListener("drop", (e) => chooseFile(e.dataTransfer?.files?.[0]));
  $("scanButton").addEventListener("click", scanReceipt);
  $("newReceiptButton").addEventListener("click", startNewReceipt);
  $("backReceiptButton").addEventListener("click", restorePreviousReceipt);
  $("manualEntryButton").addEventListener("click", () => { resetReceipt(); addItem(); showEditor(); status("Manual entry mode. Add items and assign them to the group."); });
  $("addItemButton").addEventListener("click", () => { addItem(); renderItems(); renderSummary(); $("itemsList").lastElementChild?.querySelector(".item-name")?.focus(); });
  $("addPersonButton").addEventListener("click", addPerson);
  $("personInput").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addPerson(); } });
  $("merchantInput").addEventListener("change", (e) => state.merchant = e.target.value.trim());
  $("dateInput").addEventListener("change", (e) => state.date = e.target.value.trim());
  $("taxInput").addEventListener("change", () => updateCharge("taxInput", "tax"));
  $("tipInput").addEventListener("change", () => updateCharge("tipInput", "tip"));
  $("adjustmentInput").addEventListener("change", () => updateCharge("adjustmentInput", "adjustment"));

  $("copyButton").addEventListener("click", copyBreakdown);
  $("settingsButton").addEventListener("click", openSettings);
  $("closeSettingsButton").addEventListener("click", closeSettings);
  $("cancelSettingsButton").addEventListener("click", closeSettings);
  $("settingsModal").addEventListener("click", (e) => { if (e.target === $("settingsModal")) closeSettings(); });
  $("saveSettingsButton").addEventListener("click", () => {
    state.accessCode = $("accessCodeInput").value;
    if (state.accessCode) sessionStorage.setItem("receiptSplitterAccessCode", state.accessCode);
    else sessionStorage.removeItem("receiptSplitterAccessCode");
    closeSettings(); toast("Settings saved.");
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeSettings();
      closeCamera();
    }
  });
  setCurrency("CAD");
  const returnedFromAccess = new URLSearchParams(window.location.search).get("access") === "verified";
  if (returnedFromAccess) window.history.replaceState({}, "", window.location.pathname + window.location.hash);
  refreshAccessStatus();
})();
