// shell.js - the parts every EERIE app shares (app-related/tauri2/tauri_ui.txt):
// the theme switch, Settings, the footer's usage line and links, and on the
// Mac App Store build the 7-day trial and the one-time purchase. Loaded after
// the main script, so switchTab and openExternal already exist.
(() => {
const TAURI = window.__TAURI__ || null;
const invoke = TAURI ? TAURI.core.invoke : () => Promise.reject(new Error("Not running inside the app."));
const $ = (id) => document.getElementById(id);
const root = document.documentElement;
const isMac = root.classList.contains("mac");
const isApple = isMac || root.classList.contains("ios");
const APP_NAME = "Store Asset Studio";
const store = {
  get(k, d) { try { const v = localStorage.getItem("sas." + k); return v == null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem("sas." + k, v); } catch {} },
};

// ── Theme ──
const SUN = '<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4.5" fill="currentColor"/><g stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 2.5v2.6M12 18.9v2.6M2.5 12h2.6M18.9 12h2.6M5.22 5.22l1.84 1.84M16.94 16.94l1.84 1.84M18.78 5.22l-1.84 1.84M7.06 16.94l-1.84 1.84"/></g></svg>';
const MOON = '<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 14.2A8.6 8.6 0 0 1 9.8 3.5a8.6 8.6 0 1 0 10.7 10.7z" fill="currentColor"/></svg>';
const currentTheme = () => (root.getAttribute("data-theme") === "light" ? "light" : "dark");
function applyTheme(t) {
  root.setAttribute("data-theme", t);
  store.set("theme", t);
  $("themeToggle").innerHTML = t === "dark" ? SUN : MOON;
  $("themeToggle").title = t === "dark" ? "Switch to light theme" : "Switch to dark theme";
  invoke("set_window_theme", { theme: t }).catch(() => {});
}
$("themeToggle").addEventListener("click", () => applyTheme(currentTheme() === "dark" ? "light" : "dark"));
applyTheme(currentTheme());

// ── Settings ──
let lastFocus = null;
function openSettings() {
  if (buyScreen) return;
  lastFocus = document.activeElement;
  $("settingsScrim").hidden = false;
  $("settingsDone").focus();
}
function closeSettings() {
  if ($("settingsScrim").hidden) return;
  $("settingsScrim").hidden = true;
  if (lastFocus && lastFocus.focus) lastFocus.focus();
}
$("settingsBtn").addEventListener("click", openSettings);
$("settingsClose").addEventListener("click", closeSettings);
$("settingsDone").addEventListener("click", closeSettings);
$("settingsScrim").addEventListener("click", (e) => { if (e.target === e.currentTarget) closeSettings(); });
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!$("alertScrim").hidden) { closeAlert(); e.preventDefault(); return; }
    // The purchase page: Esc closes the offer only.
    if (buyScreen) { if (buyScreen === "offer") closeBuyPage(); e.preventDefault(); return; }
    if (!$("settingsScrim").hidden) { closeSettings(); e.preventDefault(); }
  }
  if (e.key === "," && (e.metaKey || e.ctrlKey) && !buyScreen) { e.preventDefault(); openSettings(); }
});

// ── Footer: links, and the usage line (version | CPU | RAM | Cache) ──
if (isApple) $("coffeeLink").remove();
document.querySelectorAll(".flink[data-url]").forEach((a) => {
  a.addEventListener("click", (e) => openExternal(e, a.dataset.url));
});
let appVersionStr = "", cacheSizeStr = "", cpuStr = "", ramStr = "";
let metricsOn = store.get("metricsOn", "1") !== "0";
let usageTimer = null;
function updateBrandSub() {
  const parts = [];
  if (appVersionStr) parts.push("v" + appVersionStr);
  if (metricsOn) {
    if (cpuStr && cpuStr !== "n/a") parts.push("CPU: " + cpuStr);
    if (ramStr && ramStr !== "n/a") parts.push("RAM: " + ramStr);
    if (cacheSizeStr) parts.push("Cache: " + cacheSizeStr);
  }
  $("brandSub").textContent = parts.join(" | ");
}
function formatBytes(n) {
  if (!n) return "0 KB";
  if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + " KB";
  return (n / (1024 * 1024)).toFixed(1) + " MB";
}
function refreshUsage() {
  invoke("usage").then(([cpu, ram]) => { cpuStr = cpu; ramStr = ram; updateBrandSub(); }).catch(() => {});
  invoke("cache_size").then((n) => { cacheSizeStr = formatBytes(n); updateBrandSub(); }).catch(() => {});
}
function applyMetrics(on) {
  metricsOn = on;
  store.set("metricsOn", on ? "1" : "0");
  $("metricsSwitch").checked = on;
  clearInterval(usageTimer);
  if (!on) { cpuStr = ""; ramStr = ""; cacheSizeStr = ""; }
  updateBrandSub();
  if (on) { refreshUsage(); usageTimer = setInterval(refreshUsage, 2000); }
}
$("metricsSwitch").addEventListener("change", () => applyMetrics($("metricsSwitch").checked));
invoke("app_version").then((v) => { appVersionStr = v; updateBrandSub(); }).catch(() => {});
applyMetrics(metricsOn);

