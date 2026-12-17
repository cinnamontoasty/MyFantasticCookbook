// ============================================================
// COOKBOOK APP — Firebase-synced version
// ============================================================
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getFirestore, doc, getDoc, setDoc, onSnapshot
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import {
  getAuth, signInAnonymously, onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { firebaseConfig } from "./firebase-config.js";
import { STARTER_RECIPES } from "./starter-recipes.js";

// ---------- Firebase init ----------
let app, db, auth, userId = null;
let syncState = "connecting"; // connecting | needs-code | synced | offline | error
let unsubscribeSnapshot = null;

// The sync code is the real identity now -- not the anonymous auth UID.
// Anonymous auth still runs underneath (Firestore rules require *some*
// signed-in user), but every device that enters the same code lands on
// the exact same document, regardless of which browser or phone it is.
const SYNC_CODE_KEY = "cookbook_sync_code";
let syncCode = null; // e.g. "BethKitchen"

try {
  app = initializeApp(firebaseConfig);
  db = getFirestore(app);
  auth = getAuth(app);
} catch (e) {
  console.error("Firebase init failed", e);
  syncState = "error";
}

let recipes = [];
let currentView = { name: "list" };
let loaded = false;
let showImportModal = false;
let showSettingsModal = false;
let importText = "";
let importError = "";

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// ---------- Labels ----------
// Each recipe carries three labels:
//   plan    -> which tab it lives in (Everyday, or the LOWEST South Beach
//              phase it fits; later phases include earlier ones)
//   type    -> which group inside the tab (Breakfast, Complete meal, ...)
//   protein -> sub-group, complete meals only
// Older recipes only have the single `category` field. For those, labels
// are worked out on the fly by effectiveLabels() and only written back to
// the database when someone changes one. Nothing is migrated in bulk.
const PLANS = ["Everyday", "South Beach Phase 1", "South Beach Phase 2", "South Beach Phase 3"];
const PLAN_TAB_NAMES = {
  "Everyday": "Everyday",
  "South Beach Phase 1": "Phase 1",
  "South Beach Phase 2": "Phase 2",
  "South Beach Phase 3": "Phase 3"
};
const TYPES = ["Breakfast", "Complete meal", "Side", "Snack", "Dessert"];
const TYPE_HEADINGS = {
  "Breakfast": "Breakfasts",
  "Complete meal": "Complete meals",
  "Side": "Sides",
  "Snack": "Snacks",
  "Dessert": "Desserts"
};
const PROTEINS = ["Fish & seafood", "Beef & lamb", "Poultry", "Eggs", "Vegetarian"];

// The old single categories. Still written alongside the new labels so a
// device running an older copy of the app keeps showing something sensible.
const LEGACY_CATEGORIES = ["Fish", "Meat", "Poultry", "Pasta", "Salads", "Sides", "Snacks", "Drinks", "Desserts", "Other"];

// Old categories whose meaning is clear. Pasta, Salads, Drinks and Other
// are left out on purpose: those recipes get labeled by hand.
const CATEGORY_TO_LABELS = {
  "Fish": { type: "Complete meal", protein: "Fish & seafood" },
  "Meat": { type: "Complete meal", protein: "Beef & lamb" },
  "Poultry": { type: "Complete meal", protein: "Poultry" },
  "Sides": { type: "Side" },
  "Snacks": { type: "Snack" },
  "Desserts": { type: "Dessert" },
  "Breakfast": { type: "Breakfast" }
};

function planFromTitle(title) {
  const m = /\(South Beach Phase ([123])\)/i.exec(title || "");
  return m ? "South Beach Phase " + m[1] : null;
}

function effectiveLabels(r) {
  const fromCat = CATEGORY_TO_LABELS[r.category] || {};
  const plan = PLANS.includes(r.plan) ? r.plan : (planFromTitle(r.title) || "Everyday");
  const type = TYPES.includes(r.type) ? r.type : (fromCat.type || null);
  let protein = null;
  if (type === "Complete meal") {
    protein = PROTEINS.includes(r.protein) ? r.protein : (fromCat.protein || null);
  }
  return { plan, type, protein };
}

function needsLabels(r) {
  const l = effectiveLabels(r);
  return !l.type || (l.type === "Complete meal" && !l.protein);
}

function legacyCategoryFor(l) {
  if (l.type === "Complete meal") {
    return { "Fish & seafood": "Fish", "Beef & lamb": "Meat", "Poultry": "Poultry" }[l.protein] || "Other";
  }
  return { "Side": "Sides", "Snack": "Snacks", "Dessert": "Desserts" }[l.type] || "Other";
}

// Writes one changed label, plus the other two as they currently show,
// so the recipe's labels are stored explicitly from then on.
function applyLabelChange(recipe, field, value) {
  const l = effectiveLabels(recipe);
  l[field] = value || null;
  if (l.type !== "Complete meal") l.protein = null;
  recipe.plan = l.plan || "Everyday";
  if (l.type) recipe.type = l.type; else delete recipe.type;
  if (l.protein) recipe.protein = l.protein; else delete recipe.protein;
  if (l.type) recipe.category = legacyCategoryFor(l);
}

// Recipes shown in a tab: only those whose plan is that tab. Each phase
// is kept separate (earlier phases' recipes are still allowed later on,
// but they stay in their own tab).
function recipesForTab(tab) {
  return recipes.filter((r) => effectiveLabels(r).plan === tab);
}

const ACTIVE_TAB_KEY = "cookbook_active_tab";
let activeTab = (() => {
  try {
    const saved = localStorage.getItem(ACTIVE_TAB_KEY);
    return PLANS.includes(saved) ? saved : "Everyday";
  } catch (e) {
    return "Everyday";
  }
})();

function setActiveTab(tab) {
  activeTab = tab;
  try { localStorage.setItem(ACTIVE_TAB_KEY, tab); } catch (e) {}
}

// Collapsible headings: which groups are open, remembered on this device.
// Everything starts folded; tapping a heading opens or folds it.
const OPEN_KEY = "cookbook_open_groups";
let openGroups = (() => {
  try { return JSON.parse(localStorage.getItem(OPEN_KEY)) || {}; } catch (e) { return {}; }
})();
function toggleGroup(key) {
  if (openGroups[key]) delete openGroups[key]; else openGroups[key] = true;
  try { localStorage.setItem(OPEN_KEY, JSON.stringify(openGroups)); } catch (e) {}
}
function groupHeadingHtml(cls, key, label, count) {
  const closed = !openGroups[key];
  return `<div class="${cls} collapsible-heading" data-group="${escapeHtml(key)}" role="button" tabindex="0" style="cursor:pointer;user-select:none;display:flex;align-items:center;gap:8px;">` +
    `<span style="display:inline-block;width:1em;">${closed ? "\u25B8" : "\u25BE"}</span>` +
    `<span>${escapeHtml(label)}</span>` +
    `<span style="opacity:0.55;font-weight:normal;">(${count})</span></div>`;
}

// One <select> for a label. A placeholder adds a "Choose…" first option.
function labelSelectHtml(options, selectedValue, idAttr, placeholder) {
  return `
    <select id="${idAttr}">
      ${placeholder ? `<option value="" ${!selectedValue ? "selected" : ""} disabled>${escapeHtml(placeholder)}</option>` : ""}
      ${options.map((o) => `<option value="${escapeHtml(o)}" ${selectedValue === o ? "selected" : ""}>${escapeHtml(o)}</option>`).join("")}
    </select>
  `;
}

// Turns any sync code into a short, consistent, Firestore-safe document ID.
// Not cryptographic security -- just a stable, collision-resistant mapping
// so "BethKitchen" always points at the same document. Codes are
// case/whitespace-normalized so "BethKitchen" and "bethkitchen " match.
//
// Also normalizes "smart" typographic punctuation to plain ASCII. iOS
// auto-converts a typed straight apostrophe (') into a curly one (’) as
// you type; desktop browsers often don't apply the same autocorrect. Two
// people (or two devices) typing what looks like the identical code can
// end up with different underlying characters and silently land on two
// different documents. This makes both forms hash the same way.
function normalizeSmartPunctuation(str) {
  return str
    .replace(/[\u2018\u2019\u02BC\u02BB]/g, "'")   // curly single quotes/apostrophes -> '
    .replace(/[\u201C\u201D]/g, '"')                  // curly double quotes -> "
    .replace(/[\u2013\u2014]/g, "-");                 // en/em dash -> hyphen
}

async function hashSyncCode(code) {
  const normalized = normalizeSmartPunctuation(code.trim().toLowerCase());
  const encoder = new TextEncoder();
  const data = encoder.encode(normalized);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

function getSavedSyncCode() {
  try {
    return localStorage.getItem(SYNC_CODE_KEY);
  } catch (e) {
    return null;
  }
}

function saveSyncCodeLocally(code) {
  try {
    localStorage.setItem(SYNC_CODE_KEY, code);
  } catch (e) {
    console.error("Couldn't remember sync code on this device", e);
  }
}

// Writes a throwaway value and immediately reads it back. In normal
// browsing this always matches. In some private/incognito modes,
// storage APIs accept writes without error but don't actually persist
// them (or get wiped faster than expected) -- this catches that
// silently-broken case instead of letting the symptom (recipes seem
// to "vanish") show up later with no explanation.
function storageIsReliable() {
  try {
    const testKey = "__cookbook_storage_test__";
    const testVal = String(Date.now());
    localStorage.setItem(testKey, testVal);
    const readBack = localStorage.getItem(testKey);
    localStorage.removeItem(testKey);
    return readBack === testVal;
  } catch (e) {
    return false;
  }
}

// ---------- Auth + Firestore wiring ----------
function startFirebase() {
  if (!auth) {
    syncState = "error";
    loadLocalFallback();
    return;
  }
  const saved = getSavedSyncCode();
  if (saved) {
    syncCode = saved;
    signInAndAttach();
  } else {
    syncState = "needs-code";
    loaded = true;
    render();
  }
}

function signInAndAttach() {
  onAuthStateChanged(auth, (user) => {
    if (user) {
      userId = user.uid;
      attachSnapshotListener();
    } else {
      signInAnonymously(auth).catch((e) => {
        console.error("Anonymous sign-in failed", e);
        syncState = "error";
        loadLocalFallback();
      });
    }
  });
  signInAnonymously(auth).catch((e) => {
    console.error("Anonymous sign-in failed", e);
    syncState = "error";
    loadLocalFallback();
  });
}

// Called when the person submits a sync code on the setup screen.
async function connectWithSyncCode(code) {
  if (!code || !code.trim()) return;
  syncCode = code.trim();
  saveSyncCodeLocally(syncCode);
  syncState = "connecting";
  loaded = false;
  render();
  signInAndAttach();
}

async function cookbookDocRef() {
  const docId = await hashSyncCode(syncCode);
  return doc(db, "cookbooks", docId);
}

async function attachSnapshotListener() {
  if (unsubscribeSnapshot) unsubscribeSnapshot();
  const ref = await cookbookDocRef();

  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      // Brand new sync code nobody has used before -- seed with starters.
      await setDoc(ref, { recipes: STARTER_RECIPES });
    }
  } catch (e) {
    console.error("Initial fetch failed", e);
  }

  unsubscribeSnapshot = onSnapshot(
    ref,
    (snap) => {
      if (snap.exists()) {
        recipes = snap.data().recipes || [];
      } else {
        recipes = [];
      }
      loaded = true;
      syncState = "synced";
      render();
    },
    (err) => {
      console.error("Snapshot error", err);
      syncState = "error";
      render();
    }
  );
}

