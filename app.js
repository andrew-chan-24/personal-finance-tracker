/* All finance data is decrypted into memory only while the vault is unlocked. */
"use strict";

const DATABASE = "goodroot-private-vault";
const STORE = "vault";
const VAULT_ID = "primary";
const SCHEMA_VERSION = 1;
const CATEGORY_VERSION = 3;
const KDF_ITERATIONS = 600000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const $ = (id) => document.getElementById(id);

let cryptoKey = null;
let vault = null;
let database = null;
let idleTimer = null;
let selectedDashboardMonth = monthKey();
let localVaultFileAvailable = false;
let launcherSessionId = null;
let launcherHeartbeat = null;
let pendingCategoryDeletionId = null;

const money = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const categoryIcons = { Food: "◉", Transport: "↗", Toiletries: "◇", Utilities: "⌂", Lifestyle: "✳", Miscellaneous: "·", Income: "↗" };
const newId = () => crypto.randomUUID();
const bytesToBase64 = (bytes) => {
  const data = new Uint8Array(bytes);
  let binary = "";
  for (let offset = 0; offset < data.length; offset += 32768) {
    binary += String.fromCharCode(...data.subarray(offset, offset + 32768));
  }
  return btoa(binary);
};
const base64ToBytes = (text) => Uint8Array.from(atob(text), (character) => character.charCodeAt(0));

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "id" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function readEnvelope() {
  return new Promise((resolve, reject) => {
    const request = database.transaction(STORE, "readonly").objectStore(STORE).get(VAULT_ID);
    request.onsuccess = () => resolve(request.result ? request.result.envelope : null);
    request.onerror = () => reject(request.error);
  });
}

function writeEnvelope(envelope) {
  return writeEncryptedCopies(envelope);
}

function writeBrowserEnvelope(envelope) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE, "readwrite");
    transaction.objectStore(STORE).put({ id: VAULT_ID, envelope });
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error("Could not save the encrypted vault."));
  });
}

async function writeLocalVaultFile(envelope) {
  if (!localVaultFileAvailable) return;
  const response = await fetch("./api/vault", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ app: "goodroot", envelope })
  });
  if (!response.ok) throw new Error(`The automatic encrypted file copy could not be saved (HTTP ${response.status}).`);
}

async function sendLauncherSession(action, keepalive = false) {
  if (!launcherSessionId) return;
  const body = JSON.stringify({ id: launcherSessionId, action });
  try {
    const response = await fetch("./api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive
    });
    if (!response.ok) throw new Error(`Local app session request failed (HTTP ${response.status}).`);
  } catch (error) {
    if (!keepalive) console.warn("The launcher could not update its tab status:", error);
  }
}

function startLauncherSession() {
  if (!window.isSecureContext || !window.crypto?.randomUUID) return;
  launcherSessionId = crypto.randomUUID();
  void sendLauncherSession("open");
  launcherHeartbeat = window.setInterval(() => void sendLauncherSession("open"), 5000);
}

function closeLauncherSession() {
  if (!launcherSessionId) return;
  window.clearInterval(launcherHeartbeat);
  const body = new Blob([JSON.stringify({ id: launcherSessionId, action: "close" })], { type: "application/json" });
  const sent = navigator.sendBeacon("./api/session", body);
  if (!sent) void sendLauncherSession("close", true);
  launcherSessionId = null;
}

async function writeEncryptedCopies(envelope) {
  let fileError = null;
  try {
    await writeLocalVaultFile(envelope);
  } catch (error) {
    fileError = error;
  }
  await writeBrowserEnvelope(envelope);
  if (fileError) {
    $("storage-status").textContent = `Browser copy saved · automatic file copy failed: ${fileError.message}`;
    throw new Error(`Your change is saved in browser storage, but its automatic encrypted file copy failed: ${fileError.message}`);
  }
  $("storage-status").textContent = localVaultFileAvailable
    ? "Encrypted on this device · saved automatically outside the browser"
    : "Encrypted on this device · saved in this browser";
}

async function initializeLocalVaultFile() {
  const response = await fetch("./api/vault", { cache: "no-store" });
  if (response.status === 404 || !response.headers.get("Content-Type")?.includes("application/json")) {
    $("storage-status").textContent = "Encrypted on this device · browser storage only";
    return;
  }
  if (!response.ok) throw new Error(`The local encrypted file could not be read (HTTP ${response.status}).`);
  const backup = await response.json();
  if (backup.app !== "goodroot" || (backup.envelope !== null && !backup.envelope)) {
    throw new Error("The local encrypted file has an unsupported format.");
  }
  localVaultFileAvailable = true;
  if (backup.envelope) {
    await writeBrowserEnvelope(backup.envelope);
  } else {
    const browserEnvelope = await readEnvelope();
    if (browserEnvelope) await writeLocalVaultFile(browserEnvelope);
  }
  $("storage-status").textContent = "Encrypted on this device · saved automatically outside the browser";
}

async function deriveKey(passphrase, salt) {
  const material = await crypto.subtle.importKey("raw", encoder.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: KDF_ITERATIONS, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

async function encryptVault(data, key, salt) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(JSON.stringify(data)));
  return { version: SCHEMA_VERSION, kdf: "PBKDF2-SHA-256", iterations: KDF_ITERATIONS, salt: bytesToBase64(salt), iv: bytesToBase64(iv), ciphertext: bytesToBase64(ciphertext) };
}

async function decryptVault(envelope, key) {
  if (!envelope || envelope.version !== SCHEMA_VERSION || envelope.kdf !== "PBKDF2-SHA-256" || envelope.iterations !== KDF_ITERATIONS) {
    throw new Error("This backup uses an unsupported format or encryption setting.");
  }
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64ToBytes(envelope.iv) },
    key,
    base64ToBytes(envelope.ciphertext)
  );
  return JSON.parse(decoder.decode(plaintext));
}

function starterVault() {
  const category = (name, parentId = null) => ({ id: newId(), name, parentId });
  const categories = [];
  const addParent = (name, children) => {
    const parent = category(name);
    categories.push(parent);
    for (const child of children) {
      if (Array.isArray(child)) {
        const section = category(child[0], parent.id);
        categories.push(section);
        for (const subcategory of child[1]) categories.push(category(subcategory, section.id));
      } else categories.push(category(child, parent.id));
    }
  };
  addParent("Transport", ["Train", "Tube/bus", "Taxi", "National Express coach", "Bike", "Others"]);
  addParent("Food", ["Own meal", "Meal out", "Takeaway", "Snack", "Others"]);
  addParent("Toiletries", ["Shampoo", "Shower gel", "Toothpaste", "Deodourant", "Tissue", "Others"]);
  addParent("Utilities", ["Mobile plan", "Laundry", "Electricity & gas", "Water", "Broadband", "Others"]);
  addParent("Lifestyle", [
    ["Sports", ["Others"]],
    ["Gifts", ["Others"]],
    ["Travelling", ["Others"]]
  ]);
  addParent("Miscellaneous", []);
  addParent("Income", ["Others"]);
  return {
    transactions: [],
    categories,
    categoryVersion: CATEGORY_VERSION,
    budgets: [],
    recurring: []
  };
}