// ── Seven days free, then buy it once (Mac App Store build) ───────────────
// Windows is sold through the Microsoft Store and never sees any of this. The
// store decides everything; the app only asks and shows.
// Layout: app-related/apple/paywall_layout.txt. Words and states:
// app-related/apple/free_trial_model.txt.
const TRIAL_DAYS = 7;
// The same words are in lib.rs/licensing.rs; keep them identical.
const STORE_UNREACHABLE = "Can't connect to the App Store. Check your internet connection and try again.";

let owned = false;
let trialStartMs = 0;
let hasAccess = true;
let unlockPrice = "";
let licenseBusy = false;
let storeBuild = false;     // the Mac App Store build
let storeLive = false;      // the store answered about our items
let clockAhead = 0;         // the store's trial clock minus this Mac's, never below zero
let buyScreen = "";         // "", "start", "paywall" or "offer"
let licPreview = false;     // the dev preview is on: nothing goes to the store

const APPLE_STOPS = "saving icons and screenshots";
const BENEFITS = [
  "Every app icon size from one picture",
  "Icons for 8 stores and platforms",
  "Screenshots fitted to each store's sizes",
  "Works offline, nothing leaves your Mac",
];
const TICK_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const CROSS_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';

// Cancel on Apple's own purchase sheet comes back looking exactly like a
// failure, so it is caught first and never blamed on the person.
const isUserCancel = (e) => /cancel/i.test(String(e || ""));
const CANCEL_NOTE = "Purchase canceled.";

function friendlyStoreError(e) {
  const words = String(e && e.message ? e.message : e || "").replace(/^Error:\s*/, "");
  if (words === STORE_UNREACHABLE) return words;
  if (/unavailable|network|connect|offline|not found|product/i.test(words)) return STORE_UNREACHABLE;
  return "The purchase did not go through. Try again.";
}

// A message on the purchase page, or, with no page (Settings), an alert.
const buyMsg = () => document.querySelector("#buyPage .buy-page-msg");
function showLicenseNote(line, words) {
  if (!line) return showAlert(words);
  line.textContent = words;
  line.classList.add("note");
}
function showLicenseError(line, words) {
  if (!line) return showAlert(words);
  line.textContent = words;
  line.classList.remove("note");
}
function showAlert(words) {
  $("alertText").textContent = words;
  $("alertScrim").hidden = false;
  $("alertOk").focus();
}
function closeAlert() { $("alertScrim").hidden = true; }
$("alertOk").addEventListener("click", closeAlert);

const trialLeftMs = () => trialStartMs + TRIAL_DAYS * 86400000 - (Date.now() + clockAhead);

// Owning it, or being inside the seven days, opens the app. Never having
// started shows the start page. A trial that has run out shows the paywall.
// The trial bar is the one place to buy while the app is open.
function computeAccessAndUI() {
  const bar = $("trialBar"), text = $("trialText"), buy = $("trialBuy");
  if (!storeBuild || owned) {
    hasAccess = true;
    bar.hidden = true;
    if (buyScreen) closeBuyPage();
    return;
  }
  if (!storeLive) {
    hasAccess = true;
    if (buyScreen && buyScreen !== "offer") closeBuyPage();
    text.textContent = `${APP_NAME} is a one-time purchase`;
    buy.textContent = `Buy ${APP_NAME}`;
    buy.onclick = openOffer;
    bar.hidden = buyScreen === "start" || buyScreen === "paywall";
    return;
  }
  if (trialStartMs > 0) {
    const left = trialLeftMs();
    if (left > 0) {
      hasAccess = true;
      if (buyScreen && buyScreen !== "offer") closeBuyPage();
      const days = Math.max(1, Math.ceil(left / 86400000));
      text.textContent = days === 1 ? "1 day left in your free trial" : `${days} days left in your free trial`;
      buy.textContent = unlockPrice ? `Buy for ${unlockPrice}` : "Buy";
      buy.onclick = () => buyUnlock(null);
      bar.hidden = false;
      return;
    }
    hasAccess = false;
    bar.hidden = true;
    showBuyPage("paywall");
    return;
  }
  hasAccess = false;
  bar.hidden = true;
  showBuyPage("start");
}