async function persistRecipes() {
  if (!db || !syncCode) {
    saveLocalFallback();
    render();
    return;
  }
  try {
    const ref = await cookbookDocRef();
    await setDoc(ref, { recipes });
    syncState = "synced";
  } catch (e) {
    console.error("Save failed", e);
    syncState = "offline";
    saveLocalFallback();
  }
  render();
}

// ---------- Local fallback (only used if Firebase isn't configured yet) ----------
const LOCAL_KEY = "cookbook_recipes_fallback";
function loadLocalFallback() {
  try {
    const raw = localStorage.getItem(LOCAL_KEY);
    recipes = raw ? JSON.parse(raw) : STARTER_RECIPES;
  } catch (e) {
    recipes = STARTER_RECIPES;
  }
  loaded = true;
  render();
}
function saveLocalFallback() {
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(recipes));
  } catch (e) {
    console.error("Local fallback save failed", e);
  }
}

// ---------- Helpers ----------
function fmtAmount(n) {
  if (n === null || n === undefined || n === "") return "";
  const num = parseFloat(n);
  if (isNaN(num)) return n;
  if (Number.isInteger(num)) return num.toString();
  const fracs = { 0.25: "¼", 0.5: "½", 0.75: "¾", 0.33: "⅓", 0.67: "⅔", 0.125: "⅛" };
  const whole = Math.floor(num);
  const rem = +(num - whole).toFixed(2);
  if (fracs[rem]) return (whole > 0 ? whole + " " : "") + fracs[rem];
  return (Math.round(num * 100) / 100).toString();
}

function scaledAmount(amount, baseServings, currentServings) {
  if (amount === "" || amount === null || amount === undefined) return "";
  const num = parseFloat(amount);
  if (isNaN(num)) return amount;
  return num * (currentServings / baseServings);
}

function fmtTime(sec) {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m + ":" + s.toString().padStart(2, "0");
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str || "";
  return div.innerHTML;
}

function syncPillHtml() {
  const labels = {
    connecting: "Connecting…",
    synced: "Synced",
    offline: "Saved on device",
    error: "Setup needed"
  };
  const dotClass = syncState === "synced" ? "" : syncState === "connecting" ? "offline" : syncState === "offline" ? "offline" : "error";
  return `
    <button class="sync-pill" id="syncPill">
      <span class="sync-dot ${dotClass}"></span>${labels[syncState] || ""}
    </button>
  `;
}

// ---------- Render dispatcher ----------
function render() {
  const app = document.getElementById("app");

  if (syncState === "needs-code") {
    renderSyncCodeSetup(app);
    return;
  }

  if (!loaded) {
    app.innerHTML = '<div class="loading">Loading your cookbook…</div>';
    return;
  }
  if (currentView.name === "list") renderList(app);
  else if (currentView.name === "detail") renderDetail(app);
  else if (currentView.name === "cook") renderCook(app);
  else if (currentView.name === "add") renderAddForm(app);
  else if (currentView.name === "assign-labels") renderAssignLabels(app);

  // Always clear any existing modal nodes before deciding whether to draw
  // one fresh. This guarantees DOM state can never drift from app state,
  // even if render() is called multiple times in a row (e.g. once from
  // a sync callback, once from a user action) before a flag is flipped.
  document.querySelectorAll("#importOverlay, #settingsOverlay").forEach((el) => el.remove());
  if (showImportModal) renderImportModal();
  if (showSettingsModal) renderSettingsModal();
}