function ensureCategoryDefaults(data) {
  if ((data.categoryVersion || 0) >= CATEGORY_VERSION) return false;
  const find = (name, parentId) => data.categories.find((item) =>
    item.parentId === parentId && item.name.toLocaleLowerCase() === name.toLocaleLowerCase());
  const findParent = (name) => data.categories.find((item) => !item.parentId && item.name.toLocaleLowerCase() === name.toLocaleLowerCase());
  const ensure = (name, parentId = null) => {
    const existing = find(name, parentId);
    if (existing) return existing;
    const created = { id: newId(), name, parentId };
    data.categories.push(created);
    return created;
  };
  const renameChild = (parentName, oldName, newName) => {
    const parent = findParent(parentName);
    const previous = parent && find(oldName, parent.id);
    if (previous && !find(newName, parent.id)) {
      previous.name = newName;
    }
  };

  renameChild("Food", "Home-cooked meals", "Own meal");
  renameChild("Food", "Meals out", "Meal out");
  renameChild("Food", "Snacks", "Snack");
  renameChild("Transport", "Bus", "Tube/bus");
  for (const [name, children] of Object.entries({
    Transport: ["Train", "Tube/bus", "Taxi", "National Express coach", "Bike", "Others"],
    Food: ["Own meal", "Meal out", "Takeaway", "Snack", "Others"],
    Toiletries: ["Shampoo", "Shower gel", "Toothpaste", "Deodourant", "Tissue", "Others"],
    Utilities: ["Mobile plan", "Laundry", "Electricity & gas", "Water", "Broadband", "Others"]
  })) {
    const parent = ensure(name);
    for (const child of children) ensure(child, parent.id);
  }
  const lifestyle = ensure("Lifestyle");
  for (const name of ["Sports", "Gifts", "Travelling"]) {
    const section = ensure(name, lifestyle.id);
    ensure("Others", section.id);
  }
  ensure("Miscellaneous");
  ensure("Income");

  for (const legacyName of ["Home", "Health"]) {
    const legacy = findParent(legacyName);
    const stillUsed = legacy && (
      data.transactions.some((item) => item.categoryId === legacy.id) ||
      data.budgets.some((item) => item.categoryId === legacy.id) ||
      data.recurring.some((item) => item.categoryId === legacy.id) ||
      data.categories.some((item) => item.parentId === legacy.id)
    );
    if (legacy && !stillUsed) {
      const removedIds = new Set([legacy.id, ...data.categories.filter((item) => item.parentId === legacy.id).map((item) => item.id)]);
      data.categories = data.categories.filter((item) => !removedIds.has(item.id));
    }
  }
  ensureRootOthers(data);
  data.categoryVersion = CATEGORY_VERSION;
  return true;
}

function ensureRootOthers(data) {
  for (const parent of data.categories.filter((category) =>
    !category.parentId && !["miscellaneous", "lifestyle"].includes(category.name.toLocaleLowerCase()))) {
    let others = data.categories.find((category) =>
      category.parentId === parent.id && category.name.toLocaleLowerCase() === "others");
    if (!others) {
      others = { id: newId(), name: "Others", parentId: parent.id };
      data.categories.push(others);
    }
    if (others) {
      for (const transaction of data.transactions) {
        if (transaction.categoryId === parent.id) transaction.categoryId = others.id;
      }
      for (const recurring of data.recurring) {
        if (recurring.categoryId === parent.id) recurring.categoryId = others.id;
      }
    }
  }
}

function validateVault(data) {
  return data && Array.isArray(data.transactions) && Array.isArray(data.categories) &&
    Array.isArray(data.budgets) && Array.isArray(data.recurring) &&
    data.transactions.every((item) => item && typeof item.id === "string" && Number.isFinite(item.amount) && typeof item.date === "string");
}

function setUnlockMode(isNew) {
  $("unlock-title").textContent = isNew ? "Welcome to a calmer kind of money." : "Your money space is waiting.";
  $("unlock-description").textContent = isNew
    ? "Create a passphrase to encrypt your data on this device. Only you can unlock it."
    : "Enter your passphrase to unlock your encrypted data on this device.";
  $("confirm-wrap").hidden = !isNew;
  $("confirm-passphrase").required = isNew;
  $("unlock-submit").textContent = isNew ? "Create my private space" : "Unlock my private space";
  $("passphrase").autocomplete = isNew ? "new-password" : "current-password";
  $("unlock-error").textContent = "";
  setUnlockStatus("");
}

function showError(element, message) { element.textContent = message; }

function setUnlockStatus(message) {
  $("unlock-status-text").textContent = message;
  $("unlock-status").hidden = !message;
  $("unlock-form").setAttribute("aria-busy", message ? "true" : "false");
}

function monthKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

function monthFromKey(value) {
  const [year, month] = value.split("-").map(Number);
  return new Date(year, month - 1, 1);
}

function shiftMonthKey(value, offset) {
  return monthKey(new Date(monthFromKey(value).getFullYear(), monthFromKey(value).getMonth() + offset, 1));
}

function formatMonth(value) {
  return monthFromKey(value).toLocaleDateString(undefined, { month: "long", year: "numeric" });
}

function localDateKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function monthOffset(year, month, offset) {
  return new Date(year, month + offset, 1);
}

function safeFormatDate(value) {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(year, month - 1, day).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function categoryById(id) {
  return vault.categories.find((category) => category.id === id);
}

function categoryPath(id) {
  const category = categoryById(id);
  if (!category) return "Uncategorized";
  const ancestors = [];
  const visited = new Set([category.id]);
  let parent = category.parentId ? categoryById(category.parentId) : null;
  while (parent && !visited.has(parent.id)) {
    visited.add(parent.id);
    ancestors.unshift(parent.name);
    parent = parent.parentId ? categoryById(parent.parentId) : null;
  }
  return [...ancestors, category.name].join(" · ");
}

function descendantsOf(categoryId) {
  const result = new Set([categoryId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const category of vault.categories) {
      if (category.parentId && result.has(category.parentId) && !result.has(category.id)) {
        result.add(category.id);
        changed = true;
      }
    }
  }
  return result;
}

function topLevelCategory(categoryId) {
  let category = categoryById(categoryId);
  const visited = new Set();
  while (category?.parentId && !visited.has(category.id)) {
    visited.add(category.id);
    category = categoryById(category.parentId);
  }
  return category;
}

function renderSelect(select, categories, placeholder, selected = "") {
  select.replaceChildren();
  if (placeholder) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = placeholder;
    select.append(option);
  }
  for (const category of categories) {
    const option = document.createElement("option");
    option.value = category.id;
    option.textContent = categoryPath(category.id);
    option.selected = category.id === selected;
    select.append(option);
  }
}

function renderTransactionCategoryPicker(selectedId) {
  const picker = $("transaction-category-picker");
  const hiddenCategory = $("transaction-category");
  picker.replaceChildren();
  hiddenCategory.value = "";

  let selectedCategory = categoryById(selectedId);
  const path = [];
  const visited = new Set();
  while (selectedCategory && !visited.has(selectedCategory.id)) {
    visited.add(selectedCategory.id);
    path.unshift(selectedCategory);
    selectedCategory = selectedCategory.parentId ? categoryById(selectedCategory.parentId) : null;
  }

  let parentId = null;
  let level = 0;
  function appendLevel(preselectedId = "") {
    const children = vault.categories
      .filter((category) => category.parentId === parentId)
      .sort((left, right) => left.name.localeCompare(right.name));
    if (!children.length) return;

    const select = document.createElement("select");
    select.className = "category-level";
    select.setAttribute("aria-label", level === 0 ? "Category" : `Subcategory level ${level}`);
    select.required = true;
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = level === 0 ? "Choose a category" : "Choose a subcategory";
    select.append(placeholder);

    for (const category of children) {
      const option = document.createElement("option");
      option.value = category.id;
      option.textContent = category.name;
      option.selected = category.id === preselectedId;
      select.append(option);
    }

    const currentLevel = level;
    select.dataset.level = String(currentLevel);
    select.addEventListener("change", () => {
      for (const descendant of [...picker.querySelectorAll(".category-level")]) {
        if (Number(descendant.dataset.level) > currentLevel) descendant.remove();
      }
      const selected = categoryById(select.value);
      hiddenCategory.value = selected && !vault.categories.some((category) => category.parentId === selected.id) ? selected.id : "";
      if (selected) {
        parentId = selected.id;
        level = currentLevel + 1;
        appendLevel();
      }
    });

    picker.append(select);
    const selected = children.find((category) => category.id === preselectedId);
    if (selected) {
      hiddenCategory.value = vault.categories.some((category) => category.parentId === selected.id) ? "" : selected.id;
      parentId = selected.id;
      level += 1;
      appendLevel(path[level]?.id || "");
    }
  }

  appendLevel(path[0]?.id || "");
}