function applyStatus(status) {
  storeLive = !!(status && status.storeReady);
  if (!storeLive) return;
  owned = !!status.owned;
  trialStartMs = Number(status.trialStartMs) || 0;
  clockAhead = Math.max(0, (Number(status.nowMs) || 0) - Date.now());
}

// Asks the store again. A thrown answer counts as no answer.
async function refreshStore() {
  try { applyStatus(await invoke("iap_status")); } catch { storeLive = false; }
  if (storeLive || !unlockPrice) unlockPrice = (await invoke("iap_price").catch(() => "")) || unlockPrice;
}

// The dev preview switch, read only in a development build (or straight in a
// browser, where nothing is sold). localStorage "sas_dev_license" =
// "start", "trial", "expired", "owned" or "silent", with ":noprice" after it
// for the wording with no price, then reload.
async function devPreviewFlag() {
  const devOk = !TAURI || (await invoke("dev_build").catch(() => false));
  if (!devOk) return "";
  try { return localStorage.getItem("sas_dev_license") || ""; } catch { return ""; }
}

async function initLicensing() {
  const flag = await devPreviewFlag();
  storeBuild = (isMac && !!TAURI) || (!TAURI && !!flag);
  if (!storeBuild) { owned = true; hasAccess = true; return; }
  $("setRestore").hidden = false;
  $("setRestoreGap").hidden = false;
  $("settingsActions").classList.add("with-restore");
  if (flag) {
    const [mode, price] = flag.split(":");
    licPreview = true;
    storeLive = mode !== "silent";
    unlockPrice = price === "noprice" ? "" : "4,99 €";
    owned = mode === "owned";
    trialStartMs = mode === "trial" ? Date.now() - 2 * 86400000 : mode === "expired" ? Date.now() - 8 * 86400000 : 0;
    computeAccessAndUI();
    return;
  }
  await refreshStore();
  computeAccessAndUI();
  // The page sees the trial end the moment it does, and a purchase made on
  // another Mac opens this one when the app comes back to the front.
  setInterval(computeAccessAndUI, 60000);
  document.addEventListener("visibilitychange", async () => {
    if (document.hidden || owned) return;
    await refreshStore();
    computeAccessAndUI();
  });
}

// The trial bar's "Buy Store Asset Studio" while the store has not answered: the page
// as an offer, with a way out. It asks the store again first.
async function openOffer() {
  showBuyPage("offer");
  if (licPreview) return;
  await refreshStore();
  if (buyScreen === "offer") showBuyPage("offer");
  computeAccessAndUI();
}