// ---------- Sync Code Setup Screen ----------
function renderSyncCodeSetup(appEl) {
  const reliable = storageIsReliable();
  appEl.innerHTML = `
    <div class="content" style="padding-top:60px;">
      <div class="hero-block" style="border-bottom:none;">
        <div class="title display" style="font-size:1.7rem;">Connect your cookbook</div>
        <p class="desc">Enter your sync code to load your recipes on this device. If you've never set one up, choose a memorable word or phrase now — anyone who enters the same code (like a family member) will share this exact cookbook.</p>
      </div>
      ${!reliable ? `
        <div class="modal-error" style="margin-bottom:18px;">
          This browser tab doesn't seem to allow saved data — this usually means you're in Private/Incognito Browsing. The sync code won't be remembered, and recipes may appear to be missing even though they're safe on your account. Switch to a regular (non-private) tab or your Home Screen icon for this to work reliably.
        </div>
      ` : ""}
      <div class="form-group">
        <label>Sync code</label>
        <input type="text" id="syncCodeInput" placeholder="e.g. BethKitchen" autocapitalize="none" autocorrect="off">
      </div>
      <button class="save-btn" id="syncCodeSubmit">Connect</button>
      <p class="hint" id="syncCodeError" style="color: var(--tomato-deep);"></p>
    </div>
  `;
  document.getElementById("syncCodeSubmit").addEventListener("click", () => {
    const val = document.getElementById("syncCodeInput").value;
    if (!val.trim()) {
      document.getElementById("syncCodeError").textContent = "Please enter a sync code.";
      return;
    }
    connectWithSyncCode(val);
  });
  document.getElementById("syncCodeInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") document.getElementById("syncCodeSubmit").click();
  });
}

// ---------- List View ----------
function titleRowHtml(r) {
  return `
    <button class="title-row" data-id="${r.id}">
      <span class="title-row-text">${escapeHtml(r.title)}</span>
      <span class="title-row-chev">›</span>
    </button>
  `;
}

function sortedByTitle(list) {
  return list.slice().sort((a, b) => a.title.localeCompare(b.title));
}

function renderList(appEl) {
  let html = `
    <div class="topbar">
      <div class="brand"><span class="accent">My</span> Cookbook</div>
      <div class="topbar-right">
        ${syncPillHtml()}
        <button class="icon-btn" id="settingsBtn" style="font-size:1.1rem;">⚙</button>
      </div>
    </div>
  `;

  if (!PLANS.includes(activeTab)) setActiveTab("Everyday");

  html += `
    <div class="tab-bar">
      ${PLANS.map((plan) => `
        <button class="tab-btn ${plan === activeTab ? "active" : ""}" data-tab="${escapeHtml(plan)}">
          ${escapeHtml(PLAN_TAB_NAMES[plan])}
        </button>
      `).join("")}
    </div>
    <div class="content">
  `;

  const inTab = recipesForTab(activeTab);
  const unlabeled = inTab.filter(needsLabels);
  const labeled = inTab.filter((r) => !needsLabels(r));

  if (inTab.length === 0) {
    html += `
      <div class="empty-state">
        <div class="display">No recipes here yet</div>
        <div>Tap + to add one, or import one Claude gave you.</div>
      </div>
    `;
  }

  if (unlabeled.length > 0) {
    html += `
      <div class="uncategorized-banner">
        <span><strong>${unlabeled.length} recipe${unlabeled.length !== 1 ? "s" : ""}</strong> here need${unlabeled.length === 1 ? "s" : ""} labels.</span>
        <button class="small-btn" id="assignLabelsBtn">Assign now</button>
      </div>
      <div class="group-heading">Needs labels</div>
      ${sortedByTitle(unlabeled).map(titleRowHtml).join("")}
    `;
  }

  TYPES.forEach((type) => {
    const ofType = labeled.filter((r) => effectiveLabels(r).type === type);
    if (ofType.length === 0) return;
    const typeKey = activeTab + "|" + type;
    html += groupHeadingHtml("group-heading", typeKey, TYPE_HEADINGS[type], ofType.length);
    if (!openGroups[typeKey]) return;
    if (type === "Complete meal") {
      PROTEINS.forEach((protein) => {
        const ofProtein = ofType.filter((r) => effectiveLabels(r).protein === protein);
        if (ofProtein.length === 0) return;
        const protKey = typeKey + "|" + protein;
        html += groupHeadingHtml("subgroup-heading", protKey, protein, ofProtein.length);
        if (!openGroups[protKey]) return;
        html += sortedByTitle(ofProtein).map(titleRowHtml).join("");
      });
    } else {
      html += sortedByTitle(ofType).map(titleRowHtml).join("");
    }
  });

  html += `</div><button class="fab" id="fabAdd">+</button>`;
  appEl.innerHTML = html;

  appEl.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      setActiveTab(btn.dataset.tab);
      render();
    });
  });
  appEl.querySelectorAll(".title-row").forEach((row) => {
    row.addEventListener("click", () => openDetail(row.dataset.id));
  });
  appEl.querySelectorAll(".collapsible-heading").forEach((h) => {
    const flip = () => {
      const y = window.scrollY;
      toggleGroup(h.dataset.group);
      render();
      window.scrollTo(0, y);
    };
    h.addEventListener("click", flip);
    h.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); flip(); } });
  });
  const assignBtn = document.getElementById("assignLabelsBtn");
  if (assignBtn) {
    assignBtn.addEventListener("click", () => {
      currentView = { name: "assign-labels" };
      render();
    });
  }
  document.getElementById("fabAdd").addEventListener("click", openAddMenu);
  document.getElementById("settingsBtn").addEventListener("click", () => {
    showSettingsModal = true;
    render();
  });
  const pill = document.getElementById("syncPill");
  if (pill) pill.addEventListener("click", () => { showSettingsModal = true; render(); });
}

// Single Add button -> small popup choosing manual entry vs. import,
// replacing what used to be two separate FAB buttons.
function openAddMenu() {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "addMenuOverlay";
  overlay.innerHTML = `
    <div class="modal-sheet add-menu-sheet">
      <h2 class="display" style="margin-bottom:18px;">Add a recipe</h2>
      <button class="add-menu-option" id="addMenuManual">
        <span class="add-menu-icon">✎</span>
        <span>
          <span class="add-menu-title">Enter it myself</span>
          <span class="add-menu-sub">Type in ingredients and steps by hand</span>
        </span>
      </button>
      <button class="add-menu-option" id="addMenuImport">
        <span class="add-menu-icon">⬇</span>
        <span>
          <span class="add-menu-title">Import from Claude</span>
          <span class="add-menu-sub">Paste JSON Claude gave you in chat</span>
        </span>
      </button>
      <button class="modal-cancel" id="addMenuCancel" style="margin-top:8px; width:100%;">Cancel</button>
    </div>
  `;
  document.body.appendChild(overlay);
  document.getElementById("addMenuManual").addEventListener("click", () => {
    overlay.remove();
    currentView = { name: "add" };
    render();
  });
  document.getElementById("addMenuImport").addEventListener("click", () => {
    overlay.remove();
    showImportModal = true;
    render();
  });
  document.getElementById("addMenuCancel").addEventListener("click", () => overlay.remove());
}

function openDetail(id) {
  currentView = { name: "detail", id, servings: recipes.find((r) => r.id === id).baseServings, checked: {} };
  render();
}