function render() {
  if (!vault) return;
  const month = selectedDashboardMonth;
  const currentMonth = monthKey();
  $("month-label").textContent = formatMonth(month);
  $("previous-month").disabled = shiftMonthKey(month, -1) < "1900-01";
  $("next-month").disabled = month >= currentMonth;
  $("today-label").textContent = new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" }).toUpperCase();
  const monthTransactions = vault.transactions.filter((transaction) => transaction.date.startsWith(month));
  const expenses = monthTransactions.filter((item) => item.type === "expense");
  const incomes = monthTransactions.filter((item) => item.type === "income");
  const spent = expenses.reduce((sum, item) => sum + item.amount, 0);
  const income = incomes.reduce((sum, item) => sum + item.amount, 0);
  $("spent-label").textContent = `Spent in ${formatMonth(month)}`;
  $("income-label").textContent = `Income in ${formatMonth(month)}`;
  $("spent-value").textContent = money.format(spent);
  $("income-value").textContent = money.format(income);
  $("flow-value").textContent = money.format(income - spent);
  $("spent-note").textContent = `${expenses.length} expense${expenses.length === 1 ? "" : "s"} · ${formatAverage(spent, month)}/day average`;
  $("income-note").textContent = `${incomes.length} income entr${incomes.length === 1 ? "y" : "ies"}`;
  $("flow-note").textContent = income >= spent ? "More came in than went out" : "Spending exceeded income";
  $("transaction-period").textContent = "Use the filters below to find any date.";
  $("budget-month-label").textContent = formatMonth(month);
  renderCategories();
  renderBudgets(monthTransactions);
  renderSpendingBreakdown(monthTransactions, month);
  renderMonthlyInsights(monthTransactions, month);
  renderTransactions();
  renderRecurring();
  renderFilters();
}

function renderSpendingBreakdown(monthTransactions, month) {
  const host = $("spending-breakdown");
  host.replaceChildren();
  const expenses = monthTransactions.filter((transaction) => transaction.type === "expense");
  const total = expenses.reduce((sum, transaction) => sum + transaction.amount, 0);
  const summary = document.createElement("article");
  summary.className = "spending-total-card";
  const summaryCopy = document.createElement("div");
  summaryCopy.className = "spending-total-copy";
  const summaryLabel = document.createElement("span");
  summaryLabel.textContent = `Total spent in ${formatMonth(month)}`;
  const summaryCount = document.createElement("span");
  summaryCount.textContent = `${expenses.length} expense${expenses.length === 1 ? "" : "s"} across your categories`;
  summaryCopy.append(summaryLabel, summaryCount);
  const summaryAmount = document.createElement("strong");
  summaryAmount.textContent = money.format(total);
  summary.append(summaryCopy, summaryAmount);
  host.append(summary);

  if (!expenses.length) {
    const empty = document.createElement("div");
    empty.className = "spending-empty";
    const emptyMark = document.createElement("span");
    emptyMark.setAttribute("aria-hidden", "true");
    emptyMark.textContent = "✳";
    const emptyTitle = document.createElement("strong");
    emptyTitle.textContent = "Your breakdown will appear here";
    const emptyCopy = document.createElement("span");
    emptyCopy.textContent = "Once you add an expense, you’ll see how it’s distributed across your categories and subcategories.";
    empty.append(emptyMark, emptyTitle, emptyCopy);
    host.append(empty);
    return;
  }

  const groups = new Map();
  for (const transaction of expenses) {
    const category = categoryById(transaction.categoryId);
    let root = category;
    const visited = new Set();
    while (root?.parentId && !visited.has(root.id)) {
      visited.add(root.id);
      root = categoryById(root.parentId);
    }
    const groupId = root?.id || "uncategorized";
    if (!groups.has(groupId)) {
      groups.set(groupId, {
        id: groupId,
        name: root?.name || "Uncategorized",
        amount: 0,
        count: 0,
        leaves: new Map()
      });
    }
    const group = groups.get(groupId);
    group.amount += transaction.amount;
    group.count += 1;
    const leafId = category?.id || "uncategorized";
    if (!group.leaves.has(leafId)) {
      group.leaves.set(leafId, { id: leafId, name: category ? categoryPath(category.id).split(" · ").slice(1).join(" / ") || category.name : "Uncategorized", amount: 0, count: 0 });
    }
    const leaf = group.leaves.get(leafId);
    leaf.amount += transaction.amount;
    leaf.count += 1;
  }

  for (const group of [...groups.values()].sort((left, right) => right.amount - left.amount)) {
    const card = document.createElement("article");
    card.className = "spending-category-card";
    const heading = document.createElement("div");
    heading.className = "spending-category-heading";
    const categoryIdentity = document.createElement("div");
    categoryIdentity.className = "spending-category-identity";
    const icon = document.createElement("span");
    icon.className = "spending-category-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = categoryIcons[group.name] || "◉";
    const nameWrap = document.createElement("div");
    const name = document.createElement("h3");
    name.textContent = group.name;
    const activity = document.createElement("span");
    activity.textContent = `${group.count} transaction${group.count === 1 ? "" : "s"}`;
    nameWrap.append(name, activity);
    categoryIdentity.append(icon, nameWrap);
    const groupTotal = document.createElement("div");
    groupTotal.className = "spending-category-total";
    const amount = document.createElement("strong");
    amount.textContent = money.format(group.amount);
    const share = document.createElement("span");
    share.textContent = `${Math.round(group.amount / total * 100)}% of spending`;
    groupTotal.append(amount, share);
    heading.append(categoryIdentity, groupTotal);
    card.append(heading);

    const leaves = [...group.leaves.values()].sort((left, right) => right.amount - left.amount);
    for (const leaf of leaves) {
      const row = document.createElement("div");
      row.className = "spending-subcategory-row";
      const detail = document.createElement("div");
      detail.className = "spending-subcategory-detail";
      const leafName = document.createElement("span");
      leafName.className = "spending-subcategory-name";
      leafName.textContent = leaf.name;
      const leafActivity = document.createElement("span");
      leafActivity.textContent = `${leaf.count} transaction${leaf.count === 1 ? "" : "s"}`;
      detail.append(leafName, leafActivity);
      const leafAmount = document.createElement("strong");
      leafAmount.textContent = money.format(leaf.amount);
      row.append(detail, leafAmount);
      const track = document.createElement("div");
      track.className = "spending-share-track";
      track.setAttribute("role", "progressbar");
      track.setAttribute("aria-label", `${leaf.name}, share of monthly spending`);
      track.setAttribute("aria-valuemin", "0");
      track.setAttribute("aria-valuemax", "100");
      track.setAttribute("aria-valuenow", String(Math.round(leaf.amount / total * 100)));
      const fill = document.createElement("span");
      fill.style.width = `${leaf.amount / total * 100}%`;
      track.append(fill);
      card.append(row, track);
    }
    host.append(card);
  }
}

function monthDayCount(month) {
  const date = monthFromKey(month);
  return new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
}

function monthElapsedDays(month) {
  if (month < monthKey()) return monthDayCount(month);
  if (month > monthKey()) return 1;
  return Math.max(1, new Date().getDate());
}