function h(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function showBuyPage(kind) {
  const page = $("buyPage");
  if (buyScreen === kind && !page.hidden && kind !== "offer") return;
  buyScreen = kind;
  const price = unlockPrice;
  // Anything open underneath stays closed while the page is up.
  closeAlert(); closeSettings();

  const icon = h("div", "buy-page-icon");
  const mark = h("img");
  mark.src = "app-icon-256.png";
  mark.alt = "";
  icon.appendChild(mark);
  const title = h("h2", "buy-page-title",
    kind === "start" ? APP_NAME : kind === "paywall" ? "Your free trial has ended" : `Buy ${APP_NAME}`);
  title.id = "buyTitle";
  const line = h("p", "buy-page-line",
    (kind === "start"
      ? "Turns one picture into every app icon and store picture."
      : `Buy ${APP_NAME} to keep ${APPLE_STOPS}.`) + (price ? "" : " You pay once."));
  const intro = [icon, title, line];

  let priceBox = null;
  if (price) {
    priceBox = h("div", "buy-page-price");
    priceBox.append(h("span", "buy-page-plan", "Lifetime"), h("strong", "", price), h("span", "buy-page-paid", "Paid once. Not a subscription."));
  }

  let steps = null;
  if (kind === "start") {
    steps = h("ol", "buy-page-steps");
    [
      ["Today", `Every feature, free for ${TRIAL_DAYS} days.`],
      [`Day ${TRIAL_DAYS}`, "The free trial ends. Nothing is charged."],
      ["After that", `Saving icons and screenshots stops until you buy ${APP_NAME}.`],
    ].forEach(([head, words]) => {
      const li = h("li");
      li.append(h("strong", "", head), h("span", "", words));
      steps.appendChild(li);
    });
  }

  const benefits = h("ul", "buy-page-benefits");
  BENEFITS.forEach((b) => {
    const li = h("li");
    const tick = h("span", "buy-page-tick");
    tick.innerHTML = TICK_SVG;
    li.append(tick, h("span", "buy-page-benefit", b));
    benefits.appendChild(li);
  });

  const msg = h("p", "buy-page-msg");
  msg.setAttribute("aria-live", "polite");
  const main = h("button", "buy-page-main",
    kind === "start" ? "Start Free Trial" : price ? `Buy for ${price}` : `Buy ${APP_NAME}`);
  main.type = "button";
  main.onclick = () => (kind === "start" ? startTrial() : buyUnlock(buyMsg));
  const small = kind === "start" ? h("p", "buy-page-small", "Nothing is charged automatically.") : null;
  const restore = h("button", "buy-page-restore", "Restore Purchases");
  restore.type = "button";
  restore.onclick = () => restoreUnlock(buyMsg);
  let close = null;
  if (kind === "offer") {
    close = h("button", "buy-page-close");
    close.type = "button";
    close.setAttribute("aria-label", "Not Now");
    close.title = "Not Now";
    close.innerHTML = CROSS_SVG;
    close.onclick = closeBuyPage;
  }

  page.classList.add("mac");
  page.replaceChildren();
  const left = h("div", "buy-mac-left");
  left.append(...intro, benefits);
  const right = h("div", "buy-mac-right");
  right.append(...[priceBox, steps, main, small, restore, msg].filter(Boolean));
  const pair = h("div", "buy-mac");
  pair.append(left, right);
  if (close) page.appendChild(close);
  page.appendChild(pair);
  page.hidden = false;
  $("trialBar").hidden = true;
}

function closeBuyPage() {
  const page = $("buyPage");
  buyScreen = "";
  page.hidden = true;
  page.replaceChildren();
  computeAccessAndUI();
}

async function startTrial() {
  if (licenseBusy) return;
  licenseBusy = true;
  const msg = buyMsg();
  const btn = document.querySelector("#buyPage .buy-page-main");
  if (btn) btn.disabled = true;
  try {
    if (licPreview) trialStartMs = Date.now();
    else { await invoke("iap_start_trial"); await refreshStore(); }
    computeAccessAndUI();
  } catch (e) {
    if (isUserCancel(e)) showLicenseNote(msg, CANCEL_NOTE);
    else showLicenseError(msg, friendlyStoreError(e));
  } finally {
    licenseBusy = false;
    if (btn && btn.isConnected) btn.disabled = false;
  }
}

async function buyUnlock(msgFn) {
  if (licenseBusy) return;
  licenseBusy = true;
  const msg = msgFn ? msgFn() : null;
  const btn = msgFn ? document.querySelector("#buyPage .buy-page-main") : $("trialBuy");
  if (btn) btn.disabled = true;
  try {
    if (licPreview) owned = true;
    else { await invoke("iap_buy"); await refreshStore(); }
    computeAccessAndUI();
  } catch (e) {
    if (isUserCancel(e)) showLicenseNote(msg, CANCEL_NOTE);
    else showLicenseError(msg, friendlyStoreError(e));
  } finally {
    licenseBusy = false;
    if (btn && btn.isConnected) btn.disabled = false;
  }
}

// Settings passes no message line, so its answer comes in an alert.
async function restoreUnlock(msgFn) {
  if (licenseBusy) return;
  licenseBusy = true;
  const msg = msgFn ? msgFn() : null;
  try {
    if (!licPreview) {
      await invoke("iap_restore");
      const status = await invoke("iap_status");
      if (!status || !status.storeReady) { showLicenseError(msg, STORE_UNREACHABLE); return; }
      applyStatus(status);
    }
    // Redraw first: it may close the page the message would go on.
    computeAccessAndUI();
    const after = msgFn && buyScreen ? buyMsg() : null;
    showLicenseNote(after, owned ? "Purchase restored." : "No purchase found for this Apple ID.");
  } catch (e) {
    if (isUserCancel(e)) showLicenseNote(msg, CANCEL_NOTE);
    else showLicenseError(msg, friendlyStoreError(e));
  } finally {
    licenseBusy = false;
  }
}
$("setRestore").addEventListener("click", () => restoreUnlock(null));


initLicensing();
// Saving asks this first; the app's own Rust side checks again.
window.sasHasAccess = () => {
  if (!hasAccess) { computeAccessAndUI(); return false; }
  return true;
};
})();