// ---------- Labels editor (shared by the assign screen and the detail view) ----------
// Plan and type selects, plus protein when the type is "Complete meal".
// `prefix` keeps element IDs unique when several editors are on one screen.
function labelEditorHtml(r, prefix) {
  const l = effectiveLabels(r);
  return `
    <div class="label-editor">
      <div class="form-group">
        <label>Plan</label>
        ${labelSelectHtml(PLANS, l.plan, prefix + "-plan")}
      </div>
      <div class="form-group">
        <label>Type</label>
        ${labelSelectHtml(TYPES, l.type, prefix + "-type", "Choose a type…")}
      </div>
      ${l.type === "Complete meal" ? `
        <div class="form-group">
          <label>Protein</label>
          ${labelSelectHtml(PROTEINS, l.protein, prefix + "-protein", "Choose a protein…")}
        </div>
      ` : ""}
    </div>
  `;
}

function wireLabelEditor(r, prefix) {
  ["plan", "type", "protein"].forEach((field) => {
    const sel = document.getElementById(prefix + "-" + field);
    if (!sel) return;
    sel.addEventListener("change", async (e) => {
      const recipe = recipes.find((rec) => rec.id === r.id);
      if (!recipe) return;
      applyLabelChange(recipe, field, e.target.value);
      await persistRecipes();
    });
  });
}

// ---------- Assign Labels (for recipes whose labels aren't clear) ----------
function renderAssignLabels(appEl) {
  const unlabeled = sortedByTitle(recipes.filter(needsLabels));
  appEl.innerHTML = `
    <div class="topbar">
      <button class="back-btn" id="backFromAssign">‹ Cookbook</button>
    </div>
    <div class="content">
      <h2 class="display" style="margin-top:4px;">Assign labels</h2>
      <p class="hint" style="margin-bottom:20px;">Choose the labels for each recipe below. Changes save as you go. A recipe leaves this list once its labels are complete.</p>
      ${unlabeled.length === 0 ? `<p class="hint">All recipes have labels.</p>` : ""}
      ${unlabeled.map((r) => `
        <div class="assign-card">
          <div class="assign-title">${escapeHtml(r.title)}</div>
          ${labelEditorHtml(r, "assign-" + r.id)}
        </div>
      `).join("")}
    </div>
  `;
  document.getElementById("backFromAssign").addEventListener("click", () => {
    currentView = { name: "list" };
    render();
  });
  unlabeled.forEach((r) => wireLabelEditor(r, "assign-" + r.id));
}

// ---------- Detail View ----------
function renderDetail(appEl) {
  const recipe = recipes.find((r) => r.id === currentView.id);
  if (!recipe) { currentView = { name: "list" }; return render(); }
  const servings = currentView.servings;

  let html = `
    <div class="topbar">
      <button class="back-btn" id="backBtn">‹ Cookbook</button>
    </div>
    <div class="content">
      <div class="hero-block">
        <div class="title display">${escapeHtml(recipe.title)}</div>
        <p class="desc">${escapeHtml(recipe.description || "")}</p>
      </div>

      <div class="servings-row">
        <span class="label">Servings</span>
        <div class="stepper">
          <button id="servDown">−</button>
          <span class="count">${servings}</span>
          <button id="servUp">+</button>
        </div>
      </div>

      <div class="section-label">Ingredients</div>
  `;

  recipe.ingredients.forEach((ing) => {
    const amt = scaledAmount(ing.amount, recipe.baseServings, servings);
    const amtStr = amt === "" ? "" : fmtAmount(amt) + (ing.unit ? " " + ing.unit : "");
    const isChecked = !!currentView.checked[ing.id];
    html += `
      <div class="ingredient-row ${isChecked ? "checked" : ""}" data-ing="${ing.id}">
        <div class="checkbox ${isChecked ? "checked" : ""}">
          <svg viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="3"><path d="M4 12l5 5L20 7"/></svg>
        </div>
        <div class="ingredient-text">
          ${amtStr ? `<span class="ingredient-amt">${escapeHtml(amtStr)}</span> ` : ""}${escapeHtml(ing.name)}
        </div>
      </div>
    `;
  });

  html += `<div class="section-label">Steps</div>`;
  recipe.steps.forEach((step, i) => {
    html += `
      <div class="step-preview">
        <div class="step-num">${i + 1}</div>
        <div>
          <p class="step-title">${escapeHtml(step.title)}</p>
          <p class="step-content">${stepTextWithIngredients(recipe, step, servings)}</p>
          ${step.timerSeconds ? `<span class="step-timer-tag">⏱ ${fmtTime(step.timerSeconds)}</span>` : ""}
        </div>
      </div>
    `;
  });

  if (recipe.notes) {
    html += `<div class="notes-block"><div class="section-label">Notes</div>${escapeHtml(recipe.notes)}</div>`;
  }

  html += `
    <div class="section-label">Labels</div>
    ${labelEditorHtml(recipe, "detail")}
    <button class="delete-recipe-btn" id="deleteRecipeBtn">Delete this recipe</button>
  `;

  html += `<button class="start-cooking-btn" id="startCookBtn">Start Cooking Mode →</button></div>`;
  appEl.innerHTML = html;

  wireLabelEditor(recipe, "detail");
  document.getElementById("deleteRecipeBtn").addEventListener("click", () => {
    if (!confirm("Delete this recipe?")) return;
    recipes = recipes.filter((r) => r.id !== recipe.id);
    currentView = { name: "list" };
    persistRecipes();
  });
  document.getElementById("backBtn").addEventListener("click", () => { currentView = { name: "list" }; render(); });
  document.getElementById("servUp").addEventListener("click", () => { currentView.servings = Math.min(99, currentView.servings + 1); render(); });
  document.getElementById("servDown").addEventListener("click", () => { currentView.servings = Math.max(1, currentView.servings - 1); render(); });
  appEl.querySelectorAll(".ingredient-row").forEach((row) => {
    row.addEventListener("click", () => {
      currentView.checked[row.dataset.ing] = !currentView.checked[row.dataset.ing];
      render();
    });
  });
  document.getElementById("startCookBtn").addEventListener("click", () => {
    currentView = {
      name: "cook", id: recipe.id, servings: currentView.servings, stepIndex: 0,
      timerRemaining: recipe.steps[0].timerSeconds || 0, timerRunning: false
    };
    render();
  });
}

// ---------- Cook Mode ----------
let activeInterval = null;
function clearActiveInterval() {
  if (activeInterval) { clearInterval(activeInterval); activeInterval = null; }
}

// ---------- Voice: read-aloud (Text-to-Speech) ----------
// Works in Safari and Chrome on iOS/Android -- no special permissions needed.
let speaking = false;

function speak(text, onDone) {
  if (!("speechSynthesis" in window)) return;
  window.speechSynthesis.cancel(); // stop anything currently being read
  const utter = new SpeechSynthesisUtterance(text);
  utter.rate = 0.95;
  utter.pitch = 1.0;
  speaking = true;
  utter.onend = () => { speaking = false; if (onDone) onDone(); };
  utter.onerror = () => { speaking = false; };
  window.speechSynthesis.speak(utter);

  // iOS Safari sometimes drops speak() silently if it isn't satisfied the
  // call originated from a direct user gesture (this is more likely for
  // voice-triggered speech than for the tap-the-speaker-icon path). If
  // nothing is actually speaking shortly after we asked it to, surface
  // that instead of leaving the person wondering why it's silent.
  setTimeout(() => {
    if (speaking && !window.speechSynthesis.speaking) {
      speaking = false;
      const transcriptEl = document.getElementById("voiceTranscript");
      if (transcriptEl) {
        transcriptEl.textContent = "Voice reply didn't play — tap 🔊 above to hear this step instead.";
      }
    }
  }, 150);
}