function formatAverage(total, month) {
  return money.format(total / monthElapsedDays(month));
}

function sumByType(transactions, type) {
  return transactions.filter((item) => item.type === type).reduce((sum, item) => sum + item.amount, 0);
}

function renderMonthlyInsights(transactions, month) {
  const previousMonth = shiftMonthKey(month, -1);
  const currentMonth = monthKey();
  const isCurrentMonth = month === currentMonth;
  const previousCutoff = isCurrentMonth
    ? Math.min(new Date().getDate(), monthDayCount(previousMonth))
    : monthDayCount(previousMonth);
  const previousTransactions = vault.transactions.filter((item) =>
    item.date.startsWith(previousMonth) && Number(item.date.slice(8, 10)) <= previousCutoff);
  const expenses = transactions.filter((item) => item.type === "expense");
  const previousSpent = sumByType(previousTransactions, "expense");
  const income = sumByType(transactions, "income");
  const spent = expenses.reduce((sum, item) => sum + item.amount, 0);
  const dayLabels = ["1–7", "8–14", "15–21", "22–end"];
  const weeks = [0, 0, 0, 0];
  for (const expense of expenses) {
    const day = Number(expense.date.slice(8, 10));
    weeks[Math.min(3, Math.floor((day - 1) / 7))] += expense.amount;
  }

  const trendHost = $("weekly-chart");
  trendHost.replaceChildren();
  const maxWeek = Math.max(...weeks, 1);
  weeks.forEach((amount, index) => {
    const item = document.createElement("div");
    item.className = "week-column";
    const value = document.createElement("span");
    value.className = "week-value";
    value.textContent = money.format(amount);
    const track = document.createElement("div");
    track.className = "week-track";
    track.setAttribute("role", "img");
    track.setAttribute("aria-label", `${dayLabels[index]}: ${money.format(amount)} spent`);
    const bar = document.createElement("div");
    bar.className = "week-bar";
    bar.style.height = `${Math.max(4, amount / maxWeek * 100)}%`;
    track.append(bar);
    const label = document.createElement("span");
    label.className = "week-label";
    label.textContent = dayLabels[index];
    item.append(value, track, label);
    trendHost.append(item);
  });
  $("trend-caption").textContent = `${expenses.length} expenses`;

  const totalsByCategory = new Map();
  for (const expense of expenses) {
    const category = topLevelCategory(expense.categoryId);
    const id = category?.id || "uncategorized";
    const name = category?.name || "Uncategorized";
    const entry = totalsByCategory.get(id) || { name, amount: 0 };
    entry.amount += expense.amount;
    totalsByCategory.set(id, entry);
  }
  const topCategories = [...totalsByCategory.values()].sort((left, right) => right.amount - left.amount).slice(0, 5);
  const categoryHost = $("category-breakdown");
  categoryHost.replaceChildren();
  if (!topCategories.length) {
    const empty = document.createElement("p");
    empty.className = "insight-empty";
    empty.textContent = "Add an expense to see where your spending goes.";
    categoryHost.append(empty);
  } else {
    const maxCategory = topCategories[0].amount;
    for (const category of topCategories) {
      const row = document.createElement("div");
      row.className = "category-breakdown-row";
      const header = document.createElement("div");
      header.className = "breakdown-header";
      const name = document.createElement("span");
      name.textContent = category.name;
      const amount = document.createElement("strong");
      amount.textContent = money.format(category.amount);
      header.append(name, amount);
      const track = document.createElement("div");
      track.className = "breakdown-track";
      const bar = document.createElement("div");
      bar.className = "breakdown-fill";
      bar.style.width = `${category.amount / maxCategory * 100}%`;
      track.append(bar);
      row.append(header, track);
      categoryHost.append(row);
    }
  }

  const insightsHost = $("monthly-insights");
  insightsHost.replaceChildren();
  const addInsight = (icon, text, tone = "") => {
    const row = document.createElement("div");
    row.className = `monthly-insight${tone ? ` ${tone}` : ""}`;
    const marker = document.createElement("span");
    marker.className = "insight-marker";
    marker.setAttribute("aria-hidden", "true");
    marker.textContent = icon;
    const copy = document.createElement("p");
    copy.textContent = text;
    row.append(marker, copy);
    insightsHost.append(row);
  };

  if (!expenses.length) {
    addInsight("✳", `No expenses recorded in ${formatMonth(month)} yet. Your next purchase will bring your dashboard to life.`);
  } else {
    const difference = spent - previousSpent;
    const change = previousSpent > 0 ? Math.round(Math.abs(difference) / previousSpent * 100) : null;
    if (previousSpent > 0 && difference !== 0) {
      addInsight(difference > 0 ? "↑" : "↓",
        `You’ve spent ${money.format(Math.abs(difference))} ${difference > 0 ? "more" : "less"} than ${formatMonth(previousMonth)}${isCurrentMonth ? " at this point" : ""}${change === null ? "" : ` (${change}%)`}.`,
        difference > 0 ? "insight-warm" : "insight-positive");
    } else if (previousSpent === 0) {
      addInsight("↗", `Your average daily spending is ${formatAverage(spent, month)}.`);
    } else {
      addInsight("=", `Your spending is level with ${formatMonth(previousMonth)}.`);
    }

    const leader = topCategories[0];
    if (leader) {
      addInsight("◉", `${leader.name} is your biggest area of spending at ${money.format(leader.amount)} (${Math.round(leader.amount / spent * 100)}% of the total).`);
    }
    if (isCurrentMonth) {
      const projected = spent / monthElapsedDays(month) * monthDayCount(month);
      const remaining = monthDayCount(month) - monthElapsedDays(month);
      addInsight("→", `${money.format(projected)} estimated for the month at your current pace, with ${remaining} day${remaining === 1 ? "" : "s"} left.`);
    }
    if (income > 0) {
      const rate = (income - spent) / income * 100;
      addInsight(rate >= 20 ? "✓" : rate >= 0 ? "○" : "!", rate >= 0
        ? `You’ve kept ${Math.round(rate)}% of recorded income after spending.`
        : `Spending is ${money.format(spent - income)} higher than recorded income.`,
        rate >= 20 ? "insight-positive" : rate < 0 ? "insight-warm" : "");
    }
  }
}

function renderCategories() {
  const host = $("category-list");
  host.replaceChildren();
  const parents = vault.categories.filter((category) => !category.parentId);
  if (!parents.length) host.innerHTML = '<p class="side-empty">No categories yet.</p>';
  function appendBranch(category, group, depth) {
    const row = document.createElement("div");
    row.className = depth ? "category-row category-children" : "category-row";
    row.style.setProperty("--category-depth", String(depth));
    row.style.paddingLeft = `${depth * 17}px`;
    if (!depth) {
      const icon = document.createElement("span");
      icon.setAttribute("aria-hidden", "true");
      icon.textContent = categoryIcons[category.name] || "◉";
      row.append(icon);
    }
    const name = document.createElement(depth ? "span" : "strong");
    if (depth) name.className = "category-child";
    name.textContent = depth ? `↳ ${category.name}` : category.name;
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "category-edit";
    edit.textContent = "Edit";
    edit.setAttribute("aria-label", `Edit ${category.name} ${depth ? "subcategory" : "category"}`);
    edit.addEventListener("click", () => openCategoryDialog(category));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "category-delete";
    remove.textContent = "Delete";
    remove.setAttribute("aria-label", `Delete ${category.name} ${depth ? "subcategory" : "category"}`);
    remove.addEventListener("click", () => openCategoryDeleteDialog(category));
    row.append(name, edit, remove);
    group.append(row);
    for (const child of vault.categories.filter((item) => item.parentId === category.id)) {
      appendBranch(child, group, depth + 1);
    }
  }
  for (const parent of parents) {
    const group = document.createElement("div");
    group.className = "category-parent";
    appendBranch(parent, group, 0);
    host.append(group);
  }
}

