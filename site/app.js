(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const HST_RATE = 1.13;
  const MAX_AMOUNT = 9999.99;
  const MAX_SUBTOTAL = 8849.55;
  localStorage.removeItem("receiptSplitterApiUrl");

  const state = {
    apiUrl: window.RECEIPT_SPLITTER_CONFIG?.apiUrl || "https://api.receipts.adamhare.ca",
    accessCode: sessionStorage.getItem("receiptSplitterAccessCode") || "",
    authenticated: null,
    images: [], previewUrl: null, merchant: "", date: "", currency: "CAD",
    items: [], tax: 0, tip: 0, adjustment: 0,
    extractedSubtotal: null, extractedTotal: null, notes: []
  };

  const roundMoney = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const toCents = (n) => Math.round(roundMoney(n) * 100);
  const itemTotal = (item) => roundMoney(item.quantity * item.unitPrice);
  const subtotal = () => roundMoney(state.items.reduce((sum, item) => sum + itemTotal(item), 0));
  const receiptTotal = () => roundMoney(subtotal() + state.tax + state.tip + state.adjustment);
  const money = (n) => new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" }).format(roundMoney(n));
  const symbol = () => "$";
  const newId = () => Math.random().toString(36).slice(2);
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let toastTimer;
  let cameraStream = null;
  let receiptSnapshot = null;
  let selectedTipPercent = null;
  let personSequence = 0;
  let namesDuplicate = false;
  const undoStack = [];
  const redoStack = [];

  function toast(message) {
    $("toast").textContent = message;
    $("toast").classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $("toast").classList.remove("show"), 2800);
  }

  function status(message, kind = "") {
    $("scanStatus").textContent = message;
    $("scanStatus").className = ("scan-status " + kind).trim();
  }

  function endpoint() {
    try {
      const url = new URL(state.apiUrl);
      return /^https?:$/.test(url.protocol) ? url.href.replace(/\/$/, "") : "";
    } catch (_) {
      return "";
    }
  }

  async function refreshAccessStatus() {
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
      state.authenticated = true;
      return true;
    } catch (_) {
      state.authenticated = false;
      return false;
    }
  }

  function showAuthModal() {
    $("authMessage").textContent = "Complete Cloudflare sign-in in the sign-in window. This receipt will remain open and scanning will resume automatically.";
    $("authModal").classList.remove("hidden");
  }

  function hideAuthModal() {
    $("authModal").classList.add("hidden");
  }

  async function authenticateBeforeScan(authWindow) {
    if (await refreshAccessStatus()) {
      try { authWindow?.close(); } catch (_) {}
      hideAuthModal();
      return true;
    }
    showAuthModal();
    if (!authWindow) {
      hideAuthModal();
      status("Your browser blocked the sign-in window. Allow pop-ups for this site, then tap Scan receipt again.", "error");
      return false;
    }
    try {
      authWindow.location.href = endpoint() + "/api/auth";
    } catch (_) {
      hideAuthModal();
      status("Could not open Cloudflare sign-in. Allow pop-ups for this site and try again.", "error");
      return false;
    }

    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      await delay(900);
      if (await refreshAccessStatus()) {
        try { authWindow.close(); } catch (_) {}
        hideAuthModal();
        return true;
      }
      if (authWindow.closed) {
        await delay(450);
        if (await refreshAccessStatus()) {
          hideAuthModal();
          return true;
        }
        break;
      }
    }
    try { authWindow.close(); } catch (_) {}
    hideAuthModal();
    status("Sign-in was cancelled or timed out. Tap Scan receipt to try again.", "error");
    return false;
  }

  function setInputValue(input, value) {
    input.value = value;
    input.dataset.prevValue = value;
  }

  function formatNumber(num) {
    return Number(num || 0).toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function parseMoney(value) {
    const num = parseFloat(String(value || "").replace(/,/g, ""));
    return Number.isFinite(num) ? num : 0;
  }

  function addCommas(value) {
    const dotIndex = value.indexOf(".");
    const intPart = dotIndex === -1 ? value : value.slice(0, dotIndex);
    const decPart = dotIndex === -1 ? "" : value.slice(dotIndex);
    return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + decPart;
  }

  function filterNumericInput(input) {
    const previous = input.dataset.prevValue || "";
    let value = input.value.replace(/,/g, "").replace(/[^0-9.]/g, "");
    const parts = value.split(".");
    if (parts.length > 2) value = parts[0] + "." + parts.slice(1).join("");
    const normalized = value.split(".");
    if (normalized.length === 2 && normalized[1].length > 2) {
      value = normalized[0] + "." + normalized[1].slice(0, 2);
    }
    const max = Number(input.dataset.max) || MAX_AMOUNT;
    if (value !== "" && Number.parseFloat(value) > max) value = previous.replace(/,/g, "");
    input.dataset.prevValue = value;
    if (input.value.replace(/,/g, "") !== value) input.value = value;
  }

  function attachCurrencyFormat(input) {
    input.addEventListener("focus", () => {
      if (input.value.includes(",")) setInputValue(input, input.value.replace(/,/g, ""));
    });
    input.addEventListener("blur", () => {
      if (input.value !== "" && Number.isFinite(Number(input.value.replace(/,/g, "")))) {
        setInputValue(input, addCommas(input.value.replace(/,/g, "")));
      }
    });
  }

  function validateAmount(value, max = MAX_AMOUNT) {
    if (value === "") return { valid: true, value: null };
    const num = Number.parseFloat(value.replace(/,/g, ""));
    if (!Number.isFinite(num)) return { valid: false, message: "Please enter a valid number" };
    if (num < 0) return { valid: false, message: "Amount cannot be negative" };
    if (num > max) return { valid: false, message: "Maximum $" + formatNumber(max) };
    return { valid: true, value: num };
  }

  function setError(input, errorDiv, message) {
    if (message) {
      input.classList.add("error");
      errorDiv.textContent = message;
      errorDiv.classList.add("show");
    } else {
      input.classList.remove("error");
      errorDiv.textContent = "";
      errorDiv.classList.remove("show");
    }
  }

  function setCurrencySymbols() {
    ["currencySymbol", "currencySymbolTip", "currencySymbolAdj"].forEach((id) => {
      if ($(id)) $(id).textContent = symbol();
    });
  }

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (character) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[character]));
  }

  function addItem(data = {}) {
    state.items.push({
      id: newId(),
      name: String(data.name || "New item").slice(0, 160),
      quantity: Math.max(0.01, Number(data.quantity) || 1),
      unitPrice: Math.max(0, roundMoney(data.unitPrice))
    });
  }

  function showEditor() {
    $("emptyState").classList.add("hidden");
    $("receiptEditor").classList.remove("hidden");
    renderAll();
  }

  function resetReceiptData() {
    state.merchant = "";
    state.date = "";
    state.items = [];
    state.tax = 0;
    state.tip = 0;
    state.adjustment = 0;
    state.extractedSubtotal = null;
    state.extractedTotal = null;
    state.notes = [];
    setCurrencySymbols();
  }

  function clearSelectedImage() {
    state.images = [];
    if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
    state.previewUrl = null;
    $("imagePreview").removeAttribute("src");
    $("imagePreviewWrap").classList.add("hidden");
    $("fileInput").value = "";
    $("fileName").textContent = "";
    $("fileSize").textContent = "";
    $("scanButton").disabled = true;
  }

  function hasReceiptData() {
    return state.images.length > 0 || state.items.length > 0 ||
      Boolean(state.merchant || state.date || state.tax || state.tip || state.adjustment) ||
      !$("receiptEditor").classList.contains("hidden");
  }

  function updateReceiptNavigation() {
    $("newReceiptButton").classList.toggle("hidden", !hasReceiptData());
    $("backReceiptButton").classList.toggle("hidden", !receiptSnapshot);
  }

  function capturePeople() {
    return getPersonRows().map((row) => ({
      name: row.querySelector(".person-name-input").value,
      subtotal: row.querySelector(".person-subtotal").value,
      paid: row.querySelector(".person-paid").value
    }));
  }

  function captureReceiptSnapshot() {
    return {
      images: [...state.images],
      previewUrl: state.previewUrl,
      merchant: state.merchant,
      date: state.date,
      currency: state.currency,
      items: state.items.map((item) => ({ ...item })),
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
      scanStatusKind: $("scanStatus").className.replace(/^scan-status\s*/, ""),
      billSubtotal: $("billSubtotalInput").value,
      billTotal: $("billTotalInput").value,
      customTip: $("customTipInput").value,
      selectedTipPercent,
      people: capturePeople(),
      personSequence
    };
  }

  function resetBillCalculator() {
    selectedTipPercent = null;
    setInputValue($("billSubtotalInput"), "");
    setInputValue($("billTotalInput"), "");
    setInputValue($("customTipInput"), "");
    document.querySelectorAll(".tip-box").forEach((box) => box.classList.remove("selected"));
    document.querySelector(".tips-grid").classList.remove("custom-active");
    $("tipPercent").textContent = "0.00%";
    $("differenceDisplay").classList.remove("show");
    $("totalPaidHighlight").classList.remove("show");
    clearTipSuggestions();
    setError($("billSubtotalInput"), $("billSubtotalError"), null);
    setError($("billTotalInput"), $("billTotalError"), null);
    setError($("customTipInput"), $("customTipError"), null);
    updateSplitBill();
  }

  function resetPeople() {
    $("personsContainer").replaceChildren();
    personSequence = 0;
    undoStack.length = 0;
    redoStack.length = 0;
    addPersonRow();
    addPersonRow();
    updateUndoRedoButtons();
  }

  function startNewReceipt() {
    if (!hasReceiptData()) return;
    if (receiptSnapshot?.previewUrl && receiptSnapshot.previewUrl !== state.previewUrl) {
      URL.revokeObjectURL(receiptSnapshot.previewUrl);
    }
    receiptSnapshot = captureReceiptSnapshot();
    state.images = [];
    state.previewUrl = null;
    resetReceiptData();
    $("fileInput").value = "";
    $("fileName").textContent = "";
    $("fileSize").textContent = "";
    $("imagePreview").removeAttribute("src");
    $("imagePreviewWrap").classList.add("hidden");
    $("scanButton").disabled = true;
    $("receiptEditor").classList.add("hidden");
    $("emptyState").classList.remove("hidden");
    resetBillCalculator();
    resetPeople();
    status("Upload a new receipt or manually enter its details.");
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
    state.items = snapshot.items.map((item) => ({ ...item }));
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
    selectedTipPercent = snapshot.selectedTipPercent;
    setInputValue($("billSubtotalInput"), snapshot.billSubtotal || "");
    setInputValue($("billTotalInput"), snapshot.billTotal || "");
    setInputValue($("customTipInput"), snapshot.customTip || "");
    document.querySelectorAll(".tip-box").forEach((box) => {
      box.classList.toggle("selected", Number(box.dataset.percent) === selectedTipPercent);
    });
    personSequence = snapshot.personSequence || 0;
    $("personsContainer").replaceChildren();
    (snapshot.people || []).forEach((person) => addPersonRow(person));
    updateUndoRedoButtons();
    if (snapshot.editorVisible) showEditor();
    else {
      $("receiptEditor").classList.add("hidden");
      $("emptyState").classList.remove("hidden");
      renderAll();
    }
    updateTipDisplay();
    updateSplitBill();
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


  function chooseFile(file) {
    if (!file) return;
    makeImageSections(file).then((sections) => {
      state.images = sections;
      if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
      state.previewUrl = URL.createObjectURL(file);
      $("imagePreview").src = state.previewUrl;
      $("fileName").textContent = file.name || "Camera image";
      $("fileSize").textContent = (file.size / 1048576).toFixed(2) + " MB";
      $("imagePreviewWrap").classList.remove("hidden");
      $("scanButton").disabled = false;
      status(sections.length > 1
        ? "Image ready. It will be scanned in " + sections.length + " overlapping sections."
        : "Image ready. Select Scan receipt with AI to extract items.");
      updateReceiptNavigation();
    }).catch((error) => toast(error.message || "Could not read the image."));
  }

  function clearImage() {
    clearSelectedImage();
    status("Choose a photo of the final receipt to extract its details.");
    updateReceiptNavigation();
  }

  function renderItems() {
    const list = $("itemsList");
    list.replaceChildren();
    state.items.forEach((item) => {
      const row = node("div", "item-row");
      const name = node("input", "item-name");
      name.value = item.name;
      name.maxLength = 160;
      name.setAttribute("aria-label", "Item name");
      name.addEventListener("change", () => {
        item.name = name.value.trim() || "Unnamed item";
        renderTotals();
      });

      const quantity = node("input", "item-qty");
      quantity.type = "number";
      quantity.min = "0.01";
      quantity.step = "0.01";
      quantity.value = String(item.quantity);
      quantity.setAttribute("aria-label", "Quantity");
      quantity.addEventListener("change", () => {
        const value = Number(quantity.value);
        if (!Number.isFinite(value) || value <= 0) {
          quantity.value = String(item.quantity);
          return;
        }
        item.quantity = Math.min(value, 999);
        renderTotals();
      });

      const price = node("input", "item-price");
      price.type = "number";
      price.min = "0";
      price.step = "0.01";
      price.value = item.unitPrice.toFixed(2);
      price.setAttribute("aria-label", "Unit price");
      price.addEventListener("change", () => {
        const value = Number(price.value);
        if (!Number.isFinite(value) || value < 0) {
          price.value = item.unitPrice.toFixed(2);
          return;
        }
        item.unitPrice = roundMoney(Math.min(value, 999999));
        renderTotals();
      });

      const remove = node("button", "delete-item", "×");
      remove.type = "button";
      remove.title = "Remove item";
      remove.setAttribute("aria-label", "Remove " + item.name);
      remove.addEventListener("click", () => {
        state.items = state.items.filter((candidate) => candidate.id !== item.id);
        renderAll();
      });

      row.append(name, quantity, price, remove);
      list.append(row);
    });
  }

  function syncBillCalculatorFromReceipt() {
    let billSubtotal = subtotal();
    if (billSubtotal <= 0 && state.extractedSubtotal !== null) billSubtotal = state.extractedSubtotal;
    if (billSubtotal <= 0) return;

    if (document.activeElement !== $("billSubtotalInput")) {
      setInputValue($("billSubtotalInput"), billSubtotal.toFixed(2));
    }
    if (document.activeElement !== $("billTotalInput")) {
      setInputValue($("billTotalInput"), (billSubtotal * HST_RATE).toFixed(2));
    }
    updateTipDisplay();
    updateSplitBill();
  }

  function renderTotals() {
    $("itemsSubtotal").textContent = money(subtotal());
    $("taxInput").value = state.tax.toFixed(2);
    $("tipInput").value = state.tip.toFixed(2);
    $("adjustmentInput").value = state.adjustment.toFixed(2);
    $("grandTotal").textContent = money(receiptTotal());

    const messages = [...state.notes];
    if (state.extractedSubtotal !== null && Math.abs(subtotal() - state.extractedSubtotal) > 0.02) {
      messages.push("Edited item subtotal differs from the amount extracted from the receipt. Check quantities and prices.");
    }
    $("receiptNote").textContent = messages.join(" ");
    $("receiptNote").classList.toggle("hidden", !messages.length);
    syncBillCalculatorFromReceipt();
  }

  function renderAll() {
    $("merchantInput").value = state.merchant;
    $("dateInput").value = state.date;
    setCurrencySymbols();
    renderItems();
    renderTotals();
    updateReceiptNavigation();
  }

  function updateCharge(id, key) {
    const value = Number($(id).value);
    if (!Number.isFinite(value)) return;
    state[key] = roundMoney(Math.max(key === "adjustment" ? -999999 : 0, Math.min(value, 999999)));
    if (key === "tip") {
      setInputValue($("customTipInput"), state.tip > 0 ? state.tip.toFixed(2) : "");
      updateTipDisplay();
    }
    renderTotals();
  }

  function clearTipSuggestions() {
    [10, 12, 15, 18].forEach((percent) => {
      $("tip" + percent + "-amount").textContent = "($0.00)";
      $("tip" + percent + "-total").textContent = "$0.00";
    });
  }

  function updateDifference() {
    const display = $("differenceDisplay");
    const customTipValue = parseMoney($("customTipInput").value);
    const subtotalValue = parseMoney($("billSubtotalInput").value);
    if (!selectedTipPercent || customTipValue <= 0 || subtotalValue <= 0) {
      display.classList.remove("show");
      display.textContent = "";
      return;
    }
    const suggestedTip = subtotalValue * (selectedTipPercent / 100);
    const difference = customTipValue - suggestedTip;
    if (Math.abs(difference) < 0.005) {
      display.textContent = "Custom Tip matches the suggested.";
    } else {
      const direction = difference > 0 ? "more" : "less";
      display.textContent = "Custom Tip is $" + formatNumber(Math.abs(difference)) + " " + direction + " than the suggested.";
    }
    display.classList.add("show");
  }

  function getCurrentTotalPaid() {
    const billSubtotal = parseMoney($("billSubtotalInput").value);
    if (billSubtotal <= 0) return null;
    const customTip = parseMoney($("customTipInput").value);
    if (customTip > 0) {
      return { amount: billSubtotal * HST_RATE + customTip, source: "Custom Tip" };
    }
    if (selectedTipPercent) {
      return { amount: billSubtotal * HST_RATE + billSubtotal * (selectedTipPercent / 100), source: "Suggested Tip" };
    }
    return null;
  }

  function updateTipDisplay() {
    const billSubtotal = parseMoney($("billSubtotalInput").value);
    [10, 12, 15, 18].forEach((percent) => {
      const tipAmount = billSubtotal * (percent / 100);
      const totalPaid = billSubtotal * HST_RATE + tipAmount;
      $("tip" + percent + "-amount").textContent = "($" + formatNumber(tipAmount) + ")";
      $("tip" + percent + "-total").textContent = "$" + formatNumber(totalPaid);
    });

    const customTip = parseMoney($("customTipInput").value);
    document.querySelector(".tips-grid").classList.toggle("custom-active", customTip > 0);
    $("tipPercent").textContent = billSubtotal > 0 && customTip > 0
      ? ((customTip / billSubtotal) * 100).toFixed(2) + "%"
      : "0.00%";
    updateDifference();

    const result = getCurrentTotalPaid();
    if (!result) {
      $("totalPaidHighlight").classList.remove("show");
    } else {
      $("highlightTotalPaid").textContent = "$" + formatNumber(result.amount);
      $("totalPaidInfo").textContent = "(incl. 13% HST and " + result.source + ")";
      $("totalPaidHighlight").classList.add("show");
    }
  }

  function handleBillSubtotalInput() {
    const input = $("billSubtotalInput");
    filterNumericInput(input);
    const validation = validateAmount(input.value, MAX_SUBTOTAL);
    setError(input, $("billSubtotalError"), validation.valid ? null : validation.message);
    if (!validation.valid) return;
    setInputValue($("billTotalInput"), input.value === "" ? "" : (validation.value * HST_RATE).toFixed(2));
    updateTipDisplay();
    updateSplitBill();
  }

  function handleBillTotalInput() {
    const input = $("billTotalInput");
    filterNumericInput(input);
    const validation = validateAmount(input.value, MAX_AMOUNT);
    setError(input, $("billTotalError"), validation.valid ? null : validation.message);
    if (!validation.valid) return;
    setInputValue($("billSubtotalInput"), input.value === "" ? "" : (validation.value / HST_RATE).toFixed(2));
    updateTipDisplay();
    updateSplitBill();
  }

  function handleCustomTipInput() {
    const input = $("customTipInput");
    filterNumericInput(input);
    const validation = validateAmount(input.value, MAX_AMOUNT);
    setError(input, $("customTipError"), validation.valid ? null : validation.message);
    if (!validation.valid) return;
    updateTipDisplay();
    updateSplitBill();
  }

  function clearOwingField(row) {
    const owingField = row.querySelector(".person-owing");
    owingField.value = "";
    owingField.classList.remove("negative");
    const prefix = owingField.parentElement.querySelector(".currency-symbol");
    prefix.textContent = "$";
    prefix.style.color = "";
  }

  function getPersonRows() {
    return Array.from(document.querySelectorAll("#personsContainer tr.person-row"));
  }

  function getTotalPaidSumCents() {
    return getPersonRows().reduce((sum, row) => {
      const paid = parseMoney(row.querySelector(".person-paid").value);
      return sum + (paid > 0 ? Math.round(paid * 100) : 0);
    }, 0);
  }

  function getSubtotalSumCents() {
    return getPersonRows().reduce((sum, row) => {
      const amount = parseMoney(row.querySelector(".person-subtotal").value);
      return sum + (amount > 0 ? Math.round(amount * 100) : 0);
    }, 0);
  }

  function updateUndoRedoButtons() {
    $("undoBtn").disabled = undoStack.length === 0;
    $("redoBtn").disabled = redoStack.length === 0;
    document.querySelector(".undo-redo-row").classList.toggle("show", undoStack.length > 0 || redoStack.length > 0);
  }

  function recordDeletion(index, personData) {
    undoStack.push({ index, personData });
    if (undoStack.length > 20) undoStack.shift();
    redoStack.length = 0;
    updateUndoRedoButtons();
  }

  function addPersonRow(data, insertIndex) {
    if (getPersonRows().length >= 20 && !data) return null;
    if (!data) personSequence += 1;
    const name = data?.name || ("Person " + personSequence);

    const row = document.createElement("tr");
    row.className = "person-row";

    const nameCell = document.createElement("td");
    const nameField = node("input", "person-name-input");
    nameField.type = "text";
    nameField.value = name;
    nameField.maxLength = 20;
    nameField.autocomplete = "off";
    nameField.setAttribute("aria-label", "Name");
    const nameError = node("div", "error-message person-error");
    nameCell.append(nameField, nameError);

    const subtotalCell = document.createElement("td");
    const subtotalWrap = node("div", "input-wrapper person-field");
    const subtotalPrefix = node("span", "currency-symbol", "$");
    const subtotalField = node("input", "person-subtotal");
    subtotalField.type = "text";
    subtotalField.inputMode = "decimal";
    subtotalField.placeholder = "0.00";
    subtotalField.autocomplete = "off";
    subtotalField.dataset.max = String(MAX_SUBTOTAL);
    subtotalWrap.append(subtotalPrefix, subtotalField);
    subtotalCell.append(subtotalWrap, node("div", "error-message person-error"));

    const paidCell = document.createElement("td");
    const paidWrap = node("div", "input-wrapper person-field");
    const paidPrefix = node("span", "currency-symbol", "$");
    const paidField = node("input", "person-paid");
    paidField.type = "text";
    paidField.inputMode = "decimal";
    paidField.placeholder = "0.00";
    paidField.autocomplete = "off";
    paidField.dataset.max = String(MAX_AMOUNT);
    paidWrap.append(paidPrefix, paidField);
    paidCell.append(paidWrap, node("div", "error-message person-error"));
    const paidFull = node("button", "paid-full-btn", "Paid full");
    paidFull.type = "button";
    paidCell.append(paidFull);

    const owingCell = document.createElement("td");
    const owingWrap = node("div", "input-wrapper person-field");
    const owingPrefix = node("span", "currency-symbol", "$");
    const owingField = node("input", "person-owing owing-input");
    owingField.type = "text";
    owingField.readOnly = true;
    owingField.placeholder = "—";
    owingField.tabIndex = -1;
    owingWrap.append(owingPrefix, owingField);
    owingCell.append(owingWrap);

    const actionsCell = document.createElement("td");
    const actions = node("div", "person-actions");
    const remove = node("button", "delete-person-btn", "×");
    remove.type = "button";
    remove.setAttribute("aria-label", "Remove " + name);
    actions.append(remove);
    actionsCell.append(actions);

    row.append(nameCell, subtotalCell, paidCell, owingCell, actionsCell);

    const transferRow = document.createElement("tr");
    transferRow.className = "transfer-row";
    const transferCell = document.createElement("td");
    transferCell.colSpan = 5;
    transferCell.append(node("div", "transfer-instructions"));
    transferRow.append(transferCell);

    if (data) {
      if (data.name) nameField.value = data.name;
      if (data.subtotal) setInputValue(subtotalField, data.subtotal);
      if (data.paid) setInputValue(paidField, data.paid);
    }

    nameField.addEventListener("input", () => {
      const clean = nameField.value.replace(/[^A-Za-z0-9 ]/g, "").slice(0, 20);
      if (clean !== nameField.value) nameField.value = clean;
      updateSplitBill();
    });

    subtotalField.addEventListener("input", () => {
      filterNumericInput(subtotalField);
      const validation = validateAmount(subtotalField.value, MAX_SUBTOTAL);
      setError(subtotalField, subtotalCell.querySelector(".person-error"), validation.valid ? null : validation.message);
      updateSplitBill();
    });

    paidField.addEventListener("input", () => {
      filterNumericInput(paidField);
      const validation = validateAmount(paidField.value, MAX_AMOUNT);
      setError(paidField, paidCell.querySelector(".person-error"), validation.valid ? null : validation.message);
      updateSplitBill();
    });

    remove.addEventListener("click", () => {
      const rows = getPersonRows();
      const index = rows.indexOf(row);
      const personData = { name: nameField.value, subtotal: subtotalField.value, paid: paidField.value };
      row.remove();
      transferRow.remove();
      recordDeletion(index, personData);
      updateSplitBill();
    });

    paidFull.addEventListener("click", () => {
      const current = getCurrentTotalPaid();
      const billSubtotal = parseMoney($("billSubtotalInput").value);
      const amount = current ? current.amount : billSubtotal * HST_RATE;
      if (amount <= 0) return;
      getPersonRows().forEach((otherRow) => {
        if (otherRow === row) return;
        const otherPaid = otherRow.querySelector(".person-paid");
        setInputValue(otherPaid, "");
        otherPaid.classList.remove("error");
        const error = otherRow.cells[2].querySelector(".person-error");
        if (error) setError(otherPaid, error, null);
      });
      setInputValue(paidField, amount.toFixed(2));
      updateSplitBill();
    });

    attachCurrencyFormat(subtotalField);
    attachCurrencyFormat(paidField);

    const rows = getPersonRows();
    const before = Number.isInteger(insertIndex) ? rows[insertIndex] : null;
    if (before) {
      $("personsContainer").insertBefore(row, before);
      $("personsContainer").insertBefore(transferRow, before);
    } else {
      $("personsContainer").append(row, transferRow);
    }
    updateSplitBill();
    return row;
  }

  function restoreDeletedPerson(action) {
    addPersonRow(action.personData, action.index);
  }

  function undoDelete() {
    const action = undoStack.pop();
    if (!action) return;
    redoStack.push(action);
    restoreDeletedPerson(action);
    updateSplitBill();
    updateUndoRedoButtons();
  }

  function redoDelete() {
    const action = redoStack.pop();
    if (!action) return;
    const row = getPersonRows()[Math.min(action.index, getPersonRows().length - 1)];
    if (row) {
      const transferRow = row.nextElementSibling;
      row.remove();
      transferRow?.remove();
      undoStack.push(action);
    }
    updateSplitBill();
    updateUndoRedoButtons();
  }

  function planTransfers(debtors, creditors) {
    const SMALL = 500;
    const BUDGET = 100000;
    let nodes = 0;
    const memo = new Map();

    function greedy() {
      const d = debtors.map((person) => ({ ...person })).sort((a, b) => b.amount - a.amount);
      const c = creditors.map((person) => ({ ...person })).sort((a, b) => b.amount - a.amount);
      const result = [];
      let i = 0, j = 0;
      while (i < d.length && j < c.length) {
        const amount = Math.min(d[i].amount, c[j].amount);
        if (amount > 0) result.push({ from: d[i], to: c[j], amount });
        d[i].amount -= amount;
        c[j].amount -= amount;
        if (d[i].amount === 0) i++;
        if (c[j].amount === 0) j++;
      }
      return result;
    }

    function better(a, b) {
      if (!b) return true;
      if (a.small !== b.small) return a.small < b.small;
      return a.total < b.total;
    }

    function search(ds, cs) {
      if (ds.length === 0) return { transfers: [], small: 0, total: 0 };
      if (cs.length === 0 || ++nodes > BUDGET) return null;
      const key = ds.map((d) => d.idx + ":" + d.amount).sort().join(",") + "|" +
        cs.map((c) => c.idx + ":" + c.amount).sort().join(",");
      if (memo.has(key)) return memo.get(key);
      let best = null;
      const debtor = ds[0];
      for (let j = 0; j < cs.length; j++) {
        const creditor = cs[j];
        const amount = Math.min(debtor.amount, creditor.amount);
        const nextDebtors = ds.slice(1);
        if (debtor.amount > amount) nextDebtors.push({ ...debtor, amount: debtor.amount - amount });
        const nextCreditors = cs.filter((_, index) => index !== j);
        if (creditor.amount > amount) nextCreditors.push({ ...creditor, amount: creditor.amount - amount });
        const sub = search(nextDebtors, nextCreditors);
        if (sub === null) return null;
        const candidate = {
          transfers: [{ from: debtor, to: creditor, amount }, ...sub.transfers],
          small: sub.small + (amount < SMALL ? 1 : 0),
          total: sub.total + 1
        };
        if (better(candidate, best)) best = candidate;
      }
      memo.set(key, best);
      return best;
    }

    const best = search(debtors.map((person) => ({ ...person })), creditors.map((person) => ({ ...person })));
    const list = best ? best.transfers : greedy();
    const transfers = new Map();
    list.forEach((transfer) => {
      if (!transfers.has(transfer.from.idx)) transfers.set(transfer.from.idx, []);
      transfers.get(transfer.from.idx).push({ name: transfer.to.name, cents: transfer.amount });
    });
    return transfers;
  }

  function validateNames() {
    let duplicate = false;
    const inputs = getPersonRows().map((row) => row.querySelector(".person-name-input"));
    inputs.forEach((input) => {
      const value = input.value.trim().toLowerCase();
      const invalid = value !== "" && inputs.some((other) => other !== input && other.value.trim().toLowerCase() === value);
      input.classList.toggle("error", invalid);
      if (invalid) duplicate = true;
    });
    $("dupHint").classList.toggle("show", duplicate);
    namesDuplicate = duplicate;
    return duplicate;
  }

  function updateAmountOwing() {
    const billSubtotal = parseMoney($("billSubtotalInput").value);
    const rows = getPersonRows();
    document.querySelectorAll(".transfer-instructions").forEach((element) => {
      element.classList.remove("show");
      element.textContent = "";
    });

    if (billSubtotal <= 0 || rows.length === 0) {
      rows.forEach(clearOwingField);
      return;
    }

    const paidSumCents = getTotalPaidSumCents();
    const totalPaid = getCurrentTotalPaid();
    const targetCents = totalPaid
      ? Math.round(totalPaid.amount * 100)
      : Math.round(billSubtotal * HST_RATE * 100);
    const gatePass = totalPaid ? paidSumCents === targetCents : paidSumCents >= targetCents;
    if (!gatePass || paidSumCents <= 0) {
      rows.forEach(clearOwingField);
      return;
    }

    const billCents = Math.round(billSubtotal * 100);
    const subtotalSumMatches = getSubtotalSumCents() === billCents;
    const people = rows.map((row, index) => {
      const sub = parseMoney(row.querySelector(".person-subtotal").value);
      const paid = parseMoney(row.querySelector(".person-paid").value);
      const name = row.querySelector(".person-name-input").value.trim() || ("Person " + (index + 1));
      const hasSubtotal = sub > 0;
      return {
        row, idx: index, name, hasSubtotal,
        subCents: hasSubtotal ? Math.round(sub * 100) : 0,
        paidCents: paid > 0 ? Math.round(paid * 100) : 0,
        shareCents: 0, netCents: 0, participates: false
      };
    });

    const anySubtotal = people.some((person) => person.hasSubtotal);
    if (anySubtotal && !subtotalSumMatches) {
      people.forEach((person) => clearOwingField(person.row));
      return;
    }

    const evenSplit = !anySubtotal;
    people.forEach((person) => { person.participates = evenSplit ? true : person.hasSubtotal; });
    if (evenSplit) {
      const count = people.length;
      const base = Math.floor(paidSumCents / count);
      const remainder = paidSumCents - base * count;
      people.forEach((person, index) => { person.shareCents = base + (index < remainder ? 1 : 0); });
    } else {
      people.forEach((person) => {
        if (person.hasSubtotal) person.shareCents = Math.round((person.subCents / billCents) * paidSumCents);
      });
      const residual = paidSumCents - people.reduce((sum, person) => sum + person.shareCents, 0);
      if (residual !== 0) {
        let largest = people[0];
        people.forEach((person) => { if (person.shareCents > largest.shareCents) largest = person; });
        largest.shareCents += residual;
      }
    }

    people.forEach((person) => {
      person.netCents = person.participates ? person.shareCents - person.paidCents : 0;
      if (!person.participates) {
        clearOwingField(person.row);
        return;
      }
      const owingField = person.row.querySelector(".person-owing");
      const prefix = owingField.parentElement.querySelector(".currency-symbol");
      if (person.netCents < 0) {
        prefix.textContent = "-$";
        prefix.style.color = "#667eea";
        owingField.classList.add("negative");
        owingField.value = formatNumber(Math.abs(person.netCents) / 100);
      } else {
        prefix.textContent = "$";
        prefix.style.color = "";
        owingField.classList.remove("negative");
        owingField.value = formatNumber(person.netCents / 100);
      }
    });

    const netSum = people.reduce((sum, person) => sum + (person.participates ? person.netCents : 0), 0);
    if (netSum !== 0 || namesDuplicate) return;

    const debtors = people.filter((person) => person.participates && person.netCents > 0)
      .map((person) => ({ idx: person.idx, name: person.name, amount: person.netCents }));
    const creditors = people.filter((person) => person.participates && person.netCents < 0)
      .map((person) => ({ idx: person.idx, name: person.name, amount: -person.netCents }));
    const transfers = planTransfers(debtors, creditors);

    people.forEach((person) => {
      if (person.participates && person.netCents > 0 && transfers.has(person.idx)) {
        const transferNode = person.row.nextElementSibling.querySelector(".transfer-instructions");
        transferNode.innerHTML = transfers.get(person.idx).map((transfer) =>
          '<span class="transfer-name">' + escapeHtml(person.name) + '</span> transfer ' +
          '<span class="transfer-name">' + escapeHtml(transfer.name) + '</span> ' +
          '<span class="transfer-amount">$' + formatNumber(transfer.cents / 100) + '</span>.'
        ).join("<br>");
        transferNode.classList.add("show");
      }
    });
  }

  function updateProgressBars() {
    const fmt = (cents) => formatNumber(cents / 100);
    const billSubtotal = parseMoney($("billSubtotalInput").value);
    const billCents = Math.round(billSubtotal * 100);
    const subtotalTrack = $("progressTrack");

    if (billCents <= 0) {
      subtotalTrack.classList.remove("show");
    } else {
      subtotalTrack.classList.add("show");
      const subtotalSum = getSubtotalSumCents();
      const fill = $("progressFill");
      const over = $("progressOver");
      const text = $("progressText");
      const capped = Math.min((subtotalSum / billCents) * 100, 105);
      fill.style.width = capped + "%";
      if (subtotalSum === billCents) {
        fill.className = "progress-fill blue";
        over.style.display = "none";
        text.textContent = "✓ Group Subtotals: = Bill Subtotal";
      } else if (subtotalSum > billCents) {
        fill.className = "progress-fill red";
        over.className = "progress-over red";
        over.style.display = "block";
        over.style.width = (capped - 100) + "%";
        text.textContent = "Group Subtotals: Over by $" + fmt(subtotalSum - billCents) +
          " ($" + fmt(subtotalSum) + " of $" + fmt(billCents) + ")";
      } else {
        fill.className = "progress-fill red";
        over.style.display = "none";
        text.textContent = "Group Subtotals: $" + fmt(subtotalSum) + " of $" + fmt(billCents);
      }
    }

    const paidTrack = $("paidProgressTrack");
    const totalPaid = getCurrentTotalPaid();
    const targetCents = totalPaid
      ? Math.round(totalPaid.amount * 100)
      : Math.round(billSubtotal * HST_RATE * 100);
    if (targetCents <= 0) {
      paidTrack.classList.remove("show");
    } else {
      paidTrack.classList.add("show");
      const paidSum = getTotalPaidSumCents();
      const fill = $("paidProgressFill");
      const over = $("paidProgressOver");
      const text = $("paidProgressText");
      const capped = Math.min((paidSum / targetCents) * 100, 105);
      fill.style.width = capped + "%";
      if (totalPaid) {
        if (paidSum === targetCents) {
          fill.className = "progress-fill blue";
          over.style.display = "none";
          text.textContent = "✓ Group Paid: = Total Paid";
        } else if (paidSum > targetCents) {
          fill.className = "progress-fill red";
          over.className = "progress-over red";
          over.style.display = "block";
          over.style.width = (capped - 100) + "%";
          text.textContent = "Group Paid: Over by $" + fmt(paidSum - targetCents) +
            " ($" + fmt(paidSum) + " of $" + fmt(targetCents) + ")";
        } else {
          fill.className = "progress-fill red";
          over.style.display = "none";
          text.textContent = "Group Paid: $" + fmt(paidSum) + " of $" + fmt(targetCents);
        }
      } else if (paidSum >= targetCents) {
        fill.className = "progress-fill blue";
        if (paidSum > targetCents) {
          over.className = "progress-over blue";
          over.style.display = "block";
          over.style.width = (capped - 100) + "%";
        } else {
          over.style.display = "none";
        }
        text.textContent = "✓ Group Paid: >=Bill Total";
      } else {
        fill.className = "progress-fill red";
        over.style.display = "none";
        text.textContent = "Group Paid: $" + fmt(paidSum) + " of $" + fmt(targetCents);
      }
    }
  }

  function updatePaidValidation() {
    const totalPaid = getCurrentTotalPaid();
    if (!totalPaid) {
      getPersonRows().forEach((row) => row.querySelector(".person-paid").classList.remove("error"));
      return;
    }
    const over = getTotalPaidSumCents() > Math.round(totalPaid.amount * 100);
    getPersonRows().forEach((row) => {
      const input = row.querySelector(".person-paid");
      input.classList.toggle("error", over && input.value !== "");
    });
  }

  function updateSplitBill() {
    validateNames();
    updateProgressBars();
    updateAmountOwing();
    updatePaidValidation();
    $("addPersonBtn").disabled = getPersonRows().length >= 20;
    updateUndoRedoButtons();
  }

  function updateTipSelection(percent) {
    selectedTipPercent = selectedTipPercent === percent ? null : percent;
    document.querySelectorAll(".tip-box").forEach((box) => {
      box.classList.toggle("selected", Number(box.dataset.percent) === selectedTipPercent);
    });
    updateTipDisplay();
    updateSplitBill();
  }

  function addPerson() {
    if (getPersonRows().length >= 20) return;
    addPersonRow();
    const rows = getPersonRows();
    rows[rows.length - 1]?.querySelector(".person-name-input")?.focus();
  }

  function resetReceiptForManualEntry() {
    clearSelectedImage();
    resetReceiptData();
    addItem();
    $("emptyState").classList.add("hidden");
    $("receiptEditor").classList.remove("hidden");
    renderAll();
    status("Enter the receipt line items below.");
  }

  function parseReceipt(receipt) {
    // Preserve a tip the user already calculated in Step 01 before uploading.
    const previouslySelectedTip = selectedTipPercent;
    const previouslyEnteredCustomTip = $("customTipInput").value;
    resetReceiptData();
    state.merchant = receipt.merchant || "";
    state.date = receipt.date || "";
    state.extractedSubtotal = receipt.subtotal === null || receipt.subtotal === undefined
      ? null : roundMoney(receipt.subtotal);
    state.extractedTotal = receipt.total === null || receipt.total === undefined
      ? null : roundMoney(receipt.total);

    const items = Array.isArray(receipt.items) ? receipt.items : [];
    items.slice(0, 120).forEach((item) => {
      const quantity = Number(item.quantity) > 0 ? Number(item.quantity) : 1;
      const unitPrice = item.unit_price === null || item.unit_price === undefined
        ? Number(item.total || 0) / quantity
        : Number(item.unit_price);
      addItem({ name: item.name || "Item", quantity, unitPrice });
    });
    if (!state.items.length) addItem();

    state.tax = Math.max(0, roundMoney(receipt.tax || 0));
    state.tip = Math.max(0, roundMoney(receipt.tip || 0));
    state.adjustment = roundMoney(Number(receipt.fees || 0) - Number(receipt.discounts || 0));
    state.notes = Array.isArray(receipt.notes) ? receipt.notes.map(String).slice(0, 12) : [];
    state.currency = "CAD";

    if (previouslySelectedTip !== null || parseMoney(previouslyEnteredCustomTip) > 0) {
      selectedTipPercent = previouslySelectedTip;
      setInputValue($("customTipInput"), previouslyEnteredCustomTip);
    } else {
      selectedTipPercent = null;
      setInputValue($("customTipInput"), state.tip > 0 ? state.tip.toFixed(2) : "");
    }
    document.querySelectorAll(".tip-box").forEach((box) => {
      box.classList.toggle("selected", Number(box.dataset.percent) === selectedTipPercent);
    });
    $("emptyState").classList.add("hidden");
    $("receiptEditor").classList.remove("hidden");
    renderAll();
    updateTipDisplay();
    updateSplitBill();
  }

  async function scanReceipt() {
    const url = endpoint();
    if (!url) {
      status("The receipt service is unavailable on this page. Reload and try again.", "error");
      return;
    }
    if (!state.images.length) return;

    // Open the login window synchronously from the scan click, preserving this page.
    let authWindow = null;
    if (state.authenticated !== true) {
      authWindow = window.open("about:blank", "receiptsCloudflareAccess", "popup,width=520,height=720");
    }
    if (!await authenticateBeforeScan(authWindow)) return;

    const button = $("scanButton");
    button.disabled = true;
    button.classList.add("loading");
    button.querySelector(".button-label").textContent = "Reading receipt…";
    $("newReceiptButton").disabled = true;
    $("backReceiptButton").disabled = true;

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
          ? "AI is reading section " + sectionNumber + " of " + state.images.length + "…"
          : "AI is reading the receipt. This may take a little while.");

        const response = await fetch(url + "/api/receipt", {
          method: "POST",
          headers,
          credentials: "include",
          body: JSON.stringify({
            image: state.images[index],
            section: { index: sectionNumber, total: state.images.length }
          })
        });

        const contentType = response.headers.get("content-type") || "";
        const isJson = /application\/json/i.test(contentType);
        const payload = isJson ? await response.json().catch(() => ({})) : {};
        if (response.status === 405 || response.redirected || !isJson ||
            (response.status === 401 && /sign.?in|cloudflare access/i.test(payload.error || ""))) {
          state.authenticated = false;
          throw new Error("Your Cloudflare sign-in session has expired. Tap Scan receipt to sign in again.");
        }
        if (!response.ok) {
          throw new Error(payload.error || ("Receipt section " + sectionNumber + " failed (" + response.status + ")."));
        }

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
          const occurrence = currentSectionCounts.get(key) || 0;
          currentSectionCounts.set(key, occurrence + 1);
          if (index > 0 && occurrence < (previousSectionCounts.get(key) || 0)) return;
          combined.items.push(item);
        });
        previousSectionCounts = currentSectionCounts;

        ["merchant", "date", "currency"].forEach((field) => {
          if (receipt[field] !== null && receipt[field] !== undefined && receipt[field] !== "") {
            combined[field] ||= receipt[field];
          }
        });
        Object.keys(sectionAmounts).forEach((field) => {
          const amount = Number(receipt[field]);
          if (receipt[field] === null || receipt[field] === undefined || receipt[field] === "" || !Number.isFinite(amount)) return;
          const values = sectionAmounts[field];
          if (!values.length || values[values.length - 1] !== amount) values.push(amount);
        });
        if (Array.isArray(receipt.notes)) {
          receipt.notes.forEach((note) => combined.notes.push(
            state.images.length > 1 ? "Section " + sectionNumber + ": " + String(note) : String(note)
          ));
        }

        Object.keys(sectionAmounts).forEach((field) => {
          const values = sectionAmounts[field];
          if (values.length) combined[field] = Math.round(values.reduce((sum, value) => sum + value, 0) * 100) / 100;
        });
        parseReceipt(combined);
        status(state.images.length > 1
          ? "Section " + sectionNumber + " of " + state.images.length + " complete — " + combined.items.length + " items recovered. Reading next section…"
          : "Receipt read — " + combined.items.length + " items recovered. Preparing review…");
      }

      Object.keys(sectionAmounts).forEach((field) => {
        const values = sectionAmounts[field];
        if (values.length) combined[field] = Math.round(values.reduce((sum, value) => sum + value, 0) * 100) / 100;
      });
      if (!combined.items.length) throw new Error("No receipt line items were found. Try a closer photo.");
      parseReceipt(combined);
      status(state.images.length > 1
        ? "Receipt scanned across " + state.images.length + " sections. Verify the extracted amounts before splitting."
        : "Receipt scanned. Verify the extracted amounts before splitting.", "success");
      toast("Receipt extracted. Review the details.");
    } catch (error) {
      if (combined.items.length) {
        parseReceipt(combined);
        const failedSection = (String(error.message || "").match(/section (\d+)/i) || [])[1];
        const partialMessage = failedSection
          ? "Section " + failedSection + " failed. Your " + combined.items.length + " earlier items are available to review. "
          : "Scanning stopped. Your " + combined.items.length + " extracted items are available to review. ";
        status(partialMessage + (error.message || "The remaining receipt sections could not be read."), "error");
      } else {
        status(error.message || "Scan failed. Check the Worker URL and try again.", "error");
      }
    } finally {
      $("receiptEditor").style.pointerEvents = "";
      $("receiptEditor").removeAttribute("aria-busy");
      button.disabled = !state.images.length;
      button.classList.remove("loading");
      $("newReceiptButton").disabled = false;
      $("backReceiptButton").disabled = false;
      button.querySelector(".button-label").textContent = "Scan receipt with AI";
    }
  }

  function startFromAccessCallback() {
    const returnedFromAccess = new URLSearchParams(window.location.search).get("access") === "verified";
    if (!returnedFromAccess) return;
    window.history.replaceState({}, "", window.location.pathname + window.location.hash);
    try {
      if (window.opener && !window.opener.closed) {
        window.opener.postMessage({ type: "receipts-access-verified" }, window.location.origin);
        window.close();
      }
    } catch (_) {}
  }

  $("cameraButton").addEventListener("click", openCamera);
  $("chooseButton").addEventListener("click", () => $("fileInput").click());
  $("fileInput").addEventListener("change", (event) => chooseFile(event.target.files?.[0]));
  $("closeCameraButton").addEventListener("click", closeCamera);
  $("cancelCameraButton").addEventListener("click", closeCamera);
  $("capturePhotoButton").addEventListener("click", capturePhoto);
  $("cameraModal").addEventListener("click", (event) => {
    if (event.target === $("cameraModal")) closeCamera();
  });
  $("removeImageButton").addEventListener("click", clearImage);
  $("scanButton").addEventListener("click", scanReceipt);
  $("newReceiptButton").addEventListener("click", startNewReceipt);
  $("backReceiptButton").addEventListener("click", restorePreviousReceipt);
  $("manualEntryButton").addEventListener("click", resetReceiptForManualEntry);
  $("addItemButton").addEventListener("click", () => {
    addItem();
    renderItems();
    renderTotals();
    $("itemsList").lastElementChild?.querySelector(".item-name")?.focus();
  });
  $("merchantInput").addEventListener("change", (event) => state.merchant = event.target.value.trim());
  $("dateInput").addEventListener("change", (event) => state.date = event.target.value.trim());
  $("taxInput").addEventListener("change", () => updateCharge("taxInput", "tax"));
  $("tipInput").addEventListener("change", () => updateCharge("tipInput", "tip"));
  $("adjustmentInput").addEventListener("change", () => updateCharge("adjustmentInput", "adjustment"));

  $("billSubtotalInput").addEventListener("input", handleBillSubtotalInput);
  $("billTotalInput").addEventListener("input", handleBillTotalInput);
  $("customTipInput").addEventListener("input", handleCustomTipInput);
  attachCurrencyFormat($("billSubtotalInput"));
  attachCurrencyFormat($("billTotalInput"));
  attachCurrencyFormat($("customTipInput"));

  document.querySelectorAll(".tip-box").forEach((box) => {
    box.addEventListener("click", () => updateTipSelection(Number(box.dataset.percent)));
  });

  $("addPersonBtn").addEventListener("click", addPerson);
  $("undoBtn").addEventListener("click", undoDelete);
  $("redoBtn").addEventListener("click", redoDelete);

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeCamera();
  });
  window.addEventListener("message", (event) => {
    if (event.origin !== window.location.origin || event.data?.type !== "receipts-access-verified") return;
    refreshAccessStatus();
  });

  setCurrencySymbols();
  addPersonRow();
  addPersonRow();
  updateUndoRedoButtons();
  updateTipDisplay();
  updateSplitBill();
  updateReceiptNavigation();
  startFromAccessCallback();
  refreshAccessStatus();
})();