function stopSpeaking() {
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  speaking = false;
}

// Strip {0001}-style ingredient tokens down to their plain-language label
// for speech, the same way the visual highlight does for display.
function spokenStepText(recipe, step) {
  let text = step.content;
  recipe.ingredients.forEach((ing) => {
    const token = "{" + ing.id + "}";
    if (text.includes(token)) {
      const amt = scaledAmount(ing.amount, recipe.baseServings, currentView.servings);
      const amtStr = amt === "" ? "" : fmtAmount(amt) + (ing.unit ? " " + ing.unit : "");
      const label = (amtStr ? amtStr + " " : "") + ing.name;
      text = text.split(token).join(label);
    }
  });
  return `${step.title}. ${text}`;
}

function spokenIngredientsText(recipe) {
  const lines = recipe.ingredients.map((ing) => {
    const amt = scaledAmount(ing.amount, recipe.baseServings, currentView.servings);
    const amtStr = amt === "" ? "" : fmtAmount(amt) + (ing.unit ? " " + ing.unit : "");
    return `${amtStr ? amtStr + " " : ""}${ing.name}`;
  });
  return "Here's what you need: " + lines.join(". ");
}

// ---------- Voice: tap-to-talk (Speech Recognition) ----------
// iOS Safari only supports short, tap-triggered listening sessions --
// not continuous background listening like a smart speaker. This sets
// up one listening session per tap, which is the realistic ceiling
// for this browser.
let recognizer = null;
let listening = false;

function getRecognizer() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) return null;
  if (!recognizer) {
    recognizer = new SpeechRecognition();
    recognizer.continuous = false;
    recognizer.interimResults = false;
    recognizer.maxAlternatives = 1;
    recognizer.lang = "en-US";
  }
  return recognizer;
}

function voiceCommandSupported() {
  return !!(window.SpeechRecognition || window.webkitSpeechRecognition);
}

// Maps a heard phrase to one of a fixed set of intents. Kept deliberately
// simple and forgiving (substring match) since voice transcripts are noisy.
function parseVoiceCommand(transcript) {
  const t = transcript.toLowerCase();
  if (t.includes("repeat") || t.includes("again") || t.includes("say that")) return "repeat";
  if (t.includes("ingredient")) return "ingredients";
  if (t.includes("previous") || t.includes("back") || t.includes("go back")) return "previous";
  if (t.includes("next") || t.includes("continue") || t.includes("forward")) return "next";
  if (t.includes("stop") || t.includes("quiet") || t.includes("cancel")) return "stop";
  return null;
}

// Show a step's text with ingredient names and amounts in place of {0001} tokens.
function stepTextWithIngredients(recipe, step, servings) {
  let html = escapeHtml(step.content || "");
  (recipe.ingredients || []).forEach((ing) => {
    const token = "{" + ing.id + "}";
    if ((step.content || "").includes(token)) {
      const amt = scaledAmount(ing.amount, recipe.baseServings, servings);
      const amtStr = amt === "" ? "" : fmtAmount(amt) + (ing.unit ? " " + ing.unit : "");
      const label = (amtStr ? amtStr + " " : "") + ing.name;
      html = html.split(escapeHtml(token)).join(`<strong>${escapeHtml(label)}</strong>`);
    }
  });
  return html;
}

function renderCook(appEl) {
  const recipe = recipes.find((r) => r.id === currentView.id);
  if (!recipe) { currentView = { name: "list" }; return render(); }
  const idx = currentView.stepIndex;
  const step = recipe.steps[idx];
  const total = recipe.steps.length;
  const pct = ((idx + 1) / total) * 100;

  let contentHtml = escapeHtml(step.content);
  recipe.ingredients.forEach((ing) => {
    const token = "{" + ing.id + "}";
    if (step.content.includes(token)) {
      const amt = scaledAmount(ing.amount, recipe.baseServings, currentView.servings);
      const amtStr = amt === "" ? "" : fmtAmount(amt) + (ing.unit ? " " + ing.unit : "");
      const label = (amtStr ? amtStr + " " : "") + ing.name;
      contentHtml = contentHtml.split(escapeHtml(token)).join(`<span class="ing-highlight">${escapeHtml(label)}</span>`);
    }
  });

  const timeDone = currentView.timerRemaining <= 0 && step.timerSeconds;
  const voiceSupported = voiceCommandSupported();
  // iOS exposes navigator.standalone === true only when launched from a
  // Home Screen icon. Voice recognition is documented to be unreliable
  // specifically in that mode, even though it works fine in a normal tab.
  const isStandalonePWA = window.navigator.standalone === true;

  appEl.innerHTML = `
    <div class="cook-mode">
      <div class="cook-top">
        <button class="close-btn" id="closeCook">✕</button>
        <div class="cook-progress">Step ${idx + 1} of ${total}</div>
        <button class="close-btn" id="speakStepBtn" title="Read this step aloud">${speaking ? "⏸" : "🔊"}</button>
      </div>
      <div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>
      <div class="cook-body">
        <div class="cook-step-title display">${escapeHtml(step.title)}</div>
        <p class="cook-step-content">${contentHtml}</p>
        ${step.timerSeconds ? `
          <div class="timer-block">
            <div class="timer-display ${timeDone ? "done" : ""}">${timeDone ? "Time's up!" : fmtTime(currentView.timerRemaining)}</div>
            <div class="timer-controls">
              <button class="start-pause" id="timerToggle">${currentView.timerRunning ? "Pause" : (currentView.timerRemaining === step.timerSeconds ? "Start Timer" : "Resume")}</button>
              <button class="reset" id="timerReset">Reset</button>
            </div>
          </div>` : ""}
        ${voiceSupported ? `
          <div class="voice-block">
            ${isStandalonePWA ? `
              <button class="voice-safari-btn" id="openInSafariBtn">↗ Open in Safari for voice commands</button>
              <p class="voice-hint" style="margin-top:8px;">Voice commands are unreliable from the Home Screen icon on iPhone. Tap above to continue in a regular Safari tab — read-aloud (🔊) works fine right here either way.</p>
            ` : `
              <button class="voice-mic-btn ${listening ? "listening" : ""}" id="voiceMicBtn">
                ${listening ? "🎙 Listening…" : "🎤 Tap & say a command"}
              </button>
              <p class="voice-hint">Try: "next step", "repeat", "ingredients", "go back"</p>
              <p class="voice-transcript" id="voiceTranscript"></p>
            `}
          </div>
        ` : `
          <p class="voice-hint" style="margin-top:20px;">Voice commands aren't supported in this browser — read-aloud (🔊 above) still works.</p>
        `}
      </div>
      <div class="cook-nav">
        <button class="nav-prev" id="prevStep" ${idx === 0 ? "disabled" : ""}>← Back</button>
        <button class="nav-next" id="nextStep">${idx === total - 1 ? "Finish 🎉" : "Next Step →"}</button>
      </div>
    </div>
  `;

  function goToStep(newIdx) {
    clearActiveInterval();
    stopSpeaking();
    const newStep = recipe.steps[newIdx];
    currentView.stepIndex = newIdx;
    currentView.timerRemaining = newStep.timerSeconds || 0;
    currentView.timerRunning = false;
    render();
  }

  // Same as goToStep but used after a voice command that has already
  // queued speech for the destination step -- must NOT cancel that speech.
  function goToStepKeepingSpeech(newIdx) {
    clearActiveInterval();
    const newStep = recipe.steps[newIdx];
    currentView.stepIndex = newIdx;
    currentView.timerRemaining = newStep.timerSeconds || 0;
    currentView.timerRunning = false;
    render();
  }

  document.getElementById("closeCook").addEventListener("click", () => {
    clearActiveInterval();
    stopSpeaking();
    currentView = { name: "detail", id: recipe.id, servings: currentView.servings, checked: {} };
    render();
  });
  document.getElementById("prevStep").addEventListener("click", () => {
    if (idx > 0) goToStep(idx - 1);
  });
  document.getElementById("nextStep").addEventListener("click", () => {
    if (idx === total - 1) {
      clearActiveInterval();
      stopSpeaking();
      currentView = { name: "detail", id: recipe.id, servings: currentView.servings, checked: {} };
      render();
      return;
    }
    goToStep(idx + 1);
  });

  document.getElementById("speakStepBtn").addEventListener("click", () => {
    if (speaking) {
      stopSpeaking();
      render();
    } else {
      speak(spokenStepText(recipe, step), () => render());
      render();
    }
  });

  if (step.timerSeconds) {
    document.getElementById("timerToggle").addEventListener("click", () => {
      if (currentView.timerRunning) {
        clearActiveInterval();
        currentView.timerRunning = false;
        render();
      } else {
        currentView.timerRunning = true;
        render();
        activeInterval = setInterval(() => {
          if (currentView.timerRemaining > 0) {
            currentView.timerRemaining -= 1;
            const disp = document.querySelector(".timer-display");
            if (disp) {
              if (currentView.timerRemaining <= 0) {
                disp.textContent = "Time's up!";
                disp.classList.add("done");
                clearActiveInterval();
                currentView.timerRunning = false;
                const tb = document.getElementById("timerToggle");
                if (tb) tb.textContent = "Resume";
                speak("Time's up!");
              } else {
                disp.textContent = fmtTime(currentView.timerRemaining);
              }
            }
          }
        }, 1000);
      }
    });
    document.getElementById("timerReset").addEventListener("click", () => {
      clearActiveInterval();
      currentView.timerRemaining = step.timerSeconds;
      currentView.timerRunning = false;
      render();
    });
  }

  if (isStandalonePWA && voiceSupported) {
    document.getElementById("openInSafariBtn").addEventListener("click", () => {
      // Opening the current URL as a normal link (rather than via the
      // standalone PWA shell) routes it into an actual Safari tab on iOS,
      // where speech recognition is reliable.
      window.open(window.location.href, "_blank");
    });
  } else if (voiceSupported) {
    document.getElementById("voiceMicBtn").addEventListener("click", () => {
      if (listening) return; // ignore taps while already listening
      const rec = getRecognizer();
      if (!rec) return;
      stopSpeaking();
      listening = true;
      render();

      const transcriptEl = () => document.getElementById("voiceTranscript");

      rec.onresult = (event) => {
        const transcript = event.results[0][0].transcript;
        if (transcriptEl()) transcriptEl().textContent = `Heard: "${transcript}"`;
        const intent = parseVoiceCommand(transcript);
        handleVoiceIntent(intent, recipe, idx, total, step, goToStepKeepingSpeech);
      };
      rec.onerror = () => {
        listening = false;
        render();
      };
      rec.onend = () => {
        listening = false;
        // Don't re-render here if onresult already triggered a navigation
        // re-render -- only clean up the mic button if nothing else did.
        const micBtn = document.getElementById("voiceMicBtn");
        if (micBtn) render();
      };

      try {
        rec.start();
      } catch (e) {
        listening = false;
        render();
      }
    });
  }
}