function categoryHasReferences(categoryId) {
  return vault.transactions.some((item) => item.categoryId === categoryId) ||
    vault.recurring.some((item) => item.categoryId === categoryId) ||
    vault.budgets.some((item) => item.categoryId === categoryId);
}

function deleteCategoryFromVault(category, replacementId = null) {
  const parent = category.parentId ? categoryById(category.parentId) : null;
  const children = vault.categories.filter((item) => item.parentId === category.id);
  let destination = parent;

  if (!parent && (children.length || categoryHasReferences(category.id))) {
    destination = categoryById(replacementId);
    if (!destination || destination.id === category.id || destination.parentId ||
      (children.length && destination.name.toLocaleLowerCase() === "miscellaneous")) {
      throw new Error("Choose a valid replacement top-level category.");
    }
  }
  if (category.parentId && !parent) throw new Error("This subcategory has no valid parent category.");

  if (destination) {
    for (const item of [...vault.transactions, ...vault.recurring, ...vault.budgets]) {
      if (item.categoryId === category.id) item.categoryId = destination.id;
    }
    for (const child of children) child.parentId = destination.id;
  }
  vault.categories = vault.categories.filter((item) => item.id !== category.id);
}

function openCategoryDeleteDialog(category) {
  const parent = category.parentId ? categoryById(category.parentId) : null;
  if (category.parentId) {
    if (!parent) {
      window.alert("This subcategory has no valid parent category and cannot be safely deleted.");
      return;
    }
    const children = vault.categories.filter((item) => item.parentId === category.id).length;
    const warning = `Delete "${category.name}"? Its transactions, recurring entries, and budgets will be moved to "${parent.name}"${children ? `, and its ${children} child categor${children === 1 ? "y will" : "ies will"} be moved under that parent` : ""}.`;
    if (!window.confirm(warning)) return;
    deleteCategoryFromVault(category);
    void persistAndRender();
    return;
  }

  const children = vault.categories.filter((item) => item.parentId === category.id);
  const hasReferences = categoryHasReferences(category.id);
  if (!children.length && !hasReferences) {
    if (!window.confirm(`Delete "${category.name}"? This category has no transactions, recurring entries, budgets, or subcategories.`)) return;
    deleteCategoryFromVault(category);
    void persistAndRender();
    return;
  }

  const replacements = vault.categories.filter((item) =>
    !item.parentId && item.id !== category.id &&
    !(children.length && item.name.toLocaleLowerCase() === "miscellaneous"));
  if (!replacements.length) {
    window.alert("Add another top-level category before deleting this one so its contents can be kept.");
    return;
  }

  pendingCategoryDeletionId = category.id;
  $("category-delete-copy").textContent = `Deleting "${category.name}" requires a replacement. Its transactions, recurring entries, and budgets will be moved there, and its subcategories will be moved under it.`;
  renderSelect($("category-replacement"), replacements, "Choose a replacement category");
  $("category-delete-error").textContent = "";
  $("category-delete-dialog").showModal();
}

function renderBudgets(monthTransactions) {
  const host = $("budget-list");
  host.replaceChildren();
  if (!vault.budgets.length) {
    const empty = document.createElement("p");
    empty.className = "budget-empty";
    empty.textContent = "Set a monthly limit to keep your plans in sight.";
    host.append(empty);
    return;
  }
  for (const budget of vault.budgets) {
    const category = categoryById(budget.categoryId);
    const included = descendantsOf(budget.categoryId);
    const spent = monthTransactions.filter((item) => item.type === "expense" && included.has(item.categoryId)).reduce((sum, item) => sum + item.amount, 0);
    const percent = budget.amount > 0 ? spent / budget.amount * 100 : 0;
    const card = document.createElement("article");
    card.className = "budget-card";
    card.innerHTML = `<div class="budget-top"><span class="budget-name"></span><button class="text-button remove-budget" aria-label="Remove budget">Remove</button></div><div class="budget-numbers"><span></span><span></span></div><div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100"><div class="progress-fill"></div></div><p class="budget-alert" hidden></p>`;
    card.querySelector(".budget-name").textContent = category ? categoryPath(category.id) : "Deleted category";
    card.querySelector(".budget-numbers span:first-child").textContent = `${money.format(spent)} spent`;
    card.querySelector(".budget-numbers span:last-child").textContent = `of ${money.format(budget.amount)}`;
    const progress = card.querySelector(".progress-track");
    progress.setAttribute("aria-label", `${category ? categoryPath(category.id) : "Category"} budget used`);
    progress.setAttribute("aria-valuenow", String(Math.min(100, Math.round(percent))));
    const fill = card.querySelector(".progress-fill");
    fill.style.width = `${Math.min(100, percent)}%`;
    if (percent >= 100) {
      fill.classList.add("over");
      const alert = card.querySelector(".budget-alert");
      alert.hidden = false;
      alert.textContent = `Over budget by ${money.format(spent - budget.amount)}.`;
    } else if (percent >= 80) {
      const alert = card.querySelector(".budget-alert");
      alert.hidden = false;
      alert.textContent = `${Math.round(percent)}% used — approaching your limit.`;
    }
    card.querySelector(".remove-budget").addEventListener("click", () => {
      vault.budgets = vault.budgets.filter((item) => item.id !== budget.id);
      persistAndRender();
    });
    host.append(card);
  }
}

function renderTransactions() {
  const query = $("search-input").value.trim().toLocaleLowerCase();
  const categoryId = $("category-filter").value;
  const from = $("date-from").value;
  const to = $("date-to").value;
  const matches = vault.transactions.filter((transaction) => {
    const matchesText = !query || `${transaction.description} ${transaction.notes || ""} ${categoryPath(transaction.categoryId)}`.toLocaleLowerCase().includes(query);
    const matchesCategory = !categoryId || descendantsOf(categoryId).has(transaction.categoryId);
    return matchesText && matchesCategory && (!from || transaction.date >= from) && (!to || transaction.date <= to);
  }).sort((left, right) => right.date.localeCompare(left.date) || right.id.localeCompare(left.id));
  const host = $("transaction-list");
  host.replaceChildren();
  $("transactions-empty").hidden = matches.length > 0;
  for (const transaction of matches) {
    const row = document.createElement("div");
    row.className = "transaction-row";
    const icon = document.createElement("span");
    icon.className = "transaction-icon";
    icon.textContent = transaction.type === "income" ? "↙" : categoryIcons[categoryPath(transaction.categoryId).split(" · ")[0]] || "◉";
    icon.setAttribute("aria-hidden", "true");
    const description = document.createElement("div");
    const title = document.createElement("div");
    title.className = "transaction-title";
    title.textContent = transaction.description;
    const meta = document.createElement("div");
    meta.className = "transaction-meta";
    meta.textContent = `${safeFormatDate(transaction.date)} · ${categoryPath(transaction.categoryId)}${transaction.recurringId ? " · Monthly" : ""}`;
    description.append(title, meta);
    const amount = document.createElement("span");
    amount.className = `transaction-amount ${transaction.type === "income" ? "income-amount" : "expense-amount"}`;
    amount.textContent = `${transaction.type === "income" ? "+" : "−"}${money.format(transaction.amount)}`;
    const controls = document.createElement("span");
    controls.className = "transaction-controls";
    const edit = document.createElement("button");
    edit.type = "button";
    edit.textContent = "Edit";
    edit.setAttribute("aria-label", `Edit ${transaction.description}`);
    edit.addEventListener("click", () => openTransactionDialog(transaction));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Delete";
    remove.setAttribute("aria-label", `Delete ${transaction.description}`);
    remove.addEventListener("click", () => {
      if (window.confirm(`Delete "${transaction.description}"?`)) {
        if (transaction.recurringId) {
          const recurring = vault.recurring.find((item) => item.id === transaction.recurringId);
          if (recurring) {
            recurring.skippedMonths ||= [];
            const month = transaction.date.slice(0, 7);
            if (!recurring.skippedMonths.includes(month)) recurring.skippedMonths.push(month);
          }
        }
        vault.transactions = vault.transactions.filter((item) => item.id !== transaction.id);
        persistAndRender();
      }
    });
    controls.append(edit, remove);
    const right = document.createElement("div");
    right.className = "transaction-right";
    right.append(amount, controls);
    row.append(icon, description, right);
    host.append(row);
  }
}

