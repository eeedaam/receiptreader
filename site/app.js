(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const MAX_AMOUNT = 9999.99;
  const MAX_SUBTOTAL = 9999.99;
  const MAX_LINE_TOTAL = MAX_AMOUNT * 100;
  const MAX_IMAGE_PIXELS = 40_000_000;
  const SETTINGS_KEY = "receiptreader.preferences.v1";
  const CURRENCY_SYMBOLS = ["$", "€", "£", "¥", "₩", "₹", "₽", "₺"];
  function loadPreferences() {
    const defaults = { theme: "light", currencySymbol: "$", taxRate: 13 };
    try {
      const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
      return {
        theme: saved.theme === "dark" ? "dark" : "light",
        currencySymbol: CURRENCY_SYMBOLS.includes(saved.currencySymbol) ? saved.currencySymbol : "$",
        taxRate: Number.isFinite(Number(saved.taxRate)) && Number(saved.taxRate) >= 0 && Number(saved.taxRate) <= 100
          ? Math.round(Number(saved.taxRate) * 100) / 100 : 13
      };
    } catch (_) { return defaults; }
  }
  const preferences = loadPreferences();
  const state = {
    apiUrl: window.RECEIPT_SPLITTER_CONFIG?.apiUrl || "https://api.receipts.adamhare.ca",
    authenticated: null,
    images: [], previewUrl: null, merchant: "", date: "", currency: "CAD",
    theme: preferences.theme, currencySymbol: preferences.currencySymbol, taxRate: preferences.taxRate,
    items: [], tax: 0, tip: 0, adjustment: 0, workflowStarted: false,
    manualEstimateSubtotal: null, manualEstimateTotal: null,
    extractedSubtotal: null, extractedTax: null, extractedTotal: null, notes: []
  };

  const roundMoney = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const toCents = (n) => Math.round(roundMoney(n) * 100);
  const itemTotal = (item) => {
    const value = item.lineTotal !== null && item.lineTotal !== undefined
      ? Number(item.lineTotal) : Number(item.quantity) * Number(item.unitPrice);
    return Number.isFinite(value) ? roundMoney(Math.max(0, Math.min(MAX_LINE_TOTAL, value))) : 0;
  };
  const itemTaxCents = (item) => item.taxable === false ? 0 : Math.round(itemTotal(item) * 100 * state.taxRate / 100);
  function recalculateItemTax() {
    state.tax = roundMoney(state.items.reduce((sum, item) => sum + itemTaxCents(item), 0) / 100);
  }
  const subtotal = () => roundMoney(state.items.reduce((sum, item) => sum + itemTotal(item), 0));
  const receiptTotal = () => roundMoney(subtotal() + state.tax + state.tip + state.adjustment);
  const money = (n) => (Number(n) < 0 ? "-" : "") + symbol() + formatNumber(Math.abs(roundMoney(n)));
  const symbol = () => state.currencySymbol;
  const newId = () => Math.random().toString(36).slice(2);
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let toastTimer;
  let cameraStream = null;
  let receiptSnapshot = null;
  let selectedTipPercent = null;
  let receiptTipEditing = false;
  let personSequence = 0;
  let namesDuplicate = false;
  let selectedPersonId = null;
  const PERSON_ANIMALS = ["🐻", "🐼", "🦊", "🐸", "🐵", "🐨", "🐯", "🐰", "🐶", "🐱",
    "🦁", "🐷", "🐮", "🐧", "🦉", "🐢", "🦄", "🐙", "🦝", "🦒"];
  function getAvailablePersonAvatar(preferred, name) {
    const used = new Set(getPersonRows().map((card) => card.dataset.avatar).filter(Boolean));
    if (preferred && PERSON_ANIMALS.includes(preferred) && !used.has(preferred)) return preferred;
    const available = PERSON_ANIMALS.filter((animal) => !used.has(animal));
    if (!available.length) return String(name || "?").trim().charAt(0).toLocaleUpperCase() || "?";
    return available[Math.floor(Math.random() * available.length)];
  }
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
    const previous = (input.dataset.prevValue || "").replace(/,/g, "");
    let value = input.value.replace(/,/g, "").replace(/[^0-9.]/g, "");
    const firstDot = value.indexOf(".");
    if (firstDot !== -1) value = value.slice(0, firstDot + 1) + value.slice(firstDot + 1).replace(/\./g, "");
    const parts = value.split(".");
    parts[0] = parts[0].replace(/^0+(?=\d)/, "");
    if (!parts[0] && parts.length > 1) parts[0] = "0";
    if (parts.length > 1) parts[1] = parts[1].slice(0, 2);
    value = parts.join(".");
    if (value.startsWith(".")) value = "0" + value;
    const max = Number(input.dataset.max) || MAX_AMOUNT;
    if (value !== "" && Number(value) > max) value = previous;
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
    if (num > max) return { valid: false, message: "Maximum " + symbol() + formatNumber(max) };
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
    document.querySelectorAll(".currency-symbol").forEach((element) => {
      element.textContent = (element.textContent.trim().startsWith("-") ? "-" : "") + symbol();
    });
    ["currencySymbol", "currencySymbolTip", "currencySymbolAdj"].forEach((id) => {
      if ($(id)) $(id).textContent = symbol();
    });
  }

  function savePreferences() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({
        theme: state.theme, currencySymbol: state.currencySymbol, taxRate: state.taxRate
      }));
    } catch (_) {}
  }

  function applyTheme() {
    document.body.dataset.theme = state.theme;
    $("themeSelect").value = state.theme;
  }

  function openSettings() {
    $("themeSelect").value = state.theme;
    $("currencySelect").value = state.currencySymbol;
    $("taxRateInput").value = String(state.taxRate);
    $("taxRateError").textContent = "";
    $("settingsModal").classList.remove("hidden");
  }

  function closeSettings() {
    $("settingsModal").classList.add("hidden");
  }

  function updateCurrencyPreference(value) {
    if (!CURRENCY_SYMBOLS.includes(value)) return;
    state.currencySymbol = value;
    savePreferences();
    setCurrencySymbols();
    renderTotals();
    updateTipDisplay();
    updateSplitBill();
  }

  function updateTaxPreference(value) {
    const raw = String(value).trim();
    const validFormat = /^\d{1,3}(?:\.\d{0,2})?$/.test(raw);
    const rate = Number(raw);
    if (!validFormat || !Number.isFinite(rate) || rate < 0 || rate > 100) {
      $("taxRateError").textContent = "Enter a rate from 0 to 100, with up to two decimal places.";
      return false;
    }
    state.taxRate = Math.round(rate * 100) / 100;
    if (state.manualEstimateSubtotal !== null) {
      state.manualEstimateTotal = roundMoney(state.manualEstimateSubtotal * (1 + state.taxRate / 100));
      setInputValue($("billTotalInput"), formatNumber(state.manualEstimateTotal));
    }
    recalculateItemTax();
    savePreferences();
    $("taxRateError").textContent = "";
    renderTotals();
    syncBillCalculatorFromReceipt();
    updateTipDisplay();
    updateSplitBill();
    return true;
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
    const rawLineTotal = data.lineTotal;
    const numericLineTotal = rawLineTotal === null || rawLineTotal === undefined ? null : Number(rawLineTotal);
    const lineTotal = numericLineTotal !== null && Number.isFinite(numericLineTotal)
      ? Math.max(0, Math.min(MAX_LINE_TOTAL, roundMoney(numericLineTotal)))
      : null;
    state.items.push({
      id: newId(),
      name: String(data.name || "New item").slice(0, 160),
      quantity: Math.max(1, Math.min(100, Math.round(Number(data.quantity) || 1))),
      unitPrice: Math.max(0, Math.min(MAX_AMOUNT, roundMoney(data.unitPrice))),
      lineTotal,
      taxable: data.taxable !== false,
      assignedTo: Array.isArray(data.assignedTo) ? [...new Set(data.assignedTo)] : []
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
    state.manualEstimateSubtotal = null;
    state.manualEstimateTotal = null;
    state.extractedSubtotal = null;
    state.extractedTax = null;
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
    $("cameraInput").value = "";
    $("scanButton").disabled = true;
  }

  function hasReceiptData() {
    return state.workflowStarted || state.images.length > 0 || state.items.length > 0 ||
      Boolean(state.merchant || state.date || state.tax || state.tip || state.adjustment) ||
      !$("receiptEditor").classList.contains("hidden");
  }

  function updateReceiptNavigation() {
    const started = state.workflowStarted;
    const hasItems = state.items.length > 0;
    $("tipPanel").classList.toggle("hidden", !started);
    $("receiptDetailsSection").classList.toggle("hidden", !started);
    $("peopleSection").classList.toggle("hidden", !started);
    $("manualEntry").classList.toggle("hidden", started);
    $("uploadActions").classList.toggle("hidden", hasItems);
    $("scanButton").classList.toggle("hidden", hasItems);
    $("newReceiptButton").classList.toggle("hidden", !hasReceiptData());
    $("backReceiptButton").classList.toggle("hidden", !receiptSnapshot);
  }

  function capturePeople() {
    return getPersonRows().map((row) => ({
      personId: row.dataset.personId,
      avatar: row.dataset.avatar,
      paidFull: row.dataset.paidFull === "true",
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
      items: state.items.map((item) => ({ ...item, assignedTo: [...(item.assignedTo || [])] })),
      tax: state.tax,
      manualEstimateSubtotal: state.manualEstimateSubtotal,
      manualEstimateTotal: state.manualEstimateTotal,
      extractedTax: state.extractedTax,
      tip: state.tip,
      adjustment: state.adjustment,
      extractedSubtotal: state.extractedSubtotal,
      extractedTotal: state.extractedTotal,
      notes: [...state.notes],
      workflowStarted: state.workflowStarted,
      editorVisible: !$("receiptEditor").classList.contains("hidden"),
      scanStatus: $("scanStatus").textContent,
      scanStatusKind: $("scanStatus").className.replace(/^scan-status\s*/, ""),
      billSubtotal: $("billSubtotalInput").value,
      billTotal: $("billTotalInput").value,
      customTip: $("customTipInput").value,
      selectedTipPercent,
      people: capturePeople(),
      selectedPersonId,
      personSequence
    };
  }

  function resetBillCalculator() {
    selectedTipPercent = null;
    setInputValue($("billSubtotalInput"), "");
    setInputValue($("billTotalInput"), "");
    setInputValue($("customTipInput"), "");
    state.manualEstimateSubtotal = null;
    state.manualEstimateTotal = null;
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
    selectedPersonId = null;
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
    state.workflowStarted = false;
    $("fileInput").value = "";
    $("cameraInput").value = "";
    $("imagePreview").removeAttribute("src");
    $("imagePreviewWrap").classList.add("hidden");
    $("scanButton").disabled = true;
    $("receiptEditor").classList.add("hidden");
    $("emptyState").textContent = "Receipt details will appear here after scanning, or enter them manually.";
    $("emptyState").classList.remove("hidden");
    resetBillCalculator();
    resetPeople();
    status("Take a photo, choose a receipt image, or enter the details manually.");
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
    state.items = snapshot.items.map((item) => ({ ...item, assignedTo: [...(item.assignedTo || [])] }));
    state.tax = snapshot.tax;
    state.manualEstimateSubtotal = snapshot.manualEstimateSubtotal ?? null;
    state.manualEstimateTotal = snapshot.manualEstimateTotal ?? null;
    state.extractedTax = snapshot.extractedTax;
    state.tip = snapshot.tip;
    state.adjustment = snapshot.adjustment;
    state.extractedSubtotal = snapshot.extractedSubtotal;
    state.extractedTotal = snapshot.extractedTotal;
    state.notes = [...snapshot.notes];
    state.workflowStarted = snapshot.workflowStarted;
    $("fileInput").value = "";
    $("cameraInput").value = "";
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
    selectedPersonId = snapshot.selectedPersonId || null;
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
    renderTotals();
    updateSplitBill();
    status(snapshot.scanStatus, snapshot.scanStatusKind);
    updateReceiptNavigation();
  }

  async function makeImageSections(file) {
    if (!file || !["image/jpeg", "image/png", "image/webp"].includes(file.type)) throw new Error("Use a JPG, PNG, or WebP image.");
    if (file.size > 10 * 1024 * 1024) throw new Error("Image must be smaller than 10 MB.");
    const bitmap = await createImageBitmap(file);
    try {
      if (!Number.isFinite(bitmap.width * bitmap.height) ||
          bitmap.width < 1 || bitmap.height < 1 ||
          bitmap.width * bitmap.height > MAX_IMAGE_PIXELS) {
        throw new Error("This image has too many pixels to process. Resize it or take a lower-resolution photo.");
      }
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
    if (state.items.length) {
      toast("Select New receipt before choosing another image.");
      return;
    }
    makeImageSections(file).then((sections) => {
      state.images = sections;
      state.workflowStarted = true;
      if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
      state.previewUrl = URL.createObjectURL(file);
      $("imagePreview").src = state.previewUrl;
      $("imagePreviewWrap").classList.remove("hidden");
      $("scanButton").disabled = false;
      status(sections.length > 1
        ? "Image ready. It will be scanned in " + sections.length + " overlapping sections."
        : "Image ready. Select Scan receipt with AI to extract items.");
      updateReceiptNavigation();
      $("tipPanel").scrollIntoView({ behavior: "smooth", block: "start" });
    }).catch((error) => {
      clearSelectedImage();
      state.workflowStarted = false;
      status(error.message || "Could not read the image.", "error");
      updateReceiptNavigation();
      toast(error.message || "Could not read the image.");
    });
  }

  function clearImage() {
    clearSelectedImage();
    if (!state.items.length) state.workflowStarted = false;
    status("Take a photo or choose a receipt image to begin.");
    updateReceiptNavigation();
  }

  function renderItems() {
    const list = $("itemsList");
    list.replaceChildren();
    const people = getPersonRows();

    state.items.forEach((item) => {
      if (!Array.isArray(item.assignedTo)) item.assignedTo = [];
      const row = node("div", "item-row");
      row.dataset.itemId = item.id;
      row.classList.toggle("person-item-highlight", Boolean(selectedPersonId && item.assignedTo.includes(selectedPersonId)));

      const name = node("input", "item-name");
      name.value = item.name;
      name.maxLength = 160;
      name.setAttribute("aria-label", "Item name");
      name.addEventListener("input", () => {
        item.name = name.value;
        syncBillCalculatorFromReceipt();
        updatePersonCards();
        updateItemEstimateProgress();
      });
      name.addEventListener("change", () => {
        item.name = name.value.trim() || "Unnamed item";
        renderTotals();
        updatePersonCards();
      });

      const quantity = node("input", "item-qty");
      quantity.type = "text";
      quantity.inputMode = "numeric";
      quantity.pattern = "[0-9]*";
      quantity.min = "1";
      quantity.max = "100";
      quantity.value = String(item.quantity);
      quantity.dataset.prevValue = String(item.quantity);
      quantity.setAttribute("aria-label", "Quantity, 1 to 100");
      quantity.addEventListener("input", () => {
        let value = quantity.value;
        if (value === "") return;
        if (!/^\d+$/.test(value)) {
          quantity.value = quantity.dataset.prevValue || String(item.quantity);
          return;
        }
        value = value.replace(/^0+(?=\d)/, "");
        const number = Number(value);
        if (!Number.isInteger(number) || number < 1 || number > 100) {
          quantity.value = quantity.dataset.prevValue || String(item.quantity);
          return;
        }
        quantity.value = value;
        quantity.dataset.prevValue = value;
      });
      quantity.addEventListener("change", () => {
        const value = Number(quantity.value);
        if (!Number.isInteger(value) || value < 1 || value > 100) {
          quantity.value = String(item.quantity);
          return;
        }
        item.quantity = value;
        item.lineTotal = null;
        quantity.dataset.prevValue = String(value);
        renderTotals();
      });

      const price = node("input", "item-price");
      price.type = "text";
      price.inputMode = "decimal";
      price.autocomplete = "off";
      price.dataset.max = String(MAX_AMOUNT);
      price.value = item.unitPrice > 0 ? formatNumber(item.unitPrice) : "";
      price.placeholder = "0.00";
      price.dataset.prevValue = price.value;
      price.setAttribute("aria-label", "Price per item");
      price.addEventListener("focus", () => {
        // Start a fresh entry when the price is zero; select existing amounts for quick replacement.
        if (parseMoney(price.value) === 0) {
          price.value = "";
          price.dataset.prevValue = "";
        } else {
          requestAnimationFrame(() => price.select());
        }
      });
      price.addEventListener("input", () => filterNumericInput(price));
      price.addEventListener("change", () => {
        const validation = validateAmount(price.value, MAX_AMOUNT);
        if (!validation.valid) {
          price.value = item.unitPrice.toFixed(2);
          price.dataset.prevValue = price.value;
          return;
        }
        item.unitPrice = roundMoney(validation.value || 0);
        item.lineTotal = null;
        recalculateItemTax();
        renderTotals();
      });
      attachCurrencyFormat(price);

      const taxLabel = node("label", "item-tax-control");
      const taxable = node("input", "item-tax-checkbox");
      taxable.type = "checkbox";
      taxable.checked = item.taxable !== false;
      taxable.setAttribute("aria-label", "Tax applies to " + item.name);
      taxLabel.append(taxable, node("span", "", "Tax"));
      taxable.addEventListener("change", () => {
        item.taxable = taxable.checked;
        recalculateItemTax();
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
      row.append(name, quantity, price, taxLabel, remove);

      const tags = node("div", "item-tags");
      tags.classList.toggle("person-item-tags-highlight", Boolean(selectedPersonId && item.assignedTo.includes(selectedPersonId)));
      tags.append(node("span", "item-tags-label", "SHARED WITH"));
      if (!people.length) tags.append(node("span", "item-tags-empty", "Add people in Split Bill"));
      people.forEach((personRow, index) => {
        const personId = personRow.dataset.personId;
        const personName = personRow.querySelector(".person-name-input").value.trim() || ("Person " + (index + 1));
        const selected = item.assignedTo.includes(personId);
        const avatar = personRow.dataset.avatar || personName.charAt(0).toUpperCase();
        const tag = node("button", "item-person-tag" + (selected ? " selected" : ""), avatar + " " + personName);
        tag.type = "button";
        tag.setAttribute("aria-label", (selected ? "Remove " : "Assign ") + personName + " to " + item.name);
        tag.setAttribute("aria-pressed", selected ? "true" : "false");
        tag.addEventListener("click", () => {
          if (item.assignedTo.includes(personId)) item.assignedTo = item.assignedTo.filter((id) => id !== personId);
          else item.assignedTo.push(personId);
          renderItems();
          updateSplitBill();
        });
        tags.append(tag);
      });
      list.append(row, tags);
    });
  }

  function hasEnteredItems() {
    return state.items.some((item) => {
      const name = String(item.name || "").trim();
      return itemTotal(item) > 0 || (name !== "" && name.toLowerCase() !== "new item");
    });
  }

  function getItemsTotalIncludingTaxCents() {
    return state.items.reduce((sum, item) => sum + toCents(itemTotal(item)) + itemTaxCents(item), 0);
  }

  function updateItemEstimateProgress() {
    const track = $("itemsMatchProgressTrack");
    const hasEstimate = state.manualEstimateTotal !== null;
    const hasItems = hasEnteredItems();
    $("copyItemsButton").disabled = !hasItems;
    if (!hasEstimate || !hasItems) {
      track.classList.add("hidden");
      track.classList.remove("show");
      return;
    }

    track.classList.remove("hidden");
    track.classList.add("show");
    const expectedCents = toCents(state.manualEstimateTotal);
    const actualCents = getItemsTotalIncludingTaxCents();
    const fill = $("itemsMatchProgressFill");
    const text = $("itemsMatchProgressText");
    const percentage = expectedCents > 0 ? Math.min(100, actualCents / expectedCents * 100) : 0;
    fill.style.width = percentage + "%";

    if (actualCents === expectedCents) {
      fill.className = "progress-fill green";
      text.textContent = "✓ Item total (including tax) matches estimated total: " + symbol() + formatNumber(actualCents / 100);
    } else {
      fill.className = "progress-fill red";
      text.textContent = actualCents > expectedCents
        ? "Items are over estimated total by " + symbol() + formatNumber((actualCents - expectedCents) / 100) +
          " (" + symbol() + formatNumber(actualCents / 100) + " of " + symbol() + formatNumber(expectedCents / 100) + ")"
         : "Item total (including tax): " + symbol() + formatNumber(actualCents / 100) +
          " of estimated " + symbol() + formatNumber(expectedCents / 100);
    }
  }

  function syncBillCalculatorFromReceipt() {
    const subtotalInput = $("billSubtotalInput");
    const totalInput = $("billTotalInput");
    const hasItems = hasEnteredItems();

    if (state.manualEstimateTotal !== null) {
      // Keep a manually entered estimate unchanged while Step 03 items are added.
      subtotalInput.readOnly = hasItems;
      totalInput.readOnly = hasItems;
    } else if (hasItems) {
      const billSubtotal = subtotal();
      setInputValue(subtotalInput, formatNumber(billSubtotal));
      setInputValue(totalInput, formatNumber(billSubtotal + state.tax));
      subtotalInput.readOnly = true;
      totalInput.readOnly = true;
    } else {
      subtotalInput.readOnly = false;
      totalInput.readOnly = false;
    }

    updateItemEstimateProgress();
    updateTipDisplay();
  }

  function renderTotals() {
    recalculateItemTax();
    $("itemsSubtotal").textContent = money(subtotal());
    $("taxInput").value = formatNumber(state.tax);
    if (!receiptTipEditing) $("tipInput").value = formatNumber(state.tip);
    $("tipInput").readOnly = !receiptTipEditing && (parseMoney($("customTipInput").value) > 0 || selectedTipPercent !== null);
    $("adjustmentInput").value = formatNumber(state.adjustment);
    $("grandTotal").textContent = money(receiptTotal());

    const messages = [...state.notes];
    if (state.extractedSubtotal !== null && Math.abs(subtotal() - state.extractedSubtotal) > 0.02) {
      messages.push("Edited item subtotal differs from the amount extracted from the receipt. Check quantities and prices.");
    }
    if (state.extractedTax !== null && Math.abs(state.tax - state.extractedTax) > 0.02) {
      messages.push("Tax calculated from the checked items differs from the tax printed on the receipt. Review each Tax checkbox.");
    }
    if (state.extractedTotal !== null && Math.abs(receiptTotal() - state.extractedTotal) > 0.02) {
      messages.push("Calculated receipt total differs from the printed total by " +
        money(Math.abs(receiptTotal() - state.extractedTotal)) + ". Verify tax, tip, fees, and discounts.");
    }
    $("receiptNote").textContent = [...new Set(messages)].join(" ");
    $("receiptNote").classList.toggle("hidden", !messages.length);
    syncBillCalculatorFromReceipt();
    syncPersonTotalsFromTags();
    updatePersonCards();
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
    state[key] = roundMoney(Math.max(-MAX_AMOUNT, Math.min(value, MAX_AMOUNT)));
    renderTotals();
  }

  function clearTipSuggestions() {
    [10, 12, 15, 18].forEach((percent) => {
      $("tip" + percent + "-amount").textContent = "(" + symbol() + "0.00)";
      $("tip" + percent + "-total").textContent = symbol() + "0.00";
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
      display.textContent = "Custom Tip is " + symbol() + formatNumber(Math.abs(difference)) + " " + direction + " than the suggested.";
    }
    display.classList.add("show");
  }

  function getCurrentTotalBeforeTip() {
    if (state.manualEstimateTotal !== null) {
      return roundMoney(state.manualEstimateTotal + state.adjustment);
    }
    if (hasEnteredItems()) {
      return roundMoney(subtotal() + state.tax + state.adjustment);
    }
    const enteredSubtotal = parseMoney($("billSubtotalInput").value);
    const enteredTotal = parseMoney($("billTotalInput").value);
    if (enteredTotal > 0) return roundMoney(enteredTotal + state.adjustment);
    return enteredSubtotal > 0
      ? roundMoney(enteredSubtotal * (1 + state.taxRate / 100) + state.adjustment)
      : 0;
  }

  function getCurrentTotalPaid() {
    const beforeTip = getCurrentTotalBeforeTip();
    if (beforeTip <= 0) return null;
    return {
      amount: roundMoney(beforeTip + state.tip),
      source: state.manualEstimateTotal !== null ? "Estimated total" : "Receipt total"
    };
  }

  function updateTipDisplay() {
    const billSubtotal = parseMoney($("billSubtotalInput").value);
    [10, 12, 15, 18].forEach((percent) => {
      const tipAmount = roundMoney(billSubtotal * (percent / 100));
      const totalPaid = roundMoney(getCurrentTotalBeforeTip() + tipAmount);
      $("tip" + percent + "-amount").textContent = "(" + symbol() + formatNumber(tipAmount) + ")";
      $("tip" + percent + "-total").textContent = symbol() + formatNumber(totalPaid);
    });

    const customTip = parseMoney($("customTipInput").value);
    const suggestedTip = selectedTipPercent ? billSubtotal * (selectedTipPercent / 100) : 0;
    state.tip = roundMoney(customTip > 0 ? customTip : suggestedTip);
    if (!receiptTipEditing) $("tipInput").value = formatNumber(state.tip);
    $("tipInput").readOnly = !receiptTipEditing && (customTip > 0 || selectedTipPercent !== null);
    $("grandTotal").textContent = money(receiptTotal());

    document.querySelector(".tips-grid").classList.toggle("custom-active", customTip > 0);
    $("tipPercent").textContent = billSubtotal > 0 && customTip > 0
      ? ((customTip / billSubtotal) * 100).toFixed(2) + "%"
      : "0.00%";
    updateDifference();

    const result = getCurrentTotalPaid();
    if (!result) $("totalPaidHighlight").classList.remove("show");
    else {
      $("highlightTotalPaid").textContent = symbol() + formatNumber(result.amount);
      $("totalPaidInfo").textContent = "(includes per-item tax and " + (state.tip > 0 ? "tip" : "no tip") + ")";
      $("totalPaidHighlight").classList.add("show");
    }
    updateSplitBill();
  }

  function handleBillSubtotalInput() {
    const input = $("billSubtotalInput");
    filterNumericInput(input);
    const validation = validateAmount(input.value, MAX_SUBTOTAL);
    setError(input, $("billSubtotalError"), validation.valid ? null : validation.message);
    if (!validation.valid) return;

    if (input.value === "") {
      state.manualEstimateSubtotal = null;
      state.manualEstimateTotal = null;
      setInputValue($("billTotalInput"), "");
    } else {
      state.manualEstimateSubtotal = roundMoney(validation.value);
      state.manualEstimateTotal = roundMoney(state.manualEstimateSubtotal * (1 + state.taxRate / 100));
      setInputValue($("billTotalInput"), formatNumber(state.manualEstimateTotal));
    }
    updateTipDisplay();
    updateSplitBill();
    updateItemEstimateProgress();
  }

  function handleBillTotalInput() {
    const input = $("billTotalInput");
    filterNumericInput(input);
    const validation = validateAmount(input.value, MAX_AMOUNT);
    setError(input, $("billTotalError"), validation.valid ? null : validation.message);
    if (!validation.valid) return;

    if (input.value === "") {
      state.manualEstimateSubtotal = null;
      state.manualEstimateTotal = null;
      setInputValue($("billSubtotalInput"), "");
    } else {
      state.manualEstimateTotal = roundMoney(validation.value);
      state.manualEstimateSubtotal = roundMoney(state.manualEstimateTotal / (1 + state.taxRate / 100));
      setInputValue($("billSubtotalInput"), formatNumber(state.manualEstimateSubtotal));
    }
    updateTipDisplay();
    updateSplitBill();
    updateItemEstimateProgress();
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
    prefix.textContent = symbol();
    prefix.style.color = "";
  }

  function getPersonRows() {
    return Array.from(document.querySelectorAll("#personsContainer .person-row"));
  }

  function selectPerson(personId, scrollToItem = true) {
    selectedPersonId = selectedPersonId === personId && scrollToItem ? null : personId;
    getPersonRows().forEach((card) => {
      const selected = card.dataset.personId === selectedPersonId;
      card.classList.toggle("selected", selected);
      card.setAttribute("aria-pressed", selected ? "true" : "false");
    });
    renderItems();
    if (selectedPersonId && scrollToItem) {
      const target = Array.from($("itemsList").querySelectorAll(".item-row"))
        .find((itemRow) => itemRow.classList.contains("person-item-highlight"));
      target?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }

  function updatePersonCards() {
    getPersonRows().forEach((card) => {
      const personId = card.dataset.personId;
      const assignedItems = state.items.filter((item) =>
        Array.isArray(item.assignedTo) && item.assignedTo.includes(personId));
      const count = card.querySelector(".person-item-count");
      const list = card.querySelector(".person-item-list");
      count.textContent = assignedItems.length + (assignedItems.length === 1 ? " item" : " items");
      list.replaceChildren();

      if (!assignedItems.length) {
        list.append(node("div", "person-no-items", "No items assigned"));
      } else {
        assignedItems.forEach((item) => {
          const assigned = [...new Set(item.assignedTo || [])]
            .filter((id) => getPersonRows().some((person) => person.dataset.personId === id));
          const position = assigned.indexOf(personId);
          const totalCents = toCents(itemTotal(item));
          const base = assigned.length ? Math.trunc(totalCents / assigned.length) : 0;
          let remainder = assigned.length ? totalCents - base * assigned.length : 0;
          let portion = base;
          for (let index = 0; index <= position; index++) {
            const extra = remainder > 0 ? 1 : remainder < 0 ? -1 : 0;
            if (index === position) portion = base + extra;
            remainder -= extra;
          }

          const line = node("div", "person-item-line");
          const details = node("div", "person-item-details");
          details.append(node("span", "person-item-name", item.name || "Unnamed item"));
          if (assigned.length > 1) {
            const others = assigned.map((id) => {
              const other = getPersonRows().find((person) => person.dataset.personId === id);
              return other?.querySelector(".person-name-input").value.trim() || "Person";
            }).filter((name, index) => assigned[index] !== personId);
            details.append(node("span", "person-item-shared", "Split with " + others.join(", ")));
          }
          line.append(details, node("span", "person-item-amount", money(portion / 100)));
          list.append(line);
        });
      }

      const selected = card.dataset.personId === selectedPersonId;
      card.classList.toggle("selected", selected);
      card.setAttribute("aria-pressed", selected ? "true" : "false");
      const totalInput = card.querySelector(".person-subtotal");
      card.querySelector(".person-total-source").textContent =
        assignedItems.length ? "Calculated from assigned items" : "Manual total";
      totalInput.readOnly = assignedItems.length > 0;

      const paidFullButton = card.querySelector(".paid-full-btn");
      const paidFull = card.dataset.paidFull === "true";
      paidFullButton.classList.toggle("active", paidFull);
      paidFullButton.setAttribute("aria-pressed", paidFull ? "true" : "false");
      paidFullButton.textContent = paidFull ? "✓ Paid full" : "Paid full";
    });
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

    const card = node("article", "person-card person-row");
    card.dataset.personId = data?.personId || newId();
    card.dataset.avatar = getAvailablePersonAvatar(data?.avatar, name);
    card.dataset.paidFull = data?.paidFull === true || data?.paidFull === "true" ? "true" : "false";
    card.tabIndex = 0;
    card.setAttribute("aria-label", name + "'s bill details");
    card.setAttribute("aria-pressed", "false");

    const header = node("div", "person-card-header");
    const avatar = node("span", "person-avatar", card.dataset.avatar);
    avatar.setAttribute("aria-hidden", "true");
    const identity = node("div", "person-card-identity");
    const nameField = node("input", "person-name-input");
    nameField.type = "text";
    nameField.value = name;
    nameField.maxLength = 20;
    nameField.autocomplete = "off";
    nameField.setAttribute("aria-label", "Person name");
    nameField.addEventListener("focus", () => {
      requestAnimationFrame(() => nameField.select());
    });
    const count = node("span", "person-item-count", "0 items");
    identity.append(nameField, count);

    const remove = node("button", "delete-person-btn", "×");
    remove.type = "button";
    remove.setAttribute("aria-label", "Remove " + name);
    header.append(avatar, identity, remove);

    const fields = node("div", "person-card-fields");

    const totalGroup = node("div", "person-card-field");
    const totalLabel = node("label", "person-card-label", "Person Total");
    const totalWrap = node("div", "input-wrapper person-field");
    const totalPrefix = node("span", "currency-symbol", symbol());
    const subtotalField = node("input", "person-subtotal");
    subtotalField.type = "text";
    subtotalField.inputMode = "decimal";
    subtotalField.placeholder = "0.00";
    subtotalField.autocomplete = "off";
    subtotalField.dataset.max = String(MAX_SUBTOTAL);
    totalWrap.append(totalPrefix, subtotalField);
    const totalSource = node("span", "person-total-source", "Manual total");
    const totalError = node("div", "error-message person-error");
    totalGroup.append(totalLabel, totalWrap, totalSource, totalError);

    const paidGroup = node("div", "person-card-field");
    const paidLabel = node("label", "person-card-label", "Amount Paid");
    const paidWrap = node("div", "input-wrapper person-field");
    const paidPrefix = node("span", "currency-symbol", symbol());
    const paidField = node("input", "person-paid person-paid-field");
    paidField.type = "text";
    paidField.inputMode = "decimal";
    paidField.placeholder = "0.00";
    paidField.autocomplete = "off";
    paidField.dataset.max = String(MAX_AMOUNT);
    paidWrap.append(paidPrefix, paidField);
    const paidActions = node("div", "person-paid-actions");
    const paidFull = node("button", "paid-full-btn", "Paid full");
    paidFull.type = "button";
    paidActions.append(paidFull);
    const paidError = node("div", "error-message person-error person-paid-error");
    paidGroup.append(paidLabel, paidWrap, paidActions, paidError);

    const owingGroup = node("div", "person-card-field person-owing-field");
    const owingLabel = node("label", "person-card-label", "Amount Owing");
    const owingWrap = node("div", "input-wrapper person-field");
    const owingPrefix = node("span", "currency-symbol", symbol());
    const owingField = node("input", "person-owing owing-input");
    owingField.type = "text";
    owingField.readOnly = true;
    owingField.placeholder = "—";
    owingField.tabIndex = -1;
    owingWrap.append(owingPrefix, owingField);
    const owingNote = node("span", "person-owing-note", "Calculated from total and paid");
    owingGroup.append(owingLabel, owingWrap, owingNote);

    fields.append(totalGroup, paidGroup, owingGroup);

    const itemsSection = node("div", "person-card-items");
    itemsSection.append(node("div", "person-card-items-heading", "Assigned items"));
    itemsSection.append(node("div", "person-item-list"));

    card.append(header, fields, itemsSection);

    if (data) {
      if (data.name) nameField.value = data.name;
      if (data.subtotal) setInputValue(subtotalField, data.subtotal);
      if (data.paid) setInputValue(paidField, data.paid);
    }

    card.addEventListener("click", (event) => {
      if (event.target.closest(".delete-person-btn")) return;
      const clickedControl = event.target.closest("input, button, label");
      selectPerson(card.dataset.personId, !clickedControl);
    });
    card.addEventListener("keydown", (event) => {
      if (event.target !== card || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      selectPerson(card.dataset.personId);
    });

    nameField.addEventListener("input", () => {
      const clean = nameField.value.replace(/[^\p{L}\p{N} .'-]/gu, "").slice(0, 20);
      if (clean !== nameField.value) nameField.value = clean;
      card.setAttribute("aria-label", (nameField.value.trim() || "Person") + "'s bill details");
      updateSplitBill();
      renderItems();
    });

    subtotalField.addEventListener("input", () => {
      filterNumericInput(subtotalField);
      const validation = validateAmount(subtotalField.value, MAX_SUBTOTAL);
      setError(subtotalField, totalError, validation.valid ? null : validation.message);
      updateSplitBill();
    });

    paidField.addEventListener("input", () => {
      filterNumericInput(paidField);
      if (card.dataset.paidFull === "true") card.dataset.paidFull = "false";
      const validation = validateAmount(paidField.value, MAX_AMOUNT);
      setError(paidField, paidError, validation.valid ? null : validation.message);
      updateSplitBill();
    });

    remove.addEventListener("click", () => {
      const rows = getPersonRows();
      const index = rows.indexOf(card);
      const personData = {
        personId: card.dataset.personId,
        avatar: card.dataset.avatar,
        paidFull: card.dataset.paidFull === "true",
        name: nameField.value,
        subtotal: subtotalField.value,
        paid: paidField.value
      };
      card.remove();
      if (selectedPersonId === personData.personId) selectedPersonId = null;
      recordDeletion(index, personData);
      renderItems();
      updateSplitBill();
    });

    paidFull.addEventListener("click", () => {
      const current = getCurrentTotalPaid();
      const billSubtotal = parseMoney($("billSubtotalInput").value);
      const amount = current ? current.amount : billSubtotal * (1 + state.taxRate / 100);
      if (amount <= 0) return;
      getPersonRows().forEach((otherCard) => {
        if (otherCard === card) return;
        otherCard.dataset.paidFull = "false";
        const otherPaid = otherCard.querySelector(".person-paid");
        setInputValue(otherPaid, "");
        otherPaid.classList.remove("error");
        const error = otherCard.querySelector(".person-paid-error");
        if (error) setError(otherPaid, error, null);
      });
      card.dataset.paidFull = "true";
      setInputValue(paidField, amount.toFixed(2));
      updateSplitBill();
    });

    attachCurrencyFormat(subtotalField);
    attachCurrencyFormat(paidField);

    const rows = getPersonRows();
    const before = Number.isInteger(insertIndex) ? rows[insertIndex] : null;
    if (before) $("personsContainer").insertBefore(card, before);
    else $("personsContainer").append(card);
    updateSplitBill();
    return card;
  }

  function restoreDeletedPerson(action) {
    addPersonRow(action.personData, action.index);
    renderItems();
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
      row.remove();
      if (selectedPersonId === row.dataset.personId) selectedPersonId = null;
      undoStack.push(action);
      renderItems();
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
    const rows = getPersonRows();
    const instructions = $("transferInstructions");
    instructions.replaceChildren();
    const showMessage = (message) => {
      instructions.append(node("p", "transfer-empty", message));
    };

    const totalPaid = getCurrentTotalPaid();
    if (!totalPaid || totalPaid.amount <= 0 || rows.length === 0) {
      rows.forEach(clearOwingField);
      showMessage("Enter each person's amount paid to calculate who should transfer money.");
      return;
    }

    const targetCents = Math.round(totalPaid.amount * 100);
    const paidSumCents = getTotalPaidSumCents();
    if (paidSumCents !== targetCents || paidSumCents <= 0) {
      rows.forEach(clearOwingField);
      showMessage("Amounts paid must add up to " + money(targetCents / 100) + " before transfer instructions can be calculated.");
      return;
    }

    const totalSumMatches = getSubtotalSumCents() === targetCents;
    const people = rows.map((row, index) => {
      const input = row.querySelector(".person-subtotal");
      const total = parseMoney(input.value);
      const paid = parseMoney(row.querySelector(".person-paid").value);
      const name = row.querySelector(".person-name-input").value.trim() || ("Person " + (index + 1));
      const hasTotal = total > 0 || input.dataset.auto === "true";
      return {
        row, idx: index, name, hasSubtotal: hasTotal,
        subCents: hasTotal ? Math.round(total * 100) : 0,
        paidCents: paid > 0 ? Math.round(paid * 100) : 0,
        shareCents: 0, netCents: 0, participates: false
      };
    });

    const anyTotal = people.some((person) => person.hasSubtotal);
    if (anyTotal && !totalSumMatches) {
      people.forEach((person) => clearOwingField(person.row));
      showMessage("Person totals must add up to " + money(targetCents / 100) + " before transfer instructions can be calculated.");
      return;
    }
    const evenSplit = !anyTotal;
    people.forEach((person) => { person.participates = evenSplit ? true : person.hasSubtotal; });
    if (evenSplit) {
      const base = Math.floor(targetCents / people.length);
      const remainder = targetCents - base * people.length;
      people.forEach((person, index) => { person.shareCents = base + (index < remainder ? 1 : 0); });
    } else {
      people.forEach((person) => { if (person.hasSubtotal) person.shareCents = person.subCents; });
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
        prefix.textContent = "-" + symbol();
        prefix.style.color = "#667eea";
        owingField.classList.add("negative");
        owingField.value = formatNumber(Math.abs(person.netCents) / 100);
      } else {
        prefix.textContent = symbol();
        prefix.style.color = "";
        owingField.classList.remove("negative");
        owingField.value = formatNumber(person.netCents / 100);
      }
    });

    const netSum = people.reduce((sum, person) => sum + (person.participates ? person.netCents : 0), 0);
    if (namesDuplicate) {
      showMessage("Fix duplicate names before generating transfer instructions.");
      return;
    }
    if (netSum !== 0) {
      showMessage("The person totals and amounts paid do not balance yet. Check the amounts above.");
      return;
    }

    const debtors = people.filter((person) => person.participates && person.netCents > 0)
      .map((person) => ({ idx: person.idx, name: person.name, amount: person.netCents }));
    const creditors = people.filter((person) => person.participates && person.netCents < 0)
      .map((person) => ({ idx: person.idx, name: person.name, amount: -person.netCents }));
    const transfers = planTransfers(debtors, creditors);
    const rowsOut = [];
    people.forEach((person) => {
      if (!person.participates || person.netCents <= 0 || !transfers.has(person.idx)) return;
      transfers.get(person.idx).forEach((transfer) => {
        const line = node("div", "transfer-instruction-row");
        line.append(
          node("span", "transfer-person", person.name),
          node("span", "transfer-arrow", "→"),
          node("span", "transfer-person", transfer.name),
          node("strong", "transfer-amount", money(transfer.cents / 100))
        );
        rowsOut.push(line);
      });
    });
    if (!rowsOut.length) {
      showMessage("Everyone is settled up. No transfers are needed.");
      return;
    }
    rowsOut.forEach((line) => instructions.append(line));
  }

  function updateProgressBars() {
    const fmt = (cents) => formatNumber(cents / 100);
    const totalPaid = getCurrentTotalPaid();
    const targetCents = totalPaid ? Math.round(totalPaid.amount * 100) : 0;
    const totalTrack = $("progressTrack");

    if (targetCents <= 0) totalTrack.classList.remove("show");
    else {
      totalTrack.classList.add("show");
      const totalSum = getSubtotalSumCents();
      const fill = $("progressFill");
      const over = $("progressOver");
      const label = $("progressText");
      fill.style.width = Math.min((totalSum / targetCents) * 100, 100) + "%";
      if (totalSum === targetCents) {
        fill.className = "progress-fill green";
        over.style.display = "none";
        label.textContent = "✓ Group Totals: Bill total balanced";
      } else if (totalSum > targetCents) {
        fill.className = "progress-fill red";
        over.className = "progress-over red";
        over.style.width = Math.min(8, ((totalSum - targetCents) / targetCents) * 100) + "%";
        over.style.display = "block";
        label.textContent = "Group Totals: Over by " + symbol() + fmt(totalSum - targetCents) +
          " (" + symbol() + fmt(totalSum) + " of " + symbol() + fmt(targetCents) + ")";
      } else {
        fill.className = "progress-fill red";
        over.style.display = "none";
        label.textContent = "Group Totals: " + symbol() + fmt(totalSum) + " of " + symbol() + fmt(targetCents);
      }
    }

    const paidTrack = $("paidProgressTrack");
    if (targetCents <= 0) {
      paidTrack.classList.remove("show");
      return;
    }
    paidTrack.classList.add("show");
    const paidSum = getTotalPaidSumCents();
    const paidFill = $("paidProgressFill");
    const paidOver = $("paidProgressOver");
    const paidLabel = $("paidProgressText");
    paidFill.style.width = Math.min((paidSum / targetCents) * 100, 100) + "%";
    if (paidSum === targetCents) {
      paidFill.className = "progress-fill green";
      paidOver.style.display = "none";
      paidLabel.textContent = "✓ Group Paid: Bill total balanced";
    } else if (paidSum > targetCents) {
      paidFill.className = "progress-fill red";
      paidOver.className = "progress-over red";
      paidOver.style.width = Math.min(8, ((paidSum - targetCents) / targetCents) * 100) + "%";
      paidOver.style.display = "block";
      paidLabel.textContent = "Group Paid: Over by " + symbol() + fmt(paidSum - targetCents) +
        " (" + symbol() + fmt(paidSum) + " of " + symbol() + fmt(targetCents) + ")";
    } else {
      paidFill.className = "progress-fill red";
      paidOver.style.display = "none";
      paidLabel.textContent = "Group Paid: " + symbol() + fmt(paidSum) + " of " + symbol() + fmt(targetCents);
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

  function syncPersonTotalsFromTags() {
    const rows = getPersonRows();
    if (!rows.length) return;
    const rowById = new Map(rows.map((row) => [row.dataset.personId, row]));
    const ids = [...rowById.keys()];
    const autoTotals = new Map(ids.map((id) => [id, 0]));
    const itemCents = state.items.map((item) => Math.max(0, toCents(itemTotal(item))));

    function allocate(total, weights) {
      if (!weights.length) return [];
      const weightTotal = weights.reduce((sum, value) => sum + value, 0);
      if (!weightTotal) return weights.map(() => 0);
      const sign = total < 0 ? -1 : 1;
      const absolute = Math.abs(total);
      const parts = weights.map((weight) => Math.floor(absolute * weight / weightTotal));
      let remainder = absolute - parts.reduce((sum, value) => sum + value, 0);
      for (let i = 0; remainder > 0; i++, remainder--) parts[i % parts.length]++;
      return parts.map((value) => value * sign);
    }

    const tipByItem = allocate(toCents(state.tip), itemCents);
    const adjustmentByItem = allocate(toCents(state.adjustment), itemCents);
    state.items.forEach((item, index) => {
      const itemTotalCents = itemCents[index] + itemTaxCents(item) + tipByItem[index] + adjustmentByItem[index];
      const assigned = [...new Set((item.assignedTo || []).filter((id) => rowById.has(id)))];
      if (!assigned.length) return;
      const each = Math.trunc(itemTotalCents / assigned.length);
      let remainder = itemTotalCents - each * assigned.length;
      assigned.forEach((id) => {
        const extra = remainder > 0 ? 1 : remainder < 0 ? -1 : 0;
        autoTotals.set(id, autoTotals.get(id) + each + extra);
        remainder -= extra;
      });
    });

    rows.forEach((row) => {
      const id = row.dataset.personId;
      const input = row.querySelector(".person-subtotal");
      const hasTaggedItems = state.items.some((item) => (item.assignedTo || []).includes(id));
      if (hasTaggedItems) {
        input.readOnly = true;
        input.dataset.auto = "true";
        setInputValue(input, formatNumber(autoTotals.get(id) / 100));
      } else if (input.dataset.auto === "true") {
        input.readOnly = false;
        delete input.dataset.auto;
        setInputValue(input, "");
      }
    });
  }

  function syncPaidFullAmounts() {
    const current = getCurrentTotalPaid();
    const amount = current ? current.amount : 0;
    getPersonRows().forEach((card) => {
      if (card.dataset.paidFull !== "true") return;
      const paidField = card.querySelector(".person-paid");
      setInputValue(paidField, formatNumber(amount));
      paidField.classList.remove("error");
      const error = card.querySelector(".person-paid-error");
      if (error) setError(paidField, error, null);
    });
  }

  function updateSplitBill() {
    syncPersonTotalsFromTags();
    syncPaidFullAmounts();
    validateNames();
    updateProgressBars();
    updateAmountOwing();
    updatePaidValidation();
    updatePersonCards();
    $("addPersonBtn").disabled = getPersonRows().length >= 20;
    updateUndoRedoButtons();
  }

  function updateTipSelection(percent) {
    selectedTipPercent = selectedTipPercent === percent ? null : percent;
    // Selecting a preset should take over from a previously entered custom tip.
    setInputValue($("customTipInput"), "");
    setError($("customTipInput"), $("customTipError"), null);
    document.querySelectorAll(".tip-box").forEach((box) => {
      box.classList.toggle("selected", Number(box.dataset.percent) === selectedTipPercent);
    });
    updateTipDisplay();
    updateSplitBill();
  }

  function addPerson() {
    if (getPersonRows().length >= 20) {
      toast("The split is limited to 20 people.");
      return;
    }
    const row = addPersonRow();
    renderItems();
    row?.querySelector(".person-name-input")?.focus();
    row?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function buildItemListForCopy() {
    const items = state.items.filter((item) => {
      const name = String(item.name || "").trim();
      return itemTotal(item) > 0 || (name !== "" && name.toLowerCase() !== "new item");
    });
    if (!items.length) return "";
    const store = String(state.merchant || "").replace(/[\t\r\n]+/g, " ").trim();
    const rows = [["Store / Item / Quantity", "Item total (including tax)"]];
    let totalCents = 0;
    items.forEach((item) => {
      const name = String(item.name || "Item").replace(/[\t\r\n]+/g, " ").trim();
      const label = [store, name, "Qty: " + item.quantity].filter(Boolean).join(" - ");
      const lineCents = toCents(itemTotal(item)) + itemTaxCents(item);
      totalCents += lineCents;
      rows.push([label, symbol() + formatNumber(lineCents / 100)]);
    });
    rows.push(["Items total (including tax)", symbol() + formatNumber(totalCents / 100)]);
    return rows.map((row) => row.join("\t")).join("\n");
  }

  async function copyItemListToClipboard() {
    const text = buildItemListForCopy();
    if (!text) {
      toast("Add at least one item before copying.");
      return;
    }

    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch (_) {}

    if (!copied) {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.append(textarea);
      textarea.select();
      try { copied = document.execCommand("copy"); } catch (_) { copied = false; }
      textarea.remove();
    }

    if (copied) toast("Copied " + state.items.filter((item) => itemTotal(item) > 0 ||
      (String(item.name || "").trim() && String(item.name).trim().toLowerCase() !== "new item")).length +
      " items. Paste into Excel.");
    else toast("Could not access the clipboard. Check browser clipboard permissions.");
  }

  function resetReceiptForManualEntry() {
    if (state.workflowStarted || hasReceiptData()) return;
    state.workflowStarted = true;
    resetReceiptData();
    addItem();
    $("emptyState").classList.add("hidden");
    $("receiptEditor").classList.remove("hidden");
    renderAll();
    status("Enter receipt details below. Tax is checked for each item by default.");
    updateReceiptNavigation();
    $("tipPanel").scrollIntoView({ behavior: "smooth", block: "start" });
    $("billSubtotalInput").focus({ preventScroll: true });
  }

  function parseReceipt(receipt) {
    const previouslySelectedTip = selectedTipPercent;
    const previouslyEnteredCustomTip = $("customTipInput").value;
    const previouslyEnteredEstimate = state.manualEstimateTotal;
    const previouslyEnteredEstimateSubtotal = state.manualEstimateSubtotal;
    resetReceiptData();
    state.manualEstimateTotal = previouslyEnteredEstimate;
    state.manualEstimateSubtotal = previouslyEnteredEstimateSubtotal;
    state.workflowStarted = true;
    state.merchant = receipt.merchant || "";
    state.date = receipt.date || "";
    state.extractedSubtotal = receipt.subtotal === null || receipt.subtotal === undefined
      ? null : roundMoney(receipt.subtotal);
    state.extractedTax = receipt.tax === null || receipt.tax === undefined
      ? null : roundMoney(receipt.tax);
    state.extractedTotal = receipt.total === null || receipt.total === undefined
      ? null : roundMoney(receipt.total);

    const items = Array.isArray(receipt.items) ? receipt.items : [];
    items.slice(0, 120).forEach((item) => {
      const quantity = Math.max(1, Math.min(100, Math.round(Number(item.quantity) || 1)));
      const lineTotal = item.total === null || item.total === undefined ? null : Number(item.total);
      const unitPrice = Number.isFinite(lineTotal)
        ? lineTotal / quantity
        : (item.unit_price === null || item.unit_price === undefined ? 0 : Number(item.unit_price));
      addItem({
        name: item.name || "Item",
        quantity,
        unitPrice,
        lineTotal: Number.isFinite(lineTotal) ? lineTotal : null,
        taxable: item.taxable !== false
      });
    });
    if (!state.items.length) addItem();

    state.tip = Math.max(0, roundMoney(Number(receipt.tip || 0)));
    state.adjustment = roundMoney(Number(receipt.fees || 0) - Number(receipt.discounts || 0));
    state.notes = Array.isArray(receipt.notes) ? receipt.notes.map(String).slice(0, 12) : [];
    state.currency = "CAD";
    const detectedCurrency = String(receipt.currency || "").trim().toUpperCase();
    if (/^[A-Z]{3}$/.test(detectedCurrency) && detectedCurrency !== "CAD") {
      state.notes.push("Currency detected as " + detectedCurrency +
        ". The app does not convert currencies; verify the selected currency symbol and tax rate before using this split.");
    }
    recalculateItemTax();
    if (state.extractedTax !== null && Math.abs(state.tax - state.extractedTax) > 0.02) {
      state.notes.push("Tax calculated from the checked items differs from the tax printed on the receipt. Review each Tax checkbox.");
    }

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
    updateReceiptNavigation();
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

  function handleImageInput(input) {
    const file = input.files?.[0];
    input.value = "";
    if (file) chooseFile(file);
  }
  $("settingsButton").addEventListener("click", openSettings);
  $("closeSettingsButton").addEventListener("click", closeSettings);
  $("doneSettingsButton").addEventListener("click", () => {
    if (updateTaxPreference($("taxRateInput").value)) closeSettings();
  });
  $("settingsModal").addEventListener("click", (event) => {
    if (event.target === $("settingsModal")) closeSettings();
  });
  $("themeSelect").addEventListener("change", () => {
    state.theme = $("themeSelect").value === "dark" ? "dark" : "light";
    applyTheme();
    savePreferences();
  });
  $("currencySelect").addEventListener("change", () => updateCurrencyPreference($("currencySelect").value));
  $("taxRateInput").addEventListener("input", () => {
    $("taxRateError").textContent = "";
  });
  $("cameraButton").addEventListener("click", () => $("cameraInput").click());
  $("chooseButton").addEventListener("click", () => $("fileInput").click());
  $("cameraInput").addEventListener("change", () => handleImageInput($("cameraInput")));
  $("fileInput").addEventListener("change", () => handleImageInput($("fileInput")));
  $("removeImageButton").addEventListener("click", clearImage);
  $("scanButton").addEventListener("click", scanReceipt);
  $("newReceiptButton").addEventListener("click", startNewReceipt);
  $("backReceiptButton").addEventListener("click", restorePreviousReceipt);
  $("manualEntryButton").addEventListener("click", resetReceiptForManualEntry);
  $("copyItemsButton").addEventListener("click", copyItemListToClipboard);
  $("addItemButton").addEventListener("click", () => {
    addItem();
    renderItems();
    renderTotals();
    updateReceiptNavigation();
    const rows = $("itemsList").querySelectorAll(".item-row");
    rows[rows.length - 1]?.querySelector(".item-name")?.focus();
  });
  $("merchantInput").addEventListener("change", (event) => state.merchant = event.target.value.trim());
  $("dateInput").addEventListener("change", (event) => state.date = event.target.value.trim());
  $("adjustmentInput").addEventListener("change", () => updateCharge("adjustmentInput", "adjustment"));

  $("billSubtotalInput").addEventListener("input", handleBillSubtotalInput);
  $("billTotalInput").addEventListener("input", handleBillTotalInput);
  $("customTipInput").addEventListener("input", handleCustomTipInput);
  $("tipInput").addEventListener("focus", () => {
    if (parseMoney($("customTipInput").value) <= 0 && selectedTipPercent === null) receiptTipEditing = true;
  });
  $("tipInput").addEventListener("blur", () => {
    receiptTipEditing = false;
    updateTipDisplay();
  });
  $("tipInput").addEventListener("input", () => {
    if (selectedTipPercent !== null || (parseMoney($("customTipInput").value) > 0 && !receiptTipEditing)) return;
    filterNumericInput($("tipInput"));
    const validation = validateAmount($("tipInput").value, MAX_AMOUNT);
    if (!validation.valid) return;
    setInputValue($("customTipInput"), $("tipInput").value);
    handleCustomTipInput();
  });
  $("tipInput").addEventListener("change", () => {
    if (selectedTipPercent !== null || (parseMoney($("customTipInput").value) > 0 && !receiptTipEditing)) return;
    setInputValue($("customTipInput"), $("tipInput").value);
    handleCustomTipInput();
  });
  attachCurrencyFormat($("billSubtotalInput"));
  attachCurrencyFormat($("billTotalInput"));
  attachCurrencyFormat($("customTipInput"));

  document.querySelectorAll(".tip-box").forEach((box) => {
    box.addEventListener("click", () => updateTipSelection(Number(box.dataset.percent)));
  });

  $("addPersonBtn").addEventListener("click", addPerson);
  $("undoBtn").addEventListener("click", undoDelete);
  $("redoBtn").addEventListener("click", redoDelete);

  window.addEventListener("message", (event) => {
    if (event.origin !== window.location.origin || event.data?.type !== "receipts-access-verified") return;
    refreshAccessStatus();
  });

  window.addEventListener("error", (event) => {
    console.error("Receipts app error:", event.error || event.message);
    status("A page error occurred. Reload the page; if it continues, share this message: " +
      String(event.message || "unknown app error").slice(0, 140), "error");
  });
  window.addEventListener("unhandledrejection", (event) => {
    console.error("Receipts app async error:", event.reason);
    status("An action failed. " + String(event.reason?.message || event.reason || "Unknown error").slice(0, 140), "error");
  });

  try {
    applyTheme();
    $("currencySelect").value = state.currencySymbol;
    $("taxRateInput").value = String(state.taxRate);
    setCurrencySymbols();
    addPersonRow();
    addPersonRow();
    updateUndoRedoButtons();
    updateTipDisplay();
    updateSplitBill();
    updateReceiptNavigation();
    startFromAccessCallback();
    refreshAccessStatus();
  } catch (error) {
    console.error("Could not initialize Receipts:", error);
    status("Receipts could not start: " + String(error.message || error).slice(0, 140) +
      ". Reload the page and try again.", "error");
  }
})();