function handleVoiceIntent(intent, recipe, idx, total, step, goToStep) {
  switch (intent) {
    case "next":
      if (idx === total - 1) {
        speak("That was the last step. Nice work!");
      } else {
        const newStep = recipe.steps[idx + 1];
        speak(spokenStepText(recipe, newStep));
        goToStep(idx + 1);
      }
      break;
    case "previous":
      if (idx === 0) {
        speak("You're already on the first step.");
      } else {
        const newStep = recipe.steps[idx - 1];
        speak(spokenStepText(recipe, newStep));
        goToStep(idx - 1);
      }
      break;
    case "repeat":
      speak(spokenStepText(recipe, step));
      break;
    case "ingredients":
      speak(spokenIngredientsText(recipe));
      break;
    case "stop":
      stopSpeaking();
      break;
    default:
      speak("Sorry, I didn't catch that. You can say next step, repeat, ingredients, or go back.");
  }
}

// ---------- Add Recipe Form ----------
let draft = null;
function freshDraft() {
  return {
    title: "", description: "", baseServings: 4, notes: "",
    plan: activeTab, type: "", protein: "",
    ingredients: [{ localId: uid(), amount: "", unit: "", name: "" }],
    steps: [{ localId: uid(), title: "", content: "", hasTimer: false, timerMinutes: "" }]
  };
}

function renderAddForm(appEl) {
  if (!draft) draft = freshDraft();

  appEl.innerHTML = `
    <div class="topbar">
      <button class="back-btn" id="cancelAdd">‹ Cancel</button>
    </div>
    <div class="content">
      <h2 class="display" style="margin-top:4px;">New Recipe</h2>
      <p class="hint" style="margin-bottom:18px;">Building one by hand? Use this form. Got a recipe from Claude? Use the Import button below instead — it's faster.</p>

      <div class="form-group">
        <label>Title</label>
        <input type="text" id="f-title" placeholder="e.g. Lime Turkey Meatballs" value="${escapeHtml(draft.title)}">
      </div>
      <div class="form-group">
        <label>Description</label>
        <textarea id="f-desc" placeholder="A short one-liner about the dish">${escapeHtml(draft.description)}</textarea>
      </div>
      <div class="form-group">
        <label>Plan</label>
        ${labelSelectHtml(PLANS, draft.plan, "f-plan")}
      </div>
      <div class="form-group">
        <label>Type</label>
        ${labelSelectHtml(TYPES, draft.type, "f-type", "Choose a type…")}
      </div>
      <div class="form-group" id="f-protein-group" ${draft.type === "Complete meal" ? "" : 'style="display:none;"'}>
        <label>Protein</label>
        ${labelSelectHtml(PROTEINS, draft.protein, "f-protein", "Choose a protein…")}
      </div>
      <div class="form-group">
        <label>Base servings</label>
        <input type="number" id="f-servings" min="1" value="${draft.baseServings}" style="max-width:100px;">
      </div>

      <div class="section-label">Ingredients</div>
      <div id="ingList"></div>
      <button class="add-row-btn" id="addIngBtn">+ Add ingredient</button>

      <div class="section-label">Steps</div>
      <div id="stepList"></div>
      <button class="add-row-btn" id="addStepBtn">+ Add step</button>

      <div class="form-group" style="margin-top:24px;">
        <label>Notes (optional)</label>
        <textarea id="f-notes" placeholder="Tips, substitutions, serving suggestions">${escapeHtml(draft.notes)}</textarea>
      </div>

      <button class="save-btn" id="saveBtn">Save Recipe</button>
    </div>
  `;

  renderIngredientRows();
  renderStepRows();

  document.getElementById("cancelAdd").addEventListener("click", () => {
    if (confirm("Discard this recipe?")) { draft = null; currentView = { name: "list" }; render(); }
  });
  document.getElementById("f-title").addEventListener("input", (e) => (draft.title = e.target.value));
  document.getElementById("f-desc").addEventListener("input", (e) => (draft.description = e.target.value));
  document.getElementById("f-plan").addEventListener("change", (e) => (draft.plan = e.target.value));
  document.getElementById("f-type").addEventListener("change", (e) => {
    draft.type = e.target.value;
    document.getElementById("f-protein-group").style.display = draft.type === "Complete meal" ? "" : "none";
  });
  document.getElementById("f-protein").addEventListener("change", (e) => (draft.protein = e.target.value));
  document.getElementById("f-servings").addEventListener("input", (e) => (draft.baseServings = parseInt(e.target.value) || 1));
  document.getElementById("f-notes").addEventListener("input", (e) => (draft.notes = e.target.value));
  document.getElementById("addIngBtn").addEventListener("click", () => {
    draft.ingredients.push({ localId: uid(), amount: "", unit: "", name: "" });
    renderIngredientRows();
  });
  document.getElementById("addStepBtn").addEventListener("click", () => {
    draft.steps.push({ localId: uid(), title: "", content: "", hasTimer: false, timerMinutes: "" });
    renderStepRows();
  });
  document.getElementById("saveBtn").addEventListener("click", saveDraft);
}