function renderRecurring() {
  const host = $("recurring-list");
  host.replaceChildren();
  if (!vault.recurring.length) {
    const empty = document.createElement("p");
    empty.className = "side-empty";
    empty.textContent = "Monthly payments appear here.";
    host.append(empty);
    return;
  }
  for (const recurring of vault.recurring) {
    const row = document.createElement("div");
    row.className = "recurring-item";
    const info = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = recurring.description;
    const detail = document.createElement("div");
    detail.className = "recurring-info";
    detail.textContent = `${recurring.type === "income" ? "Income" : "Expense"} · ${categoryPath(recurring.categoryId)}`;
    info.append(title, detail);
    const amount = document.createElement("span");
    amount.textContent = money.format(recurring.amount);
    const remove = document.createElement("button");
    remove.className = "recurring-remove";
    remove.type = "button";
    remove.textContent = "×";
    remove.title = "Stop repeating";
    remove.setAttribute("aria-label", `Stop repeating ${recurring.description}`);
    remove.addEventListener("click", () => {
      vault.recurring = vault.recurring.filter((item) => item.id !== recurring.id);
      persistAndRender();
    });
    row.append(info, amount, remove);
    host.append(row);
  }
}

function renderFilters() {
  const all = [...vault.categories].sort((a, b) => categoryPath(a.id).localeCompare(categoryPath(b.id)));
  renderSelect($("category-filter"), all, "All categories", $("category-filter").value);
}

async function persistAndRender() {
  try {
    const salt = base64ToBytes((await readEnvelope()).salt);
    const envelope = await encryptVault(vault, cryptoKey, salt);
    await writeEnvelope(envelope);
    render();
  } catch (error) {
    window.alert(`Your changes could not be saved: ${error.message}`);
  }
}

async function materializeRecurring() {
  const now = new Date();
  const currentMonth = now.getFullYear() * 12 + now.getMonth();
  let changed = false;
  for (const recurring of vault.recurring) {
    const [startYear, startMonth, startDay] = recurring.startDate.split("-").map(Number);
    const startIndex = startYear * 12 + startMonth - 1;
    for (let index = startIndex + 1; index <= currentMonth; index += 1) {
      const date = monthOffset(startYear, startMonth - 1, index - startIndex);
      const day = Math.min(startDay, new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate());
      const occurrenceDate = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      const occurrenceId = `${recurring.id}:${occurrenceDate.slice(0, 7)}`;
      const skipped = (recurring.skippedMonths || []).includes(occurrenceDate.slice(0, 7));
      if (!skipped && occurrenceDate <= localDateKey(now) && !vault.transactions.some((transaction) => transaction.id === occurrenceId)) {
        vault.transactions.push({ id: occurrenceId, type: recurring.type, amount: recurring.amount, description: recurring.description, ...(recurring.notes ? { notes: recurring.notes } : {}), date: occurrenceDate, categoryId: recurring.categoryId, recurringId: recurring.id });
        changed = true;
      }
    }
  }
  if (changed) await persistAndRender();
}

async function unlock(passphrase, isNew) {
  const existing = await readEnvelope();
  if (isNew) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    cryptoKey = await deriveKey(passphrase, salt);
    vault = starterVault();
    const envelope = await encryptVault(vault, cryptoKey, salt);
    await writeEnvelope(envelope);
  } else {
    const salt = base64ToBytes(existing.salt);
    const key = await deriveKey(passphrase, salt);
    let decrypted;
    try { decrypted = await decryptVault(existing, key); }
    catch { throw new Error("That passphrase didn't unlock this vault. Please try again."); }
    if (!validateVault(decrypted)) throw new Error("The encrypted vault data is invalid.");
    cryptoKey = key;
    vault = decrypted;
    for (const name of ["transactions", "categories", "budgets", "recurring"]) if (!Array.isArray(vault[name])) vault[name] = [];
    if (ensureCategoryDefaults(vault)) {
      await writeEnvelope(await encryptVault(vault, cryptoKey, salt));
    }
    await writeEnvelope(await readEnvelope());
  }
  $("passphrase").value = "";
  $("confirm-passphrase").value = "";
  $("unlock-screen").hidden = true;
  $("app").hidden = false;
  $("change-passphrase-button").hidden = false;
  $("change-passphrase-button").hidden = false;
  armIdleLock();
  await materializeRecurring();
  render();
}

async function updateVaultPassphrase(currentPassphrase, newPassphrase) {
  const currentEnvelope = await readEnvelope();
  if (!currentEnvelope) throw new Error("The encrypted vault could not be found.");
  const oldKey = await deriveKey(currentPassphrase, base64ToBytes(currentEnvelope.salt));
  let storedVault;
  try {
    storedVault = await decryptVault(currentEnvelope, oldKey);
  } catch {
    throw new Error("Your current passphrase is incorrect.");
  }
  if (!validateVault(storedVault)) throw new Error("The encrypted vault data is invalid.");
  if (JSON.stringify(storedVault) !== JSON.stringify(vault)) {
    throw new Error("The saved vault changed in another tab. Close other Momentum tabs, reopen this one, and try again.");
  }
  if (currentPassphrase === newPassphrase) throw new Error("Choose a new passphrase different from your current one.");

  const newSalt = crypto.getRandomValues(new Uint8Array(16));
  const newKey = await deriveKey(newPassphrase, newSalt);
  const newEnvelope = await encryptVault(vault, newKey, newSalt);
  let externalCopySaved = false;
  if (localVaultFileAvailable) {
    await writeLocalVaultFile(newEnvelope);
    externalCopySaved = true;
  }
  try {
    await writeBrowserEnvelope(newEnvelope);
  } catch (error) {
    if (!externalCopySaved) throw new Error(`The encrypted vault could not be re-encrypted in browser storage: ${error.message}`);
    cryptoKey = newKey;
    $("storage-status").textContent = "Passphrase changed · browser copy will refresh on next launch";
    $("change-passphrase-dialog").close();
    lockVault();
    window.alert("The new passphrase was saved to the encrypted local vault file, but the browser copy could not be updated. Momentum has been locked. Reopen it and use your new passphrase.");
    return;
  }

  cryptoKey = newKey;
  $("storage-status").textContent = localVaultFileAvailable
    ? "Passphrase changed · encrypted vault saved automatically"
    : "Passphrase changed · encrypted vault saved in this browser";
  $("current-passphrase").value = "";
  $("new-passphrase").value = "";
  $("confirm-new-passphrase").value = "";
  $("change-passphrase-dialog").close();
}

function armIdleLock() {
  window.clearTimeout(idleTimer);
  idleTimer = window.setTimeout(lockVault, 5 * 60 * 1000);
}

function lockVault() {
  if (!vault) return;
  vault = null;
  cryptoKey = null;
  window.clearTimeout(idleTimer);
  $("app").hidden = true;
  $("unlock-screen").hidden = false;
  $("change-passphrase-button").hidden = true;
  $("passphrase").value = "";
  $("confirm-passphrase").value = "";
  $("unlock-error").textContent = "";
  setUnlockMode(false);
}

function openTransactionDialog(transaction, recurringDefault = false) {
  renderTransactionCategoryPicker(transaction?.categoryId);
  $("transaction-dialog-title").textContent = transaction ? "Edit transaction" : "Add transaction";
  $("transaction-id").value = transaction?.id || "";
  $("transaction-type").value = transaction?.type || "expense";
  $("transaction-amount").value = transaction?.amount ?? "";
  $("transaction-description").value = transaction?.description || "";
  $("transaction-notes").value = transaction?.notes || "";
  $("transaction-date").value = transaction?.date || localDateKey(new Date());
  $("transaction-recurring").checked = Boolean(transaction?.recurringId) || recurringDefault;
  $("transaction-recurring").disabled = Boolean(transaction?.id);
  $("transaction-error").textContent = "";
  $("transaction-dialog").showModal();
}

function openCategoryDialog(category) {
  $("category-dialog-title").textContent = category ? "Edit category" : "Add category";
  $("category-id").value = category?.id || "";
  $("category-name").value = category?.name || "";
  const descendants = category ? descendantsOf(category.id) : new Set();
  const parents = vault.categories.filter((item) =>
    item.id !== category?.id && !descendants.has(item.id) && item.name.toLocaleLowerCase() !== "miscellaneous");
  renderSelect($("category-parent"), parents, "None — top-level category", category?.parentId || "");
  $("category-error").textContent = "";
  $("category-dialog").showModal();
}

function downloadFile(filename, contents, type) {
  const url = URL.createObjectURL(new Blob([contents], { type }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function exportBackup() {
  try {
    const envelope = await readEnvelope();
    downloadFile(`momentum-backup-${localDateKey(new Date())}.json`, `${JSON.stringify({ app: "goodroot", ...envelope }, null, 2)}\n`, "application/json");
  } catch (error) { window.alert(`The encrypted backup could not be exported: ${error.message}`); }
}

function csvCell(value) {
  const text = String(value ?? "");
  const spreadsheetSafe = /^[\s]*[=+\-@]/.test(text) ? `'${text}` : text;
  return `"${spreadsheetSafe.replace(/"/g, '""')}"`;
}

function exportCsv() {
  const header = ["Date", "Type", "Description", "Comments or extra details", "Category", "Amount (GBP)", "Monthly recurring"];
  const lines = vault.transactions.slice().sort((a, b) => a.date.localeCompare(b.date)).map((item) => [
    item.date, item.type, item.description, item.notes || "", categoryPath(item.categoryId), item.amount.toFixed(2), item.recurringId ? "Yes" : "No"
  ]);
  downloadFile(`momentum-transactions-${localDateKey(new Date())}.csv`, [header, ...lines].map((row) => row.map(csvCell).join(",")).join("\r\n"), "text/csv;charset=utf-8");
}

async function restoreBackup(file) {
  const error = $("unlock-error");
  const submit = $("unlock-submit");
  submit.disabled = true;
  error.textContent = "";
  setUnlockStatus("Restoring your encrypted backup…");
  try {
    const backup = JSON.parse(await file.text());
    const { app, ...envelope } = backup;
    if (app !== "goodroot") throw new Error("This isn't a Momentum encrypted backup.");
    const passphrase = $("passphrase").value;
    if (!passphrase) throw new Error("Enter the backup passphrase first.");
    const key = await deriveKey(passphrase, base64ToBytes(envelope.salt));
    let restored;
    try { restored = await decryptVault(envelope, key); }
    catch { throw new Error("That passphrase didn't unlock this backup."); }
    if (!validateVault(restored)) throw new Error("The backup data is invalid.");
    ensureCategoryDefaults(restored);
    if (await readEnvelope() && !window.confirm("Restoring this backup replaces the vault currently stored in this browser. Continue?")) return;
    const oldKey = cryptoKey;
    const oldVault = vault;
    try {
      const migratedEnvelope = await encryptVault(restored, key, base64ToBytes(envelope.salt));
      await writeEnvelope(migratedEnvelope);
      cryptoKey = key;
      vault = restored;
    } catch (writeError) {
      cryptoKey = oldKey;
      vault = oldVault;
      throw writeError;
    }
    $("passphrase").value = "";
    $("confirm-passphrase").value = "";
    $("unlock-screen").hidden = true;
    $("app").hidden = false;
    armIdleLock();
    await materializeRecurring();
    render();
  } catch (restoreError) {
    setUnlockStatus("");
    showError(error, restoreError.message || "The encrypted backup could not be restored.");
  } finally {
    setUnlockStatus("");
    submit.disabled = false;
    $("backup-file").value = "";
  }
}

function bindEvents() {
  $("unlock-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = $("unlock-submit");
    submit.disabled = true;
    $("unlock-error").textContent = "";
    setUnlockStatus("Checking your encrypted data…");
    try {
      const passphrase = $("passphrase").value;
      const isNew = !(await readEnvelope());
      if (isNew && passphrase !== $("confirm-passphrase").value) {
        setUnlockStatus("");
        showError($("unlock-error"), "The passphrases don't match. Please re-enter them.");
        return;
      }
      if (isNew && passphrase.length < 12) {
        setUnlockStatus("");
        showError($("unlock-error"), "Choose a passphrase with at least 12 characters.");
        return;
      }
      setUnlockStatus(isNew ? "Creating your encrypted vault…" : "Unlocking your encrypted data…");
      await new Promise((resolve) => requestAnimationFrame(resolve));
      await unlock(passphrase, isNew);
    } catch (error) {
      cryptoKey = null;
      vault = null;
      setUnlockStatus("");
      showError($("unlock-error"), error.message || "The vault could not be unlocked.");
    }
    finally { submit.disabled = false; }
  });
  $("previous-month").addEventListener("click", () => {
    selectedDashboardMonth = shiftMonthKey(selectedDashboardMonth, -1);
    render();
  });
  $("next-month").addEventListener("click", () => {
    if (selectedDashboardMonth >= monthKey()) return;
    selectedDashboardMonth = shiftMonthKey(selectedDashboardMonth, 1);
    render();
  });
  for (const [page, id] of [["overview", "overview-tab"], ["spending", "spending-tab"], ["budgets", "budgets-tab"]]) {
    $(id).addEventListener("click", () => setActivePage(page));
  }
  $("add-button").addEventListener("click", () => openTransactionDialog(null));
  $("transaction-type").addEventListener("change", () => {
    if ($("transaction-id").value) return;
    renderTransactionCategoryPicker();
  });
  $("budget-button").addEventListener("click", () => {
    const categories = [...vault.categories];
    renderSelect($("budget-category"), categories, null, categories[0]?.id);
    $("budget-amount").value = "";
    $("budget-error").textContent = "";
    $("budget-dialog").showModal();
  });
  $("category-button").addEventListener("click", () => openCategoryDialog(null));
  $("recurring-button").addEventListener("click", () => openTransactionDialog(null, true));
  $("category-delete-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const category = categoryById(pendingCategoryDeletionId);
    const replacementId = $("category-replacement").value;
    if (!category || !replacementId) {
      showError($("category-delete-error"), "Choose a replacement category.");
      return;
    }
    const replacement = categoryById(replacementId);
    if (!replacement || replacement.parentId || replacement.id === category.id) {
      showError($("category-delete-error"), "Choose a different top-level category.");
      return;
    }
    const children = vault.categories.filter((item) => item.parentId === category.id);
    if (children.length && replacement.name.toLocaleLowerCase() === "miscellaneous") {
      showError($("category-delete-error"), "Miscellaneous cannot contain subcategories. Choose another category.");
      return;
    }
    if (!window.confirm(`Delete "${category.name}" and move its contents to "${replacement.name}"?`)) return;
    deleteCategoryFromVault(category, replacement.id);
    pendingCategoryDeletionId = null;
    $("category-delete-dialog").close();
    await persistAndRender();
  });
  $("category-delete-dialog").addEventListener("close", () => {
    pendingCategoryDeletionId = null;
  });
  $("transaction-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const amount = Number($("transaction-amount").value);
    const description = $("transaction-description").value.trim();
    const notes = $("transaction-notes").value.trim();
    if (!Number.isFinite(amount) || amount <= 0 || !description) {
      showError($("transaction-error"), "Enter a valid amount and description.");
      return;
    }

    const id = $("transaction-id").value;
      const recurring = $("transaction-recurring").checked && !id ? newId() : null;
    const transaction = {
      id: id || (recurring ? `${recurring}:${$("transaction-date").value.slice(0, 7)}` : newId()),
      type: $("transaction-type").value,
      amount,
      description,
      ...(notes ? { notes } : {}),
      date: $("transaction-date").value,
      categoryId: $("transaction-category").value,
      ...(id && vault.transactions.find((item) => item.id === id)?.recurringId ? { recurringId: vault.transactions.find((item) => item.id === id).recurringId } : {}),
      ...(recurring ? { recurringId: recurring } : {})
    };
    if (!transaction.date || !transaction.categoryId) {
      showError($("transaction-error"), "Choose a date and a specific subcategory.");
      return;
    }
    if (vault.categories.some((category) => category.parentId === transaction.categoryId)) {
      showError($("transaction-error"), "Choose a subcategory instead of a parent category.");
      return;
    }
    if (id) vault.transactions = vault.transactions.map((item) => item.id === id ? transaction : item);
    else vault.transactions.push(transaction);
    if (recurring) vault.recurring.push({
      id: recurring, type: transaction.type, amount: transaction.amount, description: transaction.description,
      ...(transaction.notes ? { notes: transaction.notes } : {}),
      categoryId: transaction.categoryId, startDate: transaction.date, skippedMonths: []
    });
    $("transaction-dialog").close();
    await persistAndRender();
  });
  $("budget-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const categoryId = $("budget-category").value;
    const amount = Number($("budget-amount").value);
    if (!categoryId || !Number.isFinite(amount) || amount <= 0) {
      showError($("budget-error"), "Choose a category and enter a positive monthly limit.");
      return;
    }
    const existing = vault.budgets.find((item) => item.categoryId === categoryId);
    if (existing) existing.amount = amount;
    else vault.budgets.push({ id: newId(), categoryId, amount });
    $("budget-dialog").close();
    await persistAndRender();
  });
  $("category-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const id = $("category-id").value;
    const name = $("category-name").value.trim();
    const parentId = $("category-parent").value || null;
    if (!name) {
      showError($("category-error"), "Enter a category name.");
      return;
    }
    if (vault.categories.some((item) => item.id !== id && item.parentId === parentId && item.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
      showError($("category-error"), "A category with that name already exists here.");
      return;
    }
    if (name.toLocaleLowerCase() === "miscellaneous" && vault.categories.some((item) => item.parentId === id)) {
      showError($("category-error"), "Miscellaneous is a leaf category and cannot contain subcategories.");
      return;
    }
    if (id) {
      const category = categoryById(id);
      category.name = name;
      category.parentId = parentId;
    } else vault.categories.push({ id: newId(), name, parentId });
    ensureRootOthers(vault);
    $("category-dialog").close();
    await persistAndRender();
  });
  $("search-input").addEventListener("input", renderTransactions);
  for (const filter of ["category-filter", "date-from", "date-to"]) $(filter).addEventListener("change", renderTransactions);
  $("clear-filters").addEventListener("click", () => {
    $("search-input").value = "";
    $("category-filter").value = "";
    $("date-from").value = "";
    $("date-to").value = "";
    renderTransactions();
  });
  $("backup-button").addEventListener("click", exportBackup);
  $("change-passphrase-button").addEventListener("click", () => {
    $("current-passphrase").value = "";
    $("new-passphrase").value = "";
    $("confirm-new-passphrase").value = "";
    $("change-passphrase-error").textContent = "";
    $("change-passphrase-dialog").showModal();
    $("current-passphrase").focus();
  });
  $("change-passphrase-dialog").addEventListener("close", () => {
    $("current-passphrase").value = "";
    $("new-passphrase").value = "";
    $("confirm-new-passphrase").value = "";
  });
  $("change-passphrase-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const currentPassphrase = $("current-passphrase").value;
    const newPassphrase = $("new-passphrase").value;
    const confirmation = $("confirm-new-passphrase").value;
    if (newPassphrase.length < 12) {
      showError($("change-passphrase-error"), "Choose a new passphrase with at least 12 characters.");
      return;
    }
    if (newPassphrase !== confirmation) {
      showError($("change-passphrase-error"), "The new passphrases do not match.");
      return;
    }
    const submit = $("change-passphrase-submit");
    submit.disabled = true;
    showError($("change-passphrase-error"), "Re-encrypting your private vault…");
    try {
      await updateVaultPassphrase(currentPassphrase, newPassphrase);
    } catch (error) {
      showError($("change-passphrase-error"), error.message || "The passphrase could not be changed.");
    } finally {
      submit.disabled = false;
    }
  });
  $("csv-button").addEventListener("click", exportCsv);
  $("lock-button").addEventListener("click", lockVault);
  $("privacy-button").addEventListener("click", () => $("privacy-dialog").showModal());
  $("backup-file").addEventListener("change", (event) => {
    if (event.target.files[0]) void restoreBackup(event.target.files[0]);
  });
  for (const button of document.querySelectorAll("[data-close]")) button.addEventListener("click", () => button.closest("dialog").close());
  for (const activity of ["pointerdown", "keydown", "touchstart"]) document.addEventListener(activity, () => { if (vault) armIdleLock(); }, { passive: true });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && vault) lockVault();
  });
  window.addEventListener("pagehide", () => {
    closeLauncherSession();
    vault = null;
    cryptoKey = null;
  });
}

function setActivePage(page) {
  for (const name of ["overview", "spending", "budgets"]) {
    const selected = name === page;
    $(`${name}-page`).hidden = !selected;
    const tab = $(`${name}-tab`);
    tab.classList.toggle("active", selected);
    if (selected) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
  $("add-button").hidden = page === "budgets";
}

async function start() {
  if (!window.isSecureContext || !window.crypto?.subtle || !window.indexedDB) {
    $("unlock-title").textContent = "A secure browser is needed.";
    $("unlock-description").textContent = "Momentum needs a secure context with Web Crypto and IndexedDB. Open it on localhost or through HTTPS.";
    $("unlock-form").hidden = true;
    $("backup-file").hidden = true;
    return;
  }
  try {
    startLauncherSession();
    database = await openDatabase();
    await initializeLocalVaultFile();
    setUnlockMode(!(await readEnvelope()));
    bindEvents();
    if ("serviceWorker" in navigator) void navigator.serviceWorker.register("./sw.js").catch((error) => console.warn("Offline caching is unavailable:", error));
  } catch (error) {
    $("unlock-title").textContent = "Private storage is unavailable.";
    $("unlock-description").textContent = `Momentum could not open encrypted browser storage: ${error.message}`;
    $("unlock-form").hidden = true;
  }
}

window.addEventListener("pageshow", (event) => {
  if (event.persisted) startLauncherSession();
});

void start();