function renderIngredientRows() {
  const container = document.getElementById("ingList");
  if (!container) return;
  container.innerHTML = draft.ingredients.map((ing) => `
    <div class="dyn-row" data-ing-row="${ing.localId}">
      <input class="amt-input" type="text" placeholder="Amt" value="${escapeHtml(ing.amount)}" data-field="amount">
      <input class="unit-input" type="text" placeholder="Unit" value="${escapeHtml(ing.unit)}" data-field="unit">
      <input type="text" placeholder="Ingredient name" value="${escapeHtml(ing.name)}" data-field="name">
      ${draft.ingredients.length > 1 ? `<button class="remove-row-btn" data-remove-ing="${ing.localId}">✕</button>` : ""}
    </div>
  `).join("");

  container.querySelectorAll("[data-ing-row]").forEach((row) => {
    const ing = draft.ingredients.find((i) => i.localId === row.dataset.ingRow);
    row.querySelectorAll("input").forEach((input) => {
      input.addEventListener("input", (e) => { ing[e.target.dataset.field] = e.target.value; });
    });
  });
  container.querySelectorAll("[data-remove-ing]").forEach((btn) => {
    btn.addEventListener("click", () => {
      draft.ingredients = draft.ingredients.filter((i) => i.localId !== btn.dataset.removeIng);
      renderIngredientRows();
    });
  });
}

function renderStepRows() {
  const container = document.getElementById("stepList");
  if (!container) return;
  container.innerHTML = draft.steps.map((step, i) => `
    <div style="border:1px solid var(--line); border-radius:12px; padding:14px; margin-bottom:12px;" data-step-row="${step.localId}">
      <div class="dyn-row" style="margin-bottom:8px;">
        <input type="text" placeholder="Step ${i + 1} title" value="${escapeHtml(step.title)}" data-field="title">
        ${draft.steps.length > 1 ? `<button class="remove-row-btn" data-remove-step="${step.localId}">✕</button>` : ""}
      </div>
      <textarea placeholder="What to do in this step" data-field="content" style="width:100%; margin-bottom:8px;">${escapeHtml(step.content)}</textarea>
      <div class="timer-toggle-row">
        <input type="checkbox" data-field="hasTimer" ${step.hasTimer ? "checked" : ""}>
        <span style="font-size:0.88rem;">Needs a timer</span>
        ${step.hasTimer ? `<input class="mins-input" type="number" min="0" placeholder="min" value="${escapeHtml(step.timerMinutes)}" data-field="timerMinutes">` : ""}
      </div>
    </div>
  `).join("");

  container.querySelectorAll("[data-step-row]").forEach((row) => {
    const step = draft.steps.find((s) => s.localId === row.dataset.stepRow);
    row.querySelectorAll("input[type=text], textarea").forEach((input) => {
      input.addEventListener("input", (e) => { step[e.target.dataset.field] = e.target.value; });
    });
    const cb = row.querySelector("input[type=checkbox]");
    if (cb) cb.addEventListener("change", (e) => { step.hasTimer = e.target.checked; renderStepRows(); });
    const minsInput = row.querySelector(".mins-input");
    if (minsInput) minsInput.addEventListener("input", (e) => { step.timerMinutes = e.target.value; });
  });
  container.querySelectorAll("[data-remove-step]").forEach((btn) => {
    btn.addEventListener("click", () => {
      draft.steps = draft.steps.filter((s) => s.localId !== btn.dataset.removeStep);
      renderStepRows();
    });
  });
}

async function saveDraft() {
  if (!draft.title.trim()) { alert("Please give the recipe a title."); return; }
  if (!draft.type) { alert("Please choose a type."); return; }
  if (draft.type === "Complete meal" && !draft.protein) { alert("Please choose a protein."); return; }
  const validIngredients = draft.ingredients.filter((i) => i.name.trim());
  const validSteps = draft.steps.filter((s) => s.content.trim());
  if (validSteps.length === 0) { alert("Please add at least one step."); return; }

  const recipe = {
    id: uid(),
    title: draft.title.trim(),
    description: draft.description.trim(),
    plan: draft.plan || "Everyday",
    type: draft.type,
    ...(draft.type === "Complete meal" ? { protein: draft.protein } : {}),
    category: legacyCategoryFor({ type: draft.type, protein: draft.type === "Complete meal" ? draft.protein : null }),
    baseServings: draft.baseServings || 4,
    notes: draft.notes.trim(),
    ingredients: validIngredients.map((i) => ({ id: i.localId, amount: i.amount.trim(), unit: i.unit.trim(), name: i.name.trim() })),
    steps: validSteps.map((s) => ({
      title: s.title.trim() || "Step",
      content: s.content.trim(),
      timerSeconds: s.hasTimer && s.timerMinutes ? Math.round(parseFloat(s.timerMinutes) * 60) : 0
    }))
  };

  recipes.push(recipe);
  setActiveTab(recipe.plan);
  await persistRecipes();
  draft = null;
  currentView = { name: "list" };
  render();
}

// ---------- Import from Claude (JSON paste) Modal ----------

function renderImportModal() {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "importOverlay";
  overlay.innerHTML = `
    <div class="modal-sheet">
      <h2 class="display">Import a recipe</h2>
      <p class="helper">Ask Claude for a recipe and say "give me the JSON for my cookbook app." Paste what it gives you below. One recipe or a list of several both work.</p>
      <textarea class="json-input" id="importTextarea" placeholder='{"title": "...", "ingredients": [...], "steps": [...]}'>${escapeHtml(importText)}</textarea>
      <p class="helper" style="margin-top:10px;">Labels come from the recipe itself. If any are missing, the recipe shows under "Needs labels" so you can set them.</p>
      ${importError ? `<div class="modal-error">${escapeHtml(importError)}</div>` : ""}
      <div class="modal-actions">
        <button class="modal-cancel" id="importCancel">Cancel</button>
        <button class="modal-confirm" id="importConfirm">Add Recipe</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  document.getElementById("importTextarea").addEventListener("input", (e) => (importText = e.target.value));
  document.getElementById("importCancel").addEventListener("click", () => {
    showImportModal = false; importText = ""; importError = "";
    document.getElementById("importOverlay").remove();
  });
  document.getElementById("importConfirm").addEventListener("click", handleImportConfirm);
}

function normalizeImportedRecipe(obj) {
  if (!obj.title || !Array.isArray(obj.steps) || obj.steps.length === 0) {
    throw new Error("Needs at least a title and one step.");
  }
  // Labels: the recipe's own plan/type/protein win. Older JSON with only a
  // category still works, through the same mapping used for old recipes.
  const labels = effectiveLabels({
    title: obj.title, category: obj.category, plan: obj.plan, type: obj.type, protein: obj.protein
  });
  const labelFields = { plan: labels.plan };
  if (labels.type) labelFields.type = labels.type;
  if (labels.protein) labelFields.protein = labels.protein;
  const category = labels.type
    ? legacyCategoryFor(labels)
    : (LEGACY_CATEGORIES.includes(obj.category) ? obj.category : "");
  const ingredients = (obj.ingredients || []).map((ing) => ({
    id: ing.id || uid(),
    amount: ing.amount !== undefined && ing.amount !== null ? String(ing.amount) : "",
    unit: ing.unit || "",
    name: ing.name || ""
  })).filter(i => i.name);

  const steps = obj.steps.map((s) => ({
    title: s.title || "Step",
    content: s.content || "",
    timerSeconds: s.timer_seconds || s.timerSeconds || 0
  })).filter(s => s.content);

  if (steps.length === 0) throw new Error("No valid steps found.");

  return {
    id: uid(),
    title: String(obj.title),
    description: obj.description || "",
    ...labelFields,
    category,
    baseServings: obj.base_servings || obj.baseServings || 4,
    notes: obj.notes || "",
    ingredients,
    steps
  };
}

async function handleImportConfirm() {
  importError = "";
  let parsed;
  try {
    parsed = JSON.parse(importText);
  } catch (e) {
    importError = "That doesn't look like valid JSON. Make sure you copied the whole thing, including the brackets at each end.";
    render();
    return;
  }
  // A list of recipes is imported all together or not at all: if any one
  // of them can't be read, nothing is added and the error names it.
  const list = Array.isArray(parsed) ? parsed : [parsed];
  if (list.length === 0) {
    importError = "That list is empty.";
    render();
    return;
  }
  const imported = [];
  for (let i = 0; i < list.length; i++) {
    try {
      imported.push(normalizeImportedRecipe(list[i] || {}));
    } catch (e) {
      const which = list.length > 1
        ? `Recipe ${i + 1} of ${list.length}${list[i] && list[i].title ? ` ("${list[i].title}")` : ""}: `
        : "";
      importError = which + (e.message || "Couldn't read that recipe format.") + (list.length > 1 ? " Nothing was added." : "");
      render();
      return;
    }
  }
  try {
    // A recipe whose title matches one already in the cookbook replaces it
    // (same place in the list); any other recipe is added as new.
    const titleKey = (t) => String(t || "").trim().toLowerCase();
    // Any extra copies with the same title are removed, so duplicates clear up.
    for (const rec of imported) {
      const key = titleKey(rec.title);
      const at = recipes.findIndex((r) => titleKey(r.title) === key);
      if (at >= 0) {
        recipes[at] = rec;
        for (let j = recipes.length - 1; j > at; j--) {
          if (titleKey(recipes[j].title) === key) recipes.splice(j, 1);
        }
      } else {
        recipes.push(rec);
      }
    }
    setActiveTab(imported[0].plan);
    showImportModal = false;
    importText = "";
    importError = "";
    currentView = { name: "list" };
    await persistRecipes();
  } catch (e) {
    importError = e.message || "Couldn't read that recipe format.";
    render();
  }
}

// ---------- Settings Modal ----------
function renderSettingsModal() {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "settingsOverlay";
  const statusText = {
    connecting: "Connecting to your synced cookbook…",
    synced: "Your recipes are synced and backed up.",
    offline: "Saved on this device only — check your Firebase setup in firebase-config.js.",
    error: "Sync isn't set up yet. Recipes are saved on this device only until firebase-config.js is filled in."
  };
  overlay.innerHTML = `
    <div class="modal-sheet">
      <h2 class="display">Settings</h2>
      <div class="settings-row">
        <span class="label">Sync status</span>
        <span class="value">${statusText[syncState] || ""}</span>
      </div>
      ${syncCode ? `
        <div class="settings-row">
          <span class="label">Sync code</span>
          <span class="value">${escapeHtml(syncCode)}</span>
        </div>
        <p class="hint">Enter this same code on another device (or have your husband enter it) to share this exact cookbook.</p>
        <div class="settings-row">
          <span class="label">Document ID (debug)</span>
          <span class="value" id="debugDocId">loading…</span>
        </div>
        <p class="hint">If this ID matches across two browsers/tabs that both used the same sync code, they're definitely looking at the same cookbook.</p>
      ` : ""}
      <div class="settings-row">
        <span class="label">Recipes saved</span>
        <span class="value">${recipes.length}</span>
      </div>
      <div class="settings-row">
        <span class="label">Copy all recipes</span>
        <button class="small-btn" id="copyAllRecipesBtn">Copy</button>
      </div>
      <p class="hint" id="copyAllStatus">Copies every recipe as text, to paste to Claude or keep as a backup.</p>
      <textarea class="json-input hidden" id="copyAllFallback" readonly></textarea>
      <div class="settings-row">
        <span class="label">Add a recipe from Claude</span>
        <button class="small-btn" id="openImportFromSettings">Import</button>
      </div>
      ${syncCode ? `
        <div class="settings-row" style="border-bottom:none;">
          <span class="label">Switch to a different sync code</span>
          <button class="small-btn" id="switchSyncCodeBtn">Switch</button>
        </div>
      ` : ""}
      <div class="modal-actions" style="margin-top:20px;">
        <button class="modal-cancel" id="settingsClose">Close</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  if (syncCode) {
    hashSyncCode(syncCode).then((docId) => {
      const el = document.getElementById("debugDocId");
      if (el) el.textContent = docId;
    });
  }
  document.getElementById("settingsClose").addEventListener("click", () => {
    showSettingsModal = false;
    document.getElementById("settingsOverlay").remove();
  });
  document.getElementById("copyAllRecipesBtn").addEventListener("click", copyAllRecipes);
  document.getElementById("openImportFromSettings").addEventListener("click", () => {
    showSettingsModal = false;
    document.getElementById("settingsOverlay").remove();
    showImportModal = true;
    render();
  });
  const switchBtn = document.getElementById("switchSyncCodeBtn");
  if (switchBtn) {
    switchBtn.addEventListener("click", () => {
      if (!confirm("Switch to a different sync code? This device will disconnect from the current cookbook until you enter a code again.")) return;
      if (unsubscribeSnapshot) unsubscribeSnapshot();
      try { localStorage.removeItem(SYNC_CODE_KEY); } catch (e) {}
      syncCode = null;
      syncState = "needs-code";
      loaded = false;
      showSettingsModal = false;
      document.getElementById("settingsOverlay").remove();
      currentView = { name: "list" };
      render();
    });
  }
}

// Copies the whole cookbook as JSON. Exactly what's stored, nothing added
// or left out, so it also works as a backup. If the browser refuses the
// clipboard, the text is shown selected so it can be copied by hand.
async function copyAllRecipes() {
  const text = JSON.stringify(recipes);
  const status = document.getElementById("copyAllStatus");
  const fallback = document.getElementById("copyAllFallback");
  const count = `${recipes.length} recipe${recipes.length !== 1 ? "s" : ""}`;
  try {
    await navigator.clipboard.writeText(text);
    if (status) status.textContent = `Copied ${count}. Paste them into your chat with Claude.`;
  } catch (e) {
    if (fallback) {
      fallback.value = text;
      fallback.classList.remove("hidden");
      fallback.focus();
      fallback.select();
    }
    if (status) status.textContent = `Couldn't copy automatically. ${count} are in the box below: select all of it and copy.`;
  }
}

// ---------- Boot ----------
startFirebase();
render();