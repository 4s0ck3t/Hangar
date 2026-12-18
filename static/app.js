// Hangar frontend — vanilla JS, no build step, fully offline.

const KIND_COLORS = {
  model: "var(--k-model)", texture: "var(--k-texture)",
  hdri: "var(--k-hdri)", material: "var(--k-material)",
};
const KIND_LABELS = {
  all: "All assets", model: "Models", texture: "Textures",
  hdri: "HDRIs", material: "Materials",
};

// Groups of model extensions shown as top-bar checkbox filters.
const MODEL_EXT_GROUPS = [
  { label: "Blender", exts: [".blend"] },
  { label: "FBX",     exts: [".fbx"] },
  { label: "OBJ",     exts: [".obj"] },
  { label: "GLB / GLTF", exts: [".glb", ".gltf"] },
  { label: "USD",     exts: [".usd", ".usda", ".usdc", ".usdz"] },
  { label: "STL",     exts: [".stl"] },
  { label: "PLY",     exts: [".ply"] },
  { label: "ABC",     exts: [".abc"] },
  { label: "DAE",     exts: [".dae"] },
  { label: "3DS",     exts: [".3ds"] },
];

function modelExtGroups(modelByExt) {
  modelByExt = modelByExt || {};
  const seen = new Set();
  const groups = MODEL_EXT_GROUPS
    .map((g) => {
      const exts = g.exts.filter((e) => (modelByExt[e] || 0) > 0);
      exts.forEach((e) => seen.add(e));
      return { label: g.label, exts, count: exts.reduce((s, e) => s + (modelByExt[e] || 0), 0) };
    })
    .filter((g) => g.count > 0);
  for (const ext of Object.keys(modelByExt).sort()) {
    if (seen.has(ext) || !(modelByExt[ext] || 0)) continue;
    groups.push({ label: ext.replace(".", "").toUpperCase(), exts: [ext], count: modelByExt[ext] });
  }
  return groups;
}

function modelFormatLabel(extKey) {
  const exts = (extKey || "").split(",").filter(Boolean);
  if (!exts.length) return "";
  const selected = new Set(exts);
  const labels = [];
  for (const grp of MODEL_EXT_GROUPS) {
    if (grp.exts.some((e) => selected.has(e))) {
      labels.push(grp.label);
      grp.exts.forEach((e) => selected.delete(e));
    }
  }
  for (const ext of [...selected].sort()) labels.push(ext.replace(".", "").toUpperCase());
  return labels.join(" + ");
}

function selectedModelExts() {
  return new Set((state.filter.ext || "").split(",").filter(Boolean));
}

function loadCollapsed() {
  // Default (first run / no saved choice): only Models expanded.
  const DEFAULT = ["texture", "hdri", "material"];
  const saved = localStorage.getItem("hangar_collapsed");
  if (saved == null) return new Set(DEFAULT);
  try { return new Set(JSON.parse(saved)); }
  catch (_) { return new Set(DEFAULT); }
}
const state = {
  filter: { kind: "", ext: "", tag: "", collection: "", category: "", folder: "",
            favorite: false, missing: false, missing_blend_textures: false, duplicates: false, duplicatePacks: false, organiseDisk: false, corrupt: false,
            noAuthor: false, linked: false, author: "", dupKind: "" },
  search: "", sort: "name", scanTimer: null, wasScanning: false,
  organiseTargetRoot: localStorage.getItem("hangar_organise_target_root") || "D:\\Hangar",
  organiseBatchSize: parseInt(localStorage.getItem("hangar_organise_batch_size") || "100", 10) || 100,
  organiseSpaceDetails: localStorage.getItem("hangar_organise_space_details") === "1",
  organiseReviewOnly: localStorage.getItem("hangar_organise_review_only") === "1",
  organiseLastResult: null,
  organiseLastCleanupResult: null,
  organiseProgress: null,
  organiseCleanupProgress: null,
  collapsed: loadCollapsed(),   // sidebar type sections the user has collapsed
};
let appCounts = null;
const $ = (s) => document.querySelector(s);
function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}
function pathLevels(path) {
  const raw = (path || "").replace(/[\\/]+$/, "");
  if (!raw) return [];
  const unc = raw.match(/^\\\\([^\\/]+)[\\/]+([^\\/]+)(.*)$/);
  if (unc) {
    const root = `\\\\${unc[1]}\\${unc[2]}`;
    const rest = (unc[3] || "").replace(/^[\\/]+/, "").split(/[\\/]/).filter(Boolean);
    const levels = [{ label: root, path: root }];
    let cur = root;
    for (const part of rest) {
      cur += "\\" + part;
      levels.push({ label: part, path: cur });
    }
    return levels;
  }
  const drive = raw.match(/^([A-Za-z]:)(.*)$/);
  if (drive) {
    const rest = (drive[2] || "").replace(/^[\\/]+/, "").split(/[\\/]/).filter(Boolean);
    const levels = [{ label: drive[1], path: drive[1] + "\\" }];
    let cur = drive[1];
    for (const part of rest) {
      cur += "\\" + part;
      levels.push({ label: part, path: cur });
    }
    return levels;
  }
  const parts = raw.split(/[\\/]/).filter(Boolean);
  let cur = "";
  return parts.map((part) => {
    cur = cur ? cur + "\\" + part : part;
    return { label: part, path: cur };
  });
}
function safeColor(value, fallback = "#8A8F9A") {
  const s = String(value || "").trim();
  if (/^#[0-9a-f]{3}$/i.test(s)) {
    return "#" + [...s.slice(1)].map((ch) => ch + ch).join("");
  }
  if (/^#[0-9a-f]{6}$/i.test(s)) return s;
  if (/^var\(--[a-z0-9-]+\)$/i.test(s)) return s;
  return fallback;
}

// The four collapsible Library types.
const TYPE_KINDS = ["model", "texture", "hdri", "material"];
let _viewCurrent = null;
const _viewBack = [];
const _viewForward = [];
let _viewNavigating = false;

function viewSnapshot() {
  return {
    filter: { ...state.filter },
    search: state.search || "",
    sort: state.sort || "name",
  };
}
function viewKey(v) { return JSON.stringify(v || {}); }
function updateViewNavButtons() {
  const back = $("#viewBackBtn"), forward = $("#viewForwardBtn");
  if (back) back.disabled = !_viewBack.length;
  if (forward) forward.disabled = !_viewForward.length;
}
function syncViewControls() {
  const search = $("#search"); if (search) search.value = state.search || "";
  const sort = $("#sort"); if (sort) sort.value = state.sort || "name";
}
function recordViewAfterRefresh() {
  const next = viewSnapshot();
  if (!_viewCurrent) {
    _viewCurrent = next;
  } else if (!_viewNavigating && viewKey(next) !== viewKey(_viewCurrent)) {
    _viewBack.push(_viewCurrent);
    if (_viewBack.length > 80) _viewBack.shift();
    _viewForward.length = 0;
    _viewCurrent = next;
  }
  updateViewNavButtons();
}
async function goView(delta) {
  const from = _viewCurrent || viewSnapshot();
  const target = delta < 0 ? _viewBack.pop() : _viewForward.pop();
  if (!target) return;
  if (delta < 0) _viewForward.push(from);
  else _viewBack.push(from);
  _viewCurrent = target;
  state.filter = { ...target.filter };
  state.search = target.search || "";
  state.sort = target.sort || "name";
  syncViewControls();
  _viewNavigating = true;
  try { await refresh(); }
  finally { _viewNavigating = false; updateViewNavButtons(); }
}

function persistCollapsed() {
  try { localStorage.setItem("hangar_collapsed", JSON.stringify([...state.collapsed])); }
  catch (_) { /* ignore */ }
}

function loadCatFolderExpanded() {
  try { return new Set(JSON.parse(localStorage.getItem("hangar_cat_folder_expanded") || "[]")); }
  catch (_) { return new Set(); }
}
let catFolderExpanded = loadCatFolderExpanded();
function persistCatFolderExpanded() {
  try { localStorage.setItem("hangar_cat_folder_expanded", JSON.stringify([...catFolderExpanded])); }
  catch (_) { /* ignore */ }
}
function catFolderKey(c) {
  return `${c.kind || ""}:${c.name}`;
}
function catFoldersExpanded(c) {
  return catFolderExpanded.has(catFolderKey(c));
}
function expandCatFolders(c) {
  catFolderExpanded.add(catFolderKey(c));
  persistCatFolderExpanded();
}
function toggleCatFolderCollapse(c) {
  const key = catFolderKey(c);
  if (catFolderExpanded.has(key)) catFolderExpanded.delete(key);
  else catFolderExpanded.add(key);
  persistCatFolderExpanded();
  loadState();
}

// Collapse/expand a Library type's nested categories + formats, and persist it.
function toggleCollapse(kind) {
  if (state.collapsed.has(kind)) state.collapsed.delete(kind);
  else state.collapsed.add(kind);
  persistCollapsed();
  loadState();  // re-render the sidebar
}
const thumbBust = {};
const thumbMtime = {};   // id -> asset mtime, so the URL changes when the file does
// Record each asset's mtime so thumbUrl() can stamp it into the query string.
// The stamp makes the tile URL content-addressed: it stays identical while the
// source file is unchanged (so the browser serves it straight from cache — see
// the long max-age on /api/thumb), and changes the moment a rescan picks up an
// edit, refetching without a manual bust.
function recordThumbMtimes(assets) {
  for (const a of assets || []) if (a && a.id != null) thumbMtime[a.id] = a.mtime;
}
function thumbUrl(id) {
  const parts = [];
  if (thumbMtime[id] != null) parts.push(`v=${thumbMtime[id]}`);
  if (thumbBust[id]) parts.push(`t=${thumbBust[id]}`);   // explicit rebake override
  return `/api/thumb/${id}` + (parts.length ? `?${parts.join("&")}` : "");
}

// ---- helpers --------------------------------------------------------------
function fmtSize(bytes) {
  if (bytes == null) return "—";
  const u = ["B", "KB", "MB", "GB"]; let i = 0; let n = bytes;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
}
function fmtNum(n) { return n == null ? "—" : n.toLocaleString(); }
function baseName(p) { return (p || "").split(/[\\/]/).pop(); }
function fmtDuration(seconds) {
  seconds = Math.max(0, Math.round(seconds || 0));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}
function stemName(p) { return baseName(p).replace(/\.[^.\\/]+$/, ""); }
function normFolderToken(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, ""); }
function looksSelfNamedAssetFolder(folderLeaf, assetStem) {
  const leaf = normFolderToken(folderLeaf);
  const stem = normFolderToken(assetStem);
  if (!leaf || !stem) return false;
  if (leaf === stem) return true;
  if (leaf.includes(stem) || stem.includes(leaf)) {
    const shorter = Math.min(leaf.length, stem.length);
    const longer = Math.max(leaf.length, stem.length);
    return shorter >= 12 && (shorter / longer) >= 0.65;
  }
  return false;
}
function api(path, opts) { return fetch("/api/" + path, opts).then((r) => r.json()); }
async function apiWithTimeout(path, timeoutMs = 45000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const r = await fetch("/api/" + path, { signal: controller.signal });
    if (!r.ok) throw new Error(`Request failed (${r.status})`);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}
function post(path, body) {
  return api(path, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
}
let toastTimer;
function toast(msg, type) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast" + (type === "success" ? " toast-ok" : type === "error" ? " toast-err" : "");
  t.classList.remove("hidden");
  clearTimeout(toastTimer);
  // Errors stay put until clicked (or 30s) so they can actually be read — a
  // 2.6s flash was impossible to catch. Success/info still auto-dismiss quickly.
  t.onclick = () => { clearTimeout(toastTimer); t.classList.add("hidden"); };
  toastTimer = setTimeout(() => t.classList.add("hidden"), type === "error" ? 30000 : 2600);
  if (type === "error") t.title = "Click to dismiss";
}

// ---- sidebar / state ------------------------------------------------------
async function loadState() {
  const s = await api("state");
  allCategories = s.categories || [];
  categoryFolders = s.category_folders || [];
  categoryAuthors = s.category_authors || [];
  appCaps.blenderReady = !!s.blender_render;
  appCaps.renderExts = s.blender_render_exts || [];
  appCounts = s.counts || {};
  renderKindFilters(s.counts, allCategories);
  renderModelFormatFilters(s.counts);
  renderCollectionFilters(s.collections);
  renderAuthorFilters(s.authors || []);
  renderLibraries(s.libraries);
  renderOfflineBanner(s.libraries);
  renderStatusBar(s.counts, s.version);
  renderMissingPanel(s.counts);
  return s;
}

function renderModelFormatFilters(counts) {
  const bar = $("#modelFormatFilters");
  if (!bar) return;
  const formats = modelExtGroups((counts && counts.model_by_ext) || {});
  bar.innerHTML = "";
  if (!formats.length) {
    bar.classList.add("hidden");
    return;
  }
  const selected = selectedModelExts();
  const title = document.createElement("span");
  title.className = "format-label";
  title.textContent = "Models";
  bar.appendChild(title);
  for (const grp of formats) {
    const id = "fmt_" + grp.exts.join("_").replace(/[^a-z0-9_]/gi, "");
    const label = document.createElement("label");
    label.className = "format-check";
    label.title = `${grp.label} (${grp.count.toLocaleString()})`;
    const input = document.createElement("input");
    input.type = "checkbox";
    input.id = id;
    input.checked = grp.exts.some((e) => selected.has(e));
    input.onchange = () => {
      const next = selectedModelExts();
      for (const ext of grp.exts) {
        if (input.checked) next.add(ext);
        else next.delete(ext);
      }
      state.filter.ext = [...next].sort().join(",");
      if (state.filter.ext) {
        state.filter.kind = "model";
        state.filter.subtype = "";
        state.filter.resolution = "";
      }
      refresh();
    };
    label.appendChild(input);
    const text = document.createElement("span");
    text.textContent = grp.label;
    label.appendChild(text);
    const count = document.createElement("span");
    count.className = "format-count";
    count.textContent = grp.count.toLocaleString();
    label.appendChild(count);
    bar.appendChild(label);
  }
  bar.classList.remove("hidden");
}

// ---- missing-files sidebar panel ------------------------------------------
function renderMissingPanel(counts) {
  const panel = $("#missingPanel");
  if (!panel) return;
  const missingFiles = counts.missing || 0;
  const blendMissing = counts.blend_missing_textures || 0;
  const total = missingFiles + blendMissing;
  if (!total) {
    panel.classList.add("hidden");
    // If missing filter was active and everything's now clean, clear the filter.
    if (state.filter.missing || state.filter.missing_blend_textures) { resetFilter(); refresh(); }
    return;
  }
  panel.classList.remove("hidden");
  const badge = $("#missingCount"); if (badge) badge.textContent = total;
  const btn = $("#missingFilterBtn");
  const countEl = $("#missingFilterCount"); if (countEl) countEl.textContent = missingFiles;
  if (btn) {
    btn.classList.toggle("hidden", !missingFiles);
    btn.classList.toggle("active", !!state.filter.missing);
    btn.onclick = () => {
      if (state.filter.missing) { resetFilter(); }
      else { resetFilter(); state.filter.missing = true; }
      refresh();
    };
  }
  const purge = $("#missingPurgeBtn");
  if (purge) purge.classList.toggle("hidden", !missingFiles);
  const blendBtn = $("#blendMissingFilterBtn");
  const blendCountEl = $("#blendMissingFilterCount"); if (blendCountEl) blendCountEl.textContent = blendMissing;
  if (blendBtn) {
    blendBtn.classList.toggle("hidden", !blendMissing);
    blendBtn.classList.toggle("active", !!state.filter.missing_blend_textures);
    blendBtn.title = counts.blend_missing_texture_refs
      ? `${counts.blend_missing_texture_refs} missing texture reference${counts.blend_missing_texture_refs === 1 ? "" : "s"}`
      : "";
    blendBtn.onclick = () => {
      if (state.filter.missing_blend_textures) { resetFilter(); }
      else { resetFilter(); state.filter.missing_blend_textures = true; }
      refresh();
    };
  }
}

// Wire the purge button once on DOM load (it doesn't need re-wiring on each loadState).
const _missingPurge = $("#missingPurgeBtn");
if (_missingPurge) _missingPurge.onclick = async () => {
  if (!confirm("Remove all missing entries from the index? This can't be undone.\n\nTo restore them, rescan after reconnecting the drive/folder.")) return;
  let r;
  try { r = await fetch("/api/assets/missing", { method: "DELETE" }).then(x => x.json()); }
  catch (_) { r = null; }
  if (!r || !r.ok) { toast("Couldn't purge missing entries.", "error"); return; }
  toast(`Removed ${r.deleted} stale entr${r.deleted === 1 ? "y" : "ies"} from the index.`, "success");
  resetFilter();
  await loadState();
  refresh();
};

// Persistent notice when one or more added folders can't be reached, so missing
// models are explained rather than silently absent.
function renderOfflineBanner(libs) {
  const offline = (libs || []).filter((l) => l.available === false);
  let banner = $("#offlineBanner");
  if (!offline.length) { if (banner) banner.remove(); return; }
  if (!banner) {
    banner = document.createElement("div");
    banner.id = "offlineBanner";
    banner.className = "offline-banner";
    const main = document.querySelector(".main");
    main.insertBefore(banner, $("#grid"));
  }
  const names = offline.map((l) => l.name).join(", ");
  banner.innerHTML =
    `<span class="ob-ico">⚠</span> ` +
    `${offline.length === 1 ? "Folder" : offline.length + " folders"} not accessible: ` +
    `<strong>${esc(names)}</strong> — ${offline.length === 1 ? "its" : "their"} assets are kept ` +
    `indexed but can't be opened. Reconnect the drive/folder, then ` +
    `<button id="obRescan" class="ob-rescan">Rescan</button>.`;
  $("#obRescan").onclick = () => $("#rescanBtn").click();
}

function renderStatusBar(counts, version) {
  $("#statusSummary").textContent = `${counts.total.toLocaleString()} assets`;
  const parts = [];
  const bk = counts.by_kind || {};
  if (bk.model) parts.push(`${bk.model} models`);
  if (bk.texture) parts.push(`${bk.texture} textures`);
  if (bk.hdri) parts.push(`${bk.hdri} HDRIs`);
  if (bk.material) parts.push(`${bk.material} materials`);
  $("#statusBreakdown").textContent = parts.join("  ·  ");
  if (version) $("#statusVersion").textContent = `Hangar v${version}`;
}

// ---- background-task strip -------------------------------------------------
// Every long-running job (indexing, preview baking, health check, repair,
// restore, update download) registers here and gets its own pill in the status
// bar. Concurrent jobs each keep their own pill instead of overwriting a
// shared progress widget.
const Tasks = {
  _map: new Map(),
  set(id, t) { this._map.set(id, t); this._render(); },
  done(id) { if (this._map.delete(id)) this._render(); },
  _render() {
    const strip = $("#taskStrip");
    const tasks = [...this._map.values()];
    $("#statusSummary").classList.toggle("hidden", tasks.length > 0);
    strip.classList.toggle("hidden", !tasks.length);
    strip.replaceChildren(...tasks.map((t) => {
      const pill = document.createElement("span");
      pill.className = "task-pill";
      const pct = t.pct != null ? Math.max(0, Math.min(100, t.pct))
        : t.total ? Math.round((t.done || 0) / t.total * 100) : null;
      const detail = t.detail || (t.total
        ? `${(t.done || 0).toLocaleString()}/${t.total.toLocaleString()}` : "");
      // The current filename is long — only show it when it has the bar to itself.
      const fname = tasks.length === 1 && t.file
        ? `<span class="task-file">${esc(String(t.file).replace(/.*[\\/]/, ""))}</span>`
        : "";
      pill.innerHTML =
        `<span class="scan-spinner"></span>` +
        `<span class="task-label">${esc(t.label)}</span>` +
        (detail ? `<span class="task-detail">${esc(detail)}</span>` : "") +
        (pct != null
          ? `<span class="task-bar"><span class="task-fill" style="width:${pct}%"></span></span>` +
            `<span class="task-pct">${pct}%</span>`
          : "") +
        fname;
      if (t.file) pill.title = t.file;
      if (t.onStop) {
        const stop = document.createElement("button");
        stop.className = "task-stop";
        stop.title = "Stop";
        stop.textContent = "✕";
        stop.onclick = () => { stop.disabled = true; t.onStop(); };
        pill.appendChild(stop);
      }
      return pill;
    }));
  },
};

function renderKindFilters(counts, cats) {
  cats = cats || [];
  const items = [
    ["", "all", counts.total],
    ["model", "model", counts.by_kind.model || 0],
    ["texture", "texture", counts.by_kind.texture || 0],
    ["hdri", "hdri", counts.by_kind.hdri || 0],
    ["material", "material", counts.by_kind.material || 0],
  ];
  const ul = $("#kindFilters"); ul.innerHTML = "";
  for (const [kind, key, count] of items) {
    const kindCats = cats.filter((c) => (c.kind || "") === kind);
    const hasChildren = kindCats.length > 0;
    const collapsed = state.collapsed.has(kind);

    const li = document.createElement("li");
    li.className = "kind-item";
    const isPlainKind = !state.filter.ext && !state.filter.favorite
      && !state.filter.tag && !state.filter.collection && !state.filter.category;
    const active = isPlainKind && state.filter.kind === kind;
    if (active) li.classList.add("active");
    const color = KIND_COLORS[kind] || "var(--mute)";
    const twisty = hasChildren
      ? `<span class="twisty">${collapsed ? "▸" : "▾"}</span>`
      : `<span class="twisty-spacer"></span>`;
    li.innerHTML = twisty +
      `<span class="dot" style="background:${color}"></span>` +
      `<span>${esc(KIND_LABELS[key])}</span><span class="count">${count}</span>`;
    li.onclick = () => {
      resetFilter();
      state.filter.kind = kind;
      // Accordion: selecting a type expands it and collapses the other types.
      if (TYPE_KINDS.includes(kind)) {
        state.collapsed = new Set(TYPE_KINDS.filter((k) => k !== kind));
        persistCollapsed();
      }
      refresh();
    };
    // Drop a nested category here to un-nest it back to top level of this kind.
    li.addEventListener("dragover", (e) => {
      if (Array.from(e.dataTransfer.types || []).includes("text/x-hangar-cat-id")) {
        e.preventDefault();
        li.classList.add("cat-reorder-over");
      }
    });
    li.addEventListener("dragleave", () => li.classList.remove("cat-reorder-over"));
    li.addEventListener("drop", async (e) => {
      const dragCatId = e.dataTransfer.getData("text/x-hangar-cat-id");
      if (!dragCatId) return;
      e.preventDefault();
      li.classList.remove("cat-reorder-over");
      const r = await post(`categories/${dragCatId}/parent`, { parent_id: null });
      if (!r || !r.ok) { toast((r && r.error) || "Couldn't move that category.", "error"); return; }
      toast("Moved to top level.", "success");
      await loadState(); refresh();
    });
    if (hasChildren) {
      li.querySelector(".twisty").onclick = (e) => {
        e.stopPropagation();
        toggleCollapse(kind);
      };
    }
    ul.appendChild(li);

    if (collapsed) continue;  // children hidden

    // Categories nested under their type, hierarchically (Furniture > Chairs),
    // with each category's represented folders shown below it (Furniture > Beds
    // — a physical grouping, distinct from the category-nesting tree).
    renderCategoryTree(ul, kindCats, null, 1);
  }

  const fav = document.createElement("li");
  fav.className = "kind-item";
  if (state.filter.favorite) fav.classList.add("active");
  fav.innerHTML =
    `<span class="dot" style="background:var(--signal)"></span>` +
    `<span>Favorites</span><span class="count">${counts.favorites}</span>`;
  fav.onclick = () => { resetFilter(); state.filter.favorite = true; refresh(); };
  ul.appendChild(fav);

  // Always-visible "add category" row — the small + in the header is easy to
  // miss, and several people couldn't find how to create a category.
  const addCat = document.createElement("li");
  addCat.className = "kind-item add-cat-row";
  addCat.title = "Create a category to organise assets";
  addCat.innerHTML =
    `<span class="twisty-spacer"></span>` +
    `<span class="dot" style="background:transparent">＋</span>` +
    `<span style="color:var(--signal)">New category…</span>`;
  addCat.onclick = async () => { if (await promptNewCategory()) refresh(); };
  ul.appendChild(addCat);
}

// Categories live nested under their asset type in the Library list (Poly
// Haven–style): shared categories under "All assets", scoped ones under their
// own type. See renderKindFilters. `kind` scope: "model"/"hdri"/"texture"/
// "material", or "" = shared.
// Recursively render a category tree: each level's categories alphabetical
// (list_categories already sorts by name), children indented under their parent
// via `depth`. Every category's represented authors render right below it, so
// browsing becomes Category > Author without exposing duplicate physical roots.
function renderCategoryTree(ul, allCats, parentId, depth) {
  const level = allCats.filter((c) => (c.parent_id || null) === parentId);
  for (const c of level) {
    const authors = authorsForCategory(c);
    ul.appendChild(buildCategoryItem(c, depth, authors));
    if (catFoldersExpanded(c)) {
      for (const a of authors) ul.appendChild(buildCategoryAuthorItem(c, a, depth));
    }
    renderCategoryTree(ul, allCats, c.id, depth + 1);
  }
}

function buildCategoryItem(c, depth, authors) {
    const li = document.createElement("li");
    depth = depth || 1;
    // Every category sits UNDER a kind header, so it's always indented (cat-sub);
    // nested subcategories indent further per depth. Without this, a kind's
    // top-level categories aligned flush with the next kind header and ran
    // together (e.g. HDRI's categories blended into Materials).
    li.className = "cat-item cat-sub";
    if (depth > 1) li.style.paddingLeft = `${24 + (depth - 1) * 14}px`;   // .cat-sub base is 24px
    if (state.filter.category === c.name) li.classList.add("active");
    authors = authors || authorsForCategory(c);
    const hasAuthors = authors.length > 0;
    const folderCollapsed = !catFoldersExpanded(c);
    const folderToggle = hasAuthors
      ? `<button class="cat-folder-toggle" title="${folderCollapsed ? "Show" : "Hide"} authors">${folderCollapsed ? "▸" : "▾"}</button>`
      : `<span class="cat-folder-spacer"></span>`;
    const icon = c.icon ? `<span class="cat-ico">${esc(c.icon)}</span>` : `<span class="dot" style="background:var(--k-model)"></span>`;
    const kwTitle = c.keywords
      ? `Auto-match keywords: ${c.keywords}\nClick to edit`
      : "No auto-match keywords yet — click to add";
    li.innerHTML =
      folderToggle +
      icon +
      `<span class="cat-name">${esc(c.name)}</span><span class="count">${c.c}</span>` +
      `<button class="cat-kw" title="${esc(kwTitle)}">✎</button>` +
      `<button class="cat-remove" title="Delete category">&times;</button>`;
    // Keep the current kind context when drilling into a category (Poly Haven
    // stays on the HDRI tab when you pick an HDRI category).
    li.onclick = () => {
      const k = state.filter.kind;
      resetFilterForCategory(c.kind || "");
      state.filter.kind = (c.kind && c.kind === k) ? k : (c.kind || "");
      state.filter.category = c.name;
      if (hasAuthors) expandCatFolders(c);
      refresh();
    };

    const toggle = li.querySelector(".cat-folder-toggle");
    if (toggle) {
      toggle.onclick = (e) => {
        e.stopPropagation();
        toggleCatFolderCollapse(c);
      };
    }

    li.querySelector(".cat-kw").onclick = async (e) => {
      e.stopPropagation();
      const next = prompt(
        `Auto-match keywords for "${c.name}" (comma-separated).\n` +
        "Any asset whose folder/file name contains one of these is filed here when you Auto-classify (⚡).",
        c.keywords || ""
      );
      if (next === null) return;
      await post(`categories/${c.id}/keywords`, { keywords: next });
      const r = await post("categories/auto", {});
      if (r.ok && r.links_added) toast(`Filed ${r.assets_matched} asset${r.assets_matched === 1 ? "" : "s"}`, "success");
      await loadState(); refresh();
    };

    li.querySelector(".cat-remove").onclick = async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete category "${c.name}"? Assets stay; only the grouping is removed.`)) return;
      await api(`categories/${c.id}`, { method: "DELETE" });
      if (state.filter.category === c.name) resetFilter();
      await loadState(); refresh();
    };

    // Drag source: this category can be dragged onto another same-kind category
    // to nest it underneath (Furniture > Chairs). The sidebar stays alphabetical
    // within each level — this sets hierarchy, not manual ordering.
    li.draggable = true;
    li.dataset.catId = c.id;
    li.dataset.catKind = c.kind || "";
    li.addEventListener("dragstart", (e) => {
      e.dataTransfer.setData("text/x-hangar-cat-id", String(c.id));
      e.dataTransfer.effectAllowed = "move";
      li.classList.add("dragging-cat");
    });
    li.addEventListener("dragend", () => li.classList.remove("dragging-cat"));

    // Drop target: an asset card files into this category; another category
    // (same kind only) nests underneath it.
    li.addEventListener("dragover", (e) => {
      e.preventDefault();
      const types = Array.from(e.dataTransfer.types || []);
      if (types.includes("text/x-hangar-cat-id")) {
        li.classList.add("cat-reorder-over");
      } else {
        li.classList.add("drop-over");
      }
    });
    li.addEventListener("dragleave", () => li.classList.remove("drop-over", "cat-reorder-over"));
    li.addEventListener("drop", async (e) => {
      e.preventDefault();
      li.classList.remove("drop-over", "cat-reorder-over");
      const dragCatId = e.dataTransfer.getData("text/x-hangar-cat-id");
      if (dragCatId) {
        const dragId = parseInt(dragCatId, 10);
        if (dragId === c.id) return;
        const dragged = allCategories.find((x) => x.id === dragId);
        if (dragged && (dragged.kind || "") !== (c.kind || "")) {
          toast("Can't nest across different asset types.", "error");
          return;
        }
        const r = await post(`categories/${dragId}/parent`, { parent_id: c.id });
        if (!r || !r.ok) { toast((r && r.error) || "Couldn't nest that category.", "error"); return; }
        toast(`Nested under ${c.icon || ""} ${c.name}`.trim(), "success");
        await loadState(); refresh();
        return;
      }
      const assetId = e.dataTransfer.getData("text/x-hangar-asset-id");
      if (!assetId) return;
      await post(`assets/${assetId}/category`, { category: c.name, add: true });
      toast(`Moved to ${c.icon || ""} ${c.name}`.trim(), "success");
      await loadState();
    });

    return li;
}

function foldersForCategory(c) {
  return (categoryFolders || [])
    .filter((f) => f.category === c.name && (f.kind || "") === (c.kind || ""))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

function authorsForCategory(c) {
  return (categoryAuthors || [])
    .filter((a) => a.category === c.name && (a.kind || "") === (c.kind || ""))
    .sort((a, b) => a.author.localeCompare(b.author, undefined, { sensitivity: "base" }));
}

function destinationFolderForCategory(a, c) {
  const folders = foldersForCategory(c);
  if (folders.length) {
    const exact = folders.find((f) => f.name.localeCompare(c.name, undefined, { sensitivity: "base" }) === 0);
    if (exact) return exact;
    return [...folders].sort((x, y) => (y.count || 0) - (x.count || 0))[0];
  }
  const parts = (a.path || "").replace(/[\\/]+$/, "").split(/[\\/]/);
  if (parts.length < 3) return null;
  const currentFolder = parts.slice(0, -1).join("\\");
  const parentFolder = parts.slice(0, -2).join("\\");
  const sibling = parentFolder ? `${parentFolder}\\${c.name}` : "";
  if (!sibling || sibling.toLowerCase() === currentFolder.toLowerCase()) return null;
  return { name: c.name, path: sibling, inferred: true };
}

// Instant styled tooltip for showing a full folder path on hover (the native
// `title` tooltip in the Edge --app window is slow and easy to miss).
let _pathTip;
function showPathTip(el, text) {
  if (!_pathTip) {
    _pathTip = document.createElement("div");
    _pathTip.className = "path-tip";
    document.body.appendChild(_pathTip);
  }
  _pathTip.textContent = text;
  _pathTip.style.display = "block";
  const r = el.getBoundingClientRect();
  const tr = _pathTip.getBoundingClientRect();
  let left = r.right + 8;                       // sit to the right of the rail item
  if (left + tr.width > window.innerWidth - 8) left = Math.max(8, r.left - tr.width - 8);
  let top = Math.max(8, Math.min(r.top + (r.height - tr.height) / 2,
                                 window.innerHeight - tr.height - 8));
  _pathTip.style.left = left + "px";
  _pathTip.style.top = top + "px";
}
function hidePathTip() { if (_pathTip) _pathTip.style.display = "none"; }

function buildCategoryAuthorItem(c, a, depth) {
  const li = document.createElement("li");
  li.className = "cat-folder-item cat-author-item";
  if (depth > 1) li.style.paddingLeft = `${56 + (depth - 1) * 14}px`;   // base (depth 1) is 56px
  if (state.filter.category === c.name && state.filter.author === a.author) li.classList.add("active");
  li.title = `Show ${a.author} in ${c.name}`;
  li.innerHTML =
    `<span class="folder-dot"></span>` +
    `<span class="cat-folder-name">${esc(a.author)}</span><span class="count">${a.count}</span>`;
  li.onclick = (e) => {
    e.stopPropagation();
    resetFilterForCategory(c.kind || "");
    state.filter.kind = c.kind || "";
    state.filter.category = c.name;
    state.filter.author = a.author;
    refresh();
  };
  return li;
}

function renderCollectionFilters(cols) {
  const ul = $("#collectionFilters"); ul.innerHTML = "";
  if (!cols.length) {
    ul.innerHTML = `<li style="color:var(--faint);cursor:default">No collections yet</li>`;
    return;
  }
  for (const c of cols) {
    const li = document.createElement("li");
    if (state.filter.collection === c.name) li.classList.add("active");
    li.innerHTML =
      `<span class="dot" style="background:var(--select)"></span>` +
      `<span>${esc(c.name)}</span><span class="count">${c.c}</span>`;
    li.onclick = () => { resetFilter(); state.filter.collection = c.name; refresh(); };

    // Drop target: accept dragged model cards.
    li.addEventListener("dragover", (e) => {
      e.preventDefault();
      li.classList.add("drop-over");
    });
    li.addEventListener("dragleave", () => li.classList.remove("drop-over"));
    li.addEventListener("drop", async (e) => {
      e.preventDefault();
      li.classList.remove("drop-over");
      const assetId = e.dataTransfer.getData("text/x-hangar-asset-id");
      if (!assetId) return;
      await post(`assets/${assetId}/collection`, { collection: c.name, add: true });
      toast(`Added to "${c.name}"`, "success");
      await loadState();
    });

    ul.appendChild(li);
  }
}

function renderAuthorFilters(authors) {
  const ul = $("#authorFilters");
  if (!ul) return;
  ul.innerHTML = "";
  if (!authors.length) {
    ul.innerHTML = `<li style="color:var(--faint);cursor:default">No authors yet</li>`;
    return;
  }
  for (const a of authors) {
    const name = a.name || "";
    const li = document.createElement("li");
    li.className = "author-item";
    if (state.filter.author === name) li.classList.add("active");
    li.title = `Show everything by ${name}`;
    li.innerHTML =
      `<span class="dot" style="background:var(--signal)"></span>` +
      `<span class="author-name">${esc(name)}</span><span class="count">${a.c}</span>`;
    li.onclick = () => filterByAuthor(name);
    ul.appendChild(li);
  }
}

// Short label for the drive/volume a path lives on, shown beside each library
// folder. Windows drive letters ("C:") and UNC shares ("\\nas\share") get a
// label; POSIX paths have no drive-letter concept so the top-level root is used.
function driveLabel(path) {
  if (!path) return "";
  const win = path.match(/^([A-Za-z]):/);
  if (win) return win[1].toUpperCase() + ":";
  const unc = path.match(/^\\\\([^\\/]+)[\\/]+([^\\/]+)/);
  if (unc) return "\\\\" + unc[1] + "\\" + unc[2];
  const posix = path.match(/^\/([^\/]+)/);   // e.g. "/mnt/ext" → "/mnt"
  if (posix) return "/" + posix[1];
  return "";
}

function renderLibraries(libs) {
  const ul = $("#libraryList"); ul.innerHTML = "";
  if (!libs.length) {
    ul.innerHTML = `<li style="color:var(--faint)">No folders added</li>`;
    return;
  }
  for (const lib of libs) {
    const li = document.createElement("li");
    li.className = "lib-item" + (lib.available === false ? " lib-offline" : "");
    li.title = lib.available === false
      ? `${lib.path}\n⚠ Not accessible right now (drive disconnected, moved, or no permission).\nIts ${lib.asset_count || 0} assets stay indexed; reconnect the folder and Rescan.`
      : `${lib.path}\n(click to show contents)`;
    if (state.filter.folder === lib.path) li.classList.add("active");
    const dotColor = lib.available === false ? "var(--k-model)" : "var(--faint)";
    const warn = lib.available === false ? `<span class="lib-warn" title="Folder unavailable">⚠</span>` : "";
    const drv = driveLabel(lib.path);
    const drive = drv ? `<span class="lib-drive" title="On ${esc(drv)}">${esc(drv)}</span>` : "";
    li.innerHTML =
      `<span class="dot" style="background:${dotColor}"></span>` +
      `<span class="lib-name">${esc(lib.name)}</span>` + drive + warn +
      `<button class="lib-remove" title="Stop indexing this folder (files kept on disk)">&times;</button>`;
    const coverage = document.createElement("button");
    coverage.textContent = "Previews";
    coverage.onclick = e => { e.stopPropagation(); showPreviewCoverage(lib); };
    li.insertBefore(coverage, li.querySelector(".lib-remove"));
    // Click the folder to filter the grid to everything under it.
    li.onclick = () => { resetFilter(); state.filter.folder = lib.path; refresh(); };
    li.querySelector(".lib-remove").onclick = async (e) => {
      e.stopPropagation();
      if (!confirm(
        `Stop indexing the folder "${lib.name}"?\n\n` +
        `This only removes it from Hangar's library — your files on disk are NOT ` +
        `moved or deleted. You can add the folder again any time.`)) return;
      await api(`libraries/${lib.id}`, { method: "DELETE" });
      if (state.filter.folder === lib.path) resetFilter();
      await loadState(); refresh();
    };
    ul.appendChild(li);
  }
}

async function showPreviewCoverage(lib) {
  const dialog = document.createElement("dialog");
  dialog.className = "preview-coverage";
  dialog.innerHTML = '<button class="close-coverage" aria-label="Close">&times;</button><h2></h2><p></p><label>File type <select></select></label> <button class="generate">Generate missing</button> <button class="reload">Refresh</button><p class="result"></p><ul></ul>';
  document.body.appendChild(dialog);
  dialog.querySelector("h2").textContent = lib.name + " previews";
  dialog.querySelector(".close-coverage").onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  dialog.showModal();
  const select = dialog.querySelector("select"), generate = dialog.querySelector(".generate");
  const result = dialog.querySelector(".result"), list = dialog.querySelector("ul");
  const url = () => `libraries/${lib.id}/previews?ext=${encodeURIComponent(select.value)}`;
  async function reload() {
    const ext = select.value;
    generate.disabled = select.disabled = true;
    result.textContent = "Checking previews...";
    try {
      const data = await api(url());
      if (!data.groups) throw Error(data.error || "Could not read preview coverage");
      select.replaceChildren(new Option("All formats", ""));
      for (const key of Object.keys(data.groups).sort()) select.add(new Option(key, key));
      select.value = ext;
      const groups = ext ? [data.groups[ext]].filter(Boolean) : Object.values(data.groups);
      const sum = k => groups.reduce((n, g) => n + g[k], 0);
      dialog.querySelector("p").textContent = `${sum("total")} indexed for previews · ${sum("ready")} ready · ${sum("queued")} queued or generating · ${sum("failed")} failed`;
      result.textContent = `${data.missing.length} missing` + (data.current ? " · Generating " + baseName(data.current) : "") + (data.online ? "" : " · Library offline");
      list.replaceChildren();
      for (const a of data.missing) {
        const li = document.createElement("li"), button = document.createElement("button");
        button.textContent = a.path + " · " + a.state;
        button.onclick = () => { dialog.close(); openDrawer(a.id); };
        li.append(button); list.append(li);
      }
      generate.disabled = !data.online || data.busy || !data.missing.length;
    } catch (e) { result.textContent = e.message; }
    finally { select.disabled = false; }
  }
  select.onchange = dialog.querySelector(".reload").onclick = reload;
  generate.onclick = async () => {
    generate.disabled = true;
    try {
      const r = await post(url(), {});
      if (!r.ok) throw Error(r.error || "Could not start preview generation");
      startScanPolling(true);
      await reload();
    } catch (e) { result.textContent = e.message; }
  };
  await reload();
}

let _facetKindCache = {};  // kind → { subtypes, resolutions }, invalidated on filter reset

function resetFilter() {
  state.filter = { kind: "", ext: "", tag: "", collection: "", category: "", folder: "",
                   favorite: false, subtype: "", resolution: "", missing: false,
                   missing_blend_textures: false, duplicates: false, duplicatePacks: false, organiseDisk: false, noAuthor: false,
                   linked: false, corrupt: false, author: "", dupKind: "" };
  _facetKindCache = {};
}

function resetFilterForCategory(kind) {
  const keepExt = state.filter.ext || "";
  resetFilter();
  if ((kind || "") === "model" && keepExt) {
    state.filter.ext = keepExt;
    state.filter.kind = "model";
  }
}

// ---- clear-filter button visibility ---------------------------------------
function updateClearBtn() {
  const active = state.filter.kind || state.filter.ext || state.filter.tag
    || state.filter.collection || state.filter.category || state.filter.folder
    || state.filter.favorite || state.filter.missing || state.filter.missing_blend_textures || state.filter.subtype
    || state.filter.resolution || state.filter.duplicates || state.filter.duplicatePacks || state.filter.organiseDisk || state.filter.noAuthor
    || state.filter.linked || state.filter.corrupt || state.filter.author
    || state.search;
  $("#clearFilterBtn").classList.toggle("hidden", !active);
  updateSearchClearBtn();
}

// ---- faceted filter strip -------------------------------------------------
// Shows subtype (decal / atlas) and resolution (2k / 4k …) chips when the
// active kind has matching assets. Chips toggle — click again to clear.
// Fetched per kind and cached so navigation doesn't re-request on every sort.
async function updateFacetStrip() {
  const strip = $("#facetStrip");
  const kind = state.filter.kind || "";
  // Only texture and hdri kinds carry subtype/resolution facets currently.
  if (kind !== "texture" && kind !== "hdri") { strip.classList.add("hidden"); return; }
  if (!_facetKindCache[kind]) {
    _facetKindCache[kind] = await api(`facets?kind=${kind}`);
  }
  const { subtypes = [], resolutions = [] } = _facetKindCache[kind] || {};
  if (!subtypes.length && !resolutions.length) { strip.classList.add("hidden"); return; }

  const f = state.filter;
  const chip = (facet, val, count) =>
    `<button class="facet-chip${f[facet] === val ? " is-on" : ""}"
       data-facet="${esc(facet)}" data-val="${esc(val)}">${esc(val)}<span class="facet-c">${count}</span></button>`;

  let html = "";
  if (subtypes.length) {
    html += `<span class="facet-label">Type</span>`;
    html += subtypes.map(s => chip("subtype", s.value, s.count)).join("");
  }
  if (resolutions.length) {
    if (subtypes.length) html += `<span class="facet-div"></span>`;
    html += `<span class="facet-label">Resolution</span>`;
    html += resolutions.map(r => chip("resolution", r.value, r.count)).join("");
  }
  strip.innerHTML = html;
  strip.classList.remove("hidden");

  strip.querySelectorAll(".facet-chip").forEach(btn => {
    btn.onclick = () => {
      const facet = btn.dataset.facet;
      const val = btn.dataset.val;
      // Toggle off when tapping the already-active chip.
      state.filter[facet] = state.filter[facet] === val ? "" : val;
      refresh();
    };
  });
}

// ---- multi-select ---------------------------------------------------------
const selection = new Set(); // Set of asset IDs currently selected
let _lastSelectedIdx = -1;  // index into _currentAssets; anchor for shift-range
let _currentAssets = [];    // assets in DISPLAY order (grouped views concatenate sections)
let _displaySections = [];  // section key per _currentAssets index (display-order bookkeeping)

function updateBatchBar() {
  let bar = $("#batchBar");
  if (selection.size === 0) {
    if (bar) bar.remove();
    return;
  }
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "batchBar";
    bar.className = "batch-bar";
    document.getElementById("app").appendChild(bar);
  }
  const tags = allTags.length
    ? allTags.map(t =>
        `<button class="batch-tag-btn" data-tag="${esc(t.name)}" style="border-color:${safeColor(t.color)}40;color:${safeColor(t.color)}">${esc(t.name)}</button>`
      ).join("")
    : '<span style="color:var(--faint);font-size:11px">No tags yet</span>';
  // "Send to Blender" only when the bridge has rendered at least once / Blender
  // is configured — otherwise the queue piles up with nothing reading it.
  const blendBtn = appCaps.blenderReady
    ? `<button class="batch-blend-btn" id="batchBlendBtn">⮞ Send to Blender</button>`
    : "";
  bar.innerHTML = `
    <span class="batch-count">${selection.size} selected</span>
    <div class="batch-sep"></div>
    <div class="batch-tags">${tags}</div>
    ${blendBtn}
    <button class="batch-coll-btn" id="batchCollBtn">+ Collection</button>
    <button class="batch-cat-btn" id="batchCatBtn">Move to category</button>
    <button class="batch-cat-btn" id="batchCatRemoveBtn">- Category</button>
    <button class="batch-cat-btn" id="batchAuthorBtn" title="Set the author on every selected asset">👤 Set author</button>
    <button class="batch-del-btn" id="batchDelBtn">Remove from Hangar</button>
    <button class="batch-clear" id="batchClearBtn">✕</button>`;

  bar.querySelectorAll(".batch-tag-btn").forEach(btn => {
    btn.onclick = async () => {
      const tag = btn.dataset.tag;
      await post("assets/batch/tag", { ids: [...selection], tag });
      toast(`Tagged ${selection.size} asset${selection.size > 1 ? "s" : ""} "${tag}"`, "success");
      refresh(); loadState();
    };
  });
  $("#batchCollBtn").onclick = async () => {
    const name = prompt("Add to collection:"); if (!name) return;
    await post("assets/batch/collection", { ids: [...selection], collection: name });
    toast(`Added ${selection.size} asset${selection.size > 1 ? "s" : ""} to "${name}"`, "success");
    refresh(); loadState();
  };
  $("#batchCatBtn").onclick = (e) => _openBatchCatMenu(true, e);
  $("#batchCatRemoveBtn").onclick = (e) => _openBatchCatMenu(false, e);
  $("#batchDelBtn").onclick = async () => {
    if (!confirm(`Remove ${selection.size} asset${selection.size > 1 ? "s" : ""} from Hangar? Files stay on disk.`)) return;
    await post("assets/batch/remove", { ids: [...selection] });
    toast(`Removed ${selection.size} asset${selection.size > 1 ? "s" : ""} from index`, "success");
    clearSelection(); refresh(); loadState();
  };
  $("#batchClearBtn").onclick = clearSelection;
  $("#batchAuthorBtn").onclick = async () => {
    const n = selection.size;
    const name = prompt(
      `Set author for ${n} asset${n > 1 ? "s" : ""} (empty clears it):`,
      state.filter.author || "");
    if (name === null) return;
    try {
      await post("assets/batch/author", { ids: [...selection], author: name.trim() });
    } catch (_) {
      toast("Couldn't update the author.", "error"); return;
    }
    toast(name.trim()
      ? `Author set to "${name.trim()}" on ${n} asset${n > 1 ? "s" : ""}`
      : `Author cleared on ${n} asset${n > 1 ? "s" : ""}`, "success");
    clearSelection(); refresh(); loadState();
  };
  const blend = $("#batchBlendBtn");
  if (blend) blend.onclick = async () => {
    blend.disabled = true; blend.textContent = "Sending…";
    let r; try { r = await post("assets/batch/send-blender", { ids: [...selection] }); }
    catch (_) { r = null; }
    blend.disabled = false; blend.textContent = "⮞ Send to Blender";
    if (r && r.ok) {
      const parts = [];
      if (r.model) parts.push(`${r.model} model${r.model > 1 ? "s" : ""}`);
      if (r.material) parts.push(`${r.material} material${r.material > 1 ? "s" : ""}`);
      if (r.hdri) parts.push(`${r.hdri} HDRI${r.hdri > 1 ? "s" : ""}`);
      toast(parts.length
        ? `Queued ${parts.join(", ")} for Blender.`
        : "Nothing sendable in the selection.", parts.length ? "success" : "error");
    } else {
      toast((r && r.error) || "Couldn't queue for Blender. Is the bridge connected?", "error");
    }
  };
}

function selectedAssets() {
  return [...selection]
    .map((id) => _currentAssets.find((a) => a.id === id) || currentAssets.find((a) => a.id === id))
    .filter(Boolean);
}

// Auto-filled category picker for the multi-select batch action. Instead of a
// blank prompt where you retype a name, this lists the existing categories to
// click: for "Add", every category that fits the selected assets' kinds (plus a
// New category… escape hatch); for "Remove", only the categories the selection
// is actually in. Anchored at (x, y) and dismissed like any context menu.
function showBatchCategoryMenu(add, x, y) {
  closeCtxMenu();
  const kinds = new Set(selectedAssets().map((a) => a.kind));
  let cats = (allCategories || []).filter((c) => !c.kind || !kinds.size || kinds.has(c.kind));
  if (!add) {
    // Remove mode: offer the categories the selection actually belongs to. Asset
    // rows only carry `.categories` in the grouped view, so also fold in the
    // category currently being browsed; if we still know nothing, fall back to
    // every applicable category rather than showing an empty menu.
    const inUse = new Set();
    for (const a of selectedAssets()) for (const cn of (a.categories || [])) inUse.add(cn);
    if (state.filter.category) inUse.add(state.filter.category);
    if (inUse.size) cats = cats.filter((c) => inUse.has(c.name));
  }
  const menu = document.createElement("div");
  menu.className = "ctx-menu";
  const title = document.createElement("div");
  title.className = "ctx-title";
  title.textContent = add ? `Move ${selection.size} to…` : `Remove ${selection.size} from…`;
  menu.appendChild(title);

  if (!cats.length) {
    const none = document.createElement("div");
    none.className = "ctx-empty";
    none.textContent = add ? "No categories yet — create one below"
                           : "Selection isn't in any category";
    menu.appendChild(none);
  }
  // Render the category TREE, not a flat list, so nested subcategories
  // (Furniture › Chairs › Office) appear indented under their parent and can be
  // picked directly. `cats` is the allowed set; walk the full parent→child tree
  // and emit the allowed ones in order, indented by their real depth.
  const allowedIds = new Set(cats.map((c) => c.id));
  const kids = new Map();
  for (const c of (allCategories || [])) {
    const p = c.parent_id || 0;
    (kids.get(p) || kids.set(p, []).get(p)).push(c);
  }
  for (const arr of kids.values())
    arr.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  (function walk(pid, depth) {
    for (const c of (kids.get(pid) || [])) {
      if (allowedIds.has(c.id)) {
        const item = document.createElement("button");
        item.className = "ctx-item" + (add ? "" : " ctx-danger");
        if (depth > 0) item.style.paddingLeft = `${9 + depth * 16}px`;
        item.innerHTML =
          `<span class="ctx-ico">${esc(c.icon || (depth > 0 ? "↳" : "📂"))}</span>` +
          `<span class="ctx-name">${esc(c.name)}</span>`;
        item.onclick = async (e) => {
          e.stopPropagation(); closeCtxMenu(); await batchCategoryApply(add, c.name);
        };
        menu.appendChild(item);
      }
      walk(c.id, depth + 1);
    }
  })(0, 0);
  if (add) {
    const sep = document.createElement("div"); sep.className = "ctx-sep"; menu.appendChild(sep);
    const mk = document.createElement("button");
    mk.className = "ctx-item";
    mk.innerHTML = `<span class="ctx-ico">＋</span><span class="ctx-name">New category…</span>`;
    mk.onclick = async (e) => {
      e.stopPropagation(); closeCtxMenu();
      const name = (prompt("New category name:") || "").trim();
      if (!name) return;
      const icon = prompt("Icon (emoji, optional — Cancel to skip):") || "";
      const kind = kinds.size === 1 ? [...kinds][0] : "";
      await post("categories", { name, icon, kind });
      await batchCategoryApply(true, name);
    };
    menu.appendChild(mk);
  }
  _mountCtxMenu(menu, x, y);
}

async function batchCategoryApply(add, name) {
  if (!name) return;
  await post("assets/batch/category", { ids: [...selection], category: name, add });
  toast(`${add ? "Moved" : "Removed"} ${selection.size} asset${selection.size > 1 ? "s" : ""} ${add ? "to" : "from"} "${name}"`, "success");
  refresh(); loadState();
}

// Anchor the picker just above a batch-bar button (the bar sits at the bottom,
// so _mountCtxMenu's clamp lifts the menu on-screen).
function _openBatchCatMenu(add, ev) {
  const r = ev.currentTarget.getBoundingClientRect();
  showBatchCategoryMenu(add, r.left, r.top - 6);
}

function clearSelection() {
  selection.clear();
  _lastSelectedIdx = -1;
  document.querySelectorAll(".card.is-selected").forEach(c => c.classList.remove("is-selected"));
  updateBatchBar();
}

function toggleSelect(id, card, idx) {
  if (selection.has(id)) {
    selection.delete(id);
    card.classList.remove("is-selected");
  } else {
    selection.add(id);
    card.classList.add("is-selected");
  }
  if (idx !== undefined) _lastSelectedIdx = idx;
  updateBatchBar();
}

function rangeSelect(toIdx) {
  // Select the whole display-order range between the anchor and the target —
  // this spans category/folder sections, picking up exactly what's visible
  // between the two clicks. Safe because _currentAssets is in DISPLAY order
  // (grouped views concatenate their sections into it), so the range matches
  // the on-screen layout rather than the flat API order.
  const lo = Math.min(_lastSelectedIdx, toIdx);
  const hi = Math.max(_lastSelectedIdx, toIdx);
  for (let j = lo; j <= hi; j++) {
    const a = _currentAssets[j];
    if (!a) continue;
    selection.add(a.id);
    const c = document.querySelector(`#grid .card[data-id="${a.id}"]`);
    if (c) c.classList.add("is-selected");
  }
  updateBatchBar();
}

// ---- 3D viewer ------------------------------------------------------------
const VIEWER_EXTS = new Set(['.glb', '.gltf', '.fbx']);
let _viewerMod = null;
async function getViewerMod() {
  if (!_viewerMod) _viewerMod = await import('/viewer.js');
  return _viewerMod;
}
function destroyViewerIfActive() {
  if (_viewerMod) _viewerMod.destroyViewer();
}

// ---- hover quick-preview --------------------------------------------------
// Dwell on a model card and a small auto-rotating 3D preview floats beside it.
// Uses a SEPARATE viewer module instance so it never clobbers the drawer's
// viewer (or its thumbnail snapshot). One popup at a time; torn down on leave.
let _hoverMod = null;
let _hoverTimer = null;
let _hoverEl = null;
let _hoverForId = null;
const HOVER_DELAY = 480;  // ms of dwell before the preview spins up

async function getHoverMod() {
  // A second dynamic import shares the cached module, so we reuse one renderer
  // for hover. The drawer viewer and hover viewer never run simultaneously in
  // practice (hover is cancelled the moment the drawer opens).
  if (!_hoverMod) _hoverMod = await import('/viewer.js');
  return _hoverMod;
}

function _closeHoverPreview() {
  if (_hoverTimer) { clearTimeout(_hoverTimer); _hoverTimer = null; }
  if (_hoverMod) _hoverMod.destroyViewer();
  if (_hoverEl) { _hoverEl.remove(); _hoverEl = null; }
  _hoverForId = null;
}

function _openHoverPreview(a, card) {
  // Don't fight the drawer or a drag/selection gesture.
  if (isDrawerOpen() || selection.size > 0 || _dragScrollDir
      || state.filter.organiseDisk || state.filter.duplicatePacks
      || state.filter.duplicates || state.filter.corrupt) return;
  _hoverForId = a.id;
  const pop = document.createElement("div");
  pop.className = "hover-preview";
  document.body.appendChild(pop);
  // Position to the card's right, flipping left near the viewport edge.
  const r = card.getBoundingClientRect();
  const W = 240, H = 240, gap = 10;
  let left = r.right + gap;
  if (left + W > window.innerWidth - 8) left = r.left - W - gap;
  let top = r.top + r.height / 2 - H / 2;
  top = Math.max(8, Math.min(top, window.innerHeight - H - 8));
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
  pop.style.width = `${W}px`;
  pop.style.height = `${H}px`;
  getHoverMod().then(mod => {
    // The user may have moved on before the module/import resolved.
    if (_hoverForId !== a.id || !_hoverEl) return;
    mod.startViewer(pop, a.id, a.ext, { autoRotate: true, noThumb: true });
  });
  _hoverEl = pop;
}

function bindHoverPreview(card, a) {
  if (!VIEWER_EXTS.has(a.ext)) return;  // only GLB/GLTF/FBX have a browser loader
  if (!card.classList.contains("card")) return;
  card.addEventListener("mouseenter", () => {
    if (_hoverTimer) clearTimeout(_hoverTimer);
    if (!document.body.contains(card)) return;
    _hoverTimer = setTimeout(() => _openHoverPreview(a, card), HOVER_DELAY);
  });
  card.addEventListener("mouseleave", _closeHoverPreview);
  // Any click/drag intent should drop the preview immediately.
  card.addEventListener("mousedown", _closeHoverPreview);
}

// ---- grid -----------------------------------------------------------------
let currentAssets = [];  // last fetched asset list for drawer prev/next
let drawerIdx = -1;      // position of the open drawer asset in currentAssets
let drawerAssetId = null; // id of the asset currently shown in the drawer
let _refreshSeq = 0;     // prevents slow old grid requests from repainting stale views

function loadSectionCollapsed() {
  try { return new Set(JSON.parse(localStorage.getItem("hangar_section_collapsed") || "[]")); }
  catch (_) { return new Set(); }
}
let sectionCollapsed = loadSectionCollapsed();
function persistSectionCollapsed() {
  try { localStorage.setItem("hangar_section_collapsed", JSON.stringify([...sectionCollapsed])); }
  catch (_) {}
}
function sectionIsCollapsed(key) {
  return sectionCollapsed.has(key);
}
function toggleSectionCollapsed(key) {
  if (sectionCollapsed.has(key)) sectionCollapsed.delete(key);
  else sectionCollapsed.add(key);
  persistSectionCollapsed();
}
function sectionCollapseButton(key, label) {
  const collapsed = sectionIsCollapsed(key);
  const btn = document.createElement("button");
  btn.className = "section-toggle";
  btn.type = "button";
  btn.title = collapsed ? `Expand ${label}` : `Collapse ${label}`;
  btn.textContent = collapsed ? "▸" : "▾";
  btn.onclick = (e) => {
    e.stopPropagation();
    toggleSectionCollapsed(key);
    refresh();
  };
  return btn;
}

function sectionBulkToolbar(sections) {
  const keys = sections.map((s) => s.key).filter(Boolean);
  if (!keys.length) return null;
  const bar = document.createElement("div");
  bar.className = "section-bulk-tools";
  const expanded = keys.some((key) => !sectionCollapsed.has(key));
  const collapsed = keys.some((key) => sectionCollapsed.has(key));

  const collapse = document.createElement("button");
  collapse.type = "button";
  collapse.className = "section-bulk-btn";
  collapse.textContent = "Collapse all";
  collapse.disabled = !expanded;
  collapse.onclick = () => {
    for (const key of keys) sectionCollapsed.add(key);
    persistSectionCollapsed();
    refresh();
  };

  const expand = document.createElement("button");
  expand.type = "button";
  expand.className = "section-bulk-btn";
  expand.textContent = "Expand all";
  expand.disabled = !collapsed;
  expand.onclick = () => {
    for (const key of keys) sectionCollapsed.delete(key);
    persistSectionCollapsed();
    refresh();
  };

  bar.appendChild(collapse);
  bar.appendChild(expand);
  return bar;
}

async function refresh() {
  const refreshSeq = ++_refreshSeq;
  // Nothing on screen yet (first load / coming from an empty view) → show
  // shimmering placeholder tiles instead of a blank pane while we fetch.
  if (!$("#grid").querySelector(".card")) renderGridSkeleton();
  renderModelFormatFilters(appCounts);
  const f = state.filter;
  // Duplicates view: every file that is byte-identical to at least one other
  // file, grouped by content. It's its own mode, so it overrides the
  // auto-groupings below.
  const dupes = f.duplicates;
  const dupPacks = f.duplicatePacks;
  const organise = f.organiseDisk;
  const noAuthor = f.noAuthor;   // standalone view: files with no Author set
  const linked = f.linked;       // standalone view: .blend files with linked textures
  const corrupt = f.corrupt;     // standalone view: damaged .blend files (health check)
  const _std = dupes || dupPacks || organise || noAuthor || linked || corrupt;   // any standalone view suppresses auto-grouping
  // Grouped view: "All assets" or a plain type selection (Models/Textures/…)
  // with no other filter splits the grid into category sections.
  const grouped = !_std && (!f.kind || TYPE_KINDS.includes(f.kind)) && !f.ext && !f.tag
    && !f.collection && !f.category && !f.folder && !f.favorite && !state.search
    && !f.missing && !f.missing_blend_textures && !f.subtype && !f.resolution;
  // Folder-grouped view: a library folder with no sub-filters groups by subfolder.
  const folderGrouped = !_std && !!f.folder && !f.kind && !f.ext && !f.tag
    && !f.collection && !f.category && !f.favorite && !state.search
    && !f.missing && !f.missing_blend_textures && !f.subtype && !f.resolution;
  const categoryFolderGrouped = !_std && !!f.category && !f.folder && !f.tag
    && !f.collection && !f.favorite && !state.search
    && !f.missing && !f.missing_blend_textures && !f.subtype && !f.resolution;

  const p = new URLSearchParams();
  if (f.kind) p.set("kind", f.kind);
  if (f.ext)  p.set("ext", f.ext);
  if (f.tag) p.set("tag", f.tag);
  if (f.collection) p.set("collection", f.collection);
  if (f.category) p.set("category", f.category);
  if (f.folder) p.set("folder", f.folder);
  if (f.favorite) p.set("favorite", "1");
  if (f.missing) p.set("missing", "1");
  if (f.missing_blend_textures) p.set("missing_blend_textures", "1");
  if (f.subtype) p.set("subtype", f.subtype);
  if (f.resolution) p.set("resolution", f.resolution);
  if (state.search) p.set("search", state.search);
  if (f.author) { p.set("author", f.author); p.set("limit", "2000"); }
  p.set("sort", state.sort);
  if (dupes) { p.set("duplicates", "1"); p.set("limit", "2000"); }
  if (noAuthor) { p.set("no_author", "1"); p.set("limit", "2000"); }
  if (linked) { p.set("linked", "1"); p.set("limit", "2000"); }
  if (corrupt) { p.set("corrupt", "1"); p.set("limit", "2000"); }
  // Collapse texture-map sets (diffuse+normal+roughness+…) into one tile each —
  // but NOT in the duplicates view, where every individual copy must show.
  if (!linked && !dupes && !corrupt) p.set("group", "set");
  if (grouped) { p.set("with_categories", "1"); p.set("limit", "2000"); }
  if (folderGrouped) { p.set("limit", "2000"); }
  if (categoryFolderGrouped) { p.set("limit", "2000"); }

  if (dupPacks) {
    const data = await api("duplicate-packs");
    renderDuplicatePacks(data.groups || [], data.hidden || 0);
    const total = (data.groups || []).length;
    await loadState();
    updateActiveLabel(total);
    updateClearBtn();
    updateDupBtn();
    updateDupPackBtn();
    updateNoAuthorBtn();
    updateLinkedBtn();
    updateHealthBtn();
    updateFacetStrip();
    recordViewAfterRefresh();
    return;
  }

  if (organise) {
    const target = encodeURIComponent(state.organiseTargetRoot || "D:\\Hangar");
    const fast = state.organiseSpaceDetails ? "0" : "1";
    const review = state.organiseReviewOnly ? "1" : "0";
    const planLimit = state.organiseReviewOnly ? 100000 : Math.max(500, Math.min(100000, state.organiseBatchSize || 500));
    renderOrganiseLoading(state.organiseTargetRoot || "D:\\Hangar");
    let data;
    try {
      data = await apiWithTimeout(`organise/plan?limit=${planLimit}&fast=${fast}&review=${review}&target=${target}`, 90000);
    } catch (e) {
      if (refreshSeq === _refreshSeq) renderOrganiseLoadError(e);
      return;
    }
    if (refreshSeq !== _refreshSeq) return;
    data.cleanup = { loading: true, summary: {}, items: [] };
    state.organiseTargetRoot = data.target_root || state.organiseTargetRoot || "D:\\Hangar";
    renderOrganisePlan(data);
    await loadState();
    updateActiveLabel(data.total || 0);
    updateClearBtn();
    updateDupBtn();
    updateDupPackBtn();
    updateOrganiseBtn();
    updateNoAuthorBtn();
    updateLinkedBtn();
    updateHealthBtn();
    updateFacetStrip();
    recordViewAfterRefresh();
    apiWithTimeout(`organise/cleanup-plan?limit=200&target=${target}`, 120000)
      .then((cleanup) => {
        if (refreshSeq !== _refreshSeq || !state.filter.organiseDisk) return;
        data.cleanup = cleanup;
        renderOrganisePlan(data);
      })
      .catch((e) => {
        if (refreshSeq !== _refreshSeq || !state.filter.organiseDisk) return;
        data.cleanup = { error: e && e.name === "AbortError" ? "Cleanup check is still taking longer than expected." : "Cleanup check failed.", summary: {}, items: [] };
        renderOrganisePlan(data);
      });
    return;
  }

  let data;
  try {
    data = await apiWithTimeout("assets?" + p.toString());
  } catch (e) {
    if (refreshSeq === _refreshSeq) renderGridLoadError(e);
    return;
  }
  if (refreshSeq !== _refreshSeq) return;
  recordThumbMtimes(data.assets);
  if (dupes) renderGroupedByContent(data.assets);
  else if (folderGrouped) renderGroupedByFolder(data.assets, f.folder);
  else if (categoryFolderGrouped) renderGroupedByFolder(data.assets, "", { parentOnly: true });
  // Author view: split by folder so one author's packs stay visually distinct.
  else if (f.author) renderGroupedByFolder(data.assets, "", { parentOnly: true });
  else if (grouped) renderGroupedGrid(data.assets, f.kind, data.total);
  else renderGrid(data.assets, data.total);
  // Grouped/special views cap at 2000 rows; say so instead of silently showing
  // a subset of a bigger total. Skip the virtualized flat view (_vAssets set):
  // it owns the grid's children and repaints them on scroll.
  if (!_vAssets.length && data.assets.length < (data.total || 0)) {
    const note = document.createElement("div");
    note.className = "grid-trunc-note";
    note.textContent = `Showing the first ${data.assets.length.toLocaleString()} of ` +
      `${(data.total || 0).toLocaleString()} assets — narrow the filter or search to see the rest.`;
    $("#grid").appendChild(note);
  }
  // Hide breadcrumbs when not in a folder-filtered view. Folder renderers own
  // the breadcrumb contents; don't hide the bar right after they create it.
  if (!folderGrouped) {
    const crumbBar = $("#folderBreadcrumb");
    if (crumbBar) crumbBar.classList.add("hidden");
  }
  const texBar = $("#texfixBar");
  if (texBar) texBar.classList.toggle(
    "hidden", !f.missing_blend_textures || !data.assets.length);
  updateTexfixBanner();   // async; shows the last-run receipt in this view
  // The renderers build _currentAssets in display order (grouped views reorder
  // by section); the drawer's prev/next must walk that same order, and the card
  // indices passed to openDrawer index into it.
  currentAssets = _currentAssets;
  await loadState();
  enqueueMissingThumbs(data.assets);   // fill in USD/Alembic tiles in the background
  updateActiveLabel(data.total);
  updateClearBtn();
  updateDupBtn();
  updateDupPackBtn();
  updateOrganiseBtn();
  updateNoAuthorBtn();
  updateLinkedBtn();
  updateHealthBtn();
  updateFacetStrip();
  recordViewAfterRefresh();
}

// Grid split into category sections (for a plain type view). Each category of
// the active kind becomes a labelled section; assets with no category land in
// "Uncategorized". Section headers are drop targets so you can drag cards in.
function renderGroupedGrid(assets, kind, total) {
  const grid = $("#grid"); const empty = $("#emptyState");
  _vAssets = []; _vRange = { start: -1, end: -1 };  // disable the virtual scroller
  _currentAssets = assets;
  grid.classList.remove("grouped");
  if (!assets.length) { renderGrid(assets, total); return; }
  empty.classList.add("hidden");
  grid.classList.add("grouped");
  bindGridDragScroll();   // scroll to off-screen categories while dragging a tile

  // "All assets" (no kind) groups by the four asset TYPES — one section each for
  // Models / Textures / HDRIs / Materials. A plain type view instead groups by
  // that type's categories, with Unclassified pinned to the top.
  const isAll = !kind;
  let sections;
  if (isAll) {
    sections = TYPE_KINDS
      .map((k) => ({
        cat: { name: KIND_LABELS[k], icon: "" }, typeKind: k,
        items: assets.filter((a) => a.kind === k),
      }))
      .filter((s) => s.items.length);
  } else {
    const cats = allCategories.filter((c) => (c.kind || "") === kind);
    const catNames = new Set(cats.map((c) => c.name));
    sections = cats.map((c) => ({
      cat: c, items: assets.filter((a) => (a.categories || []).includes(c.name)),
    }));
    const uncategorized = assets.filter(
      (a) => !(a.categories || []).some((n) => catNames.has(n)));
    if (uncategorized.length)
      sections.unshift({ cat: { name: "Unclassified", icon: "📂" }, items: uncategorized, uncat: true });
  }

  const ordered = [];   // assets in card-display order (section by section)
  const secOf = [];     // section key per ordered[] entry — shift-range stays within one
  let secKey = 0;
  const frag = document.createDocumentFragment();
  for (const s of sections) {
    s.key = s.typeKind
      ? `type:${s.typeKind}`
      : `cat:${kind || "all"}:${s.uncat ? "__uncat__" : s.cat.name}`;
    s.label = s.cat.name;
  }
  const tools = sectionBulkToolbar(sections);
  if (tools) frag.appendChild(tools);
  for (const s of sections) {
    // Empty named categories still render — as a labelled drop zone — so a tile
    // can be dragged into a category that has no assets yet. (Uncategorized is
    // only ever added when it has items, so it's never shown empty.)
    const section = document.createElement("div");
    const sectionKey = s.key;
    const collapsed = sectionIsCollapsed(sectionKey);
    section.className = "grid-section" + (s.items.length ? "" : " is-empty")
      + (s.typeKind ? " type-section" : "") + (collapsed ? " collapsed" : "");
    const head = document.createElement("div");
    head.className = "section-head" + (s.uncat ? " uncat" : "") + (s.typeKind ? " type-head" : "");
    const ico = s.typeKind
      ? `<span class="kind-dot" style="background:${KIND_COLORS[s.typeKind]}"></span>`
      : `<span class="section-ico">${esc(s.cat.icon || "")}</span>`;
    head.innerHTML =
      ico +
      `<span class="section-name">${esc(s.cat.name)}</span>` +
      `<span class="section-count">${s.items.length}</span>`;
    head.prepend(sectionCollapseButton(sectionKey, s.cat.name));
    // In "All assets", a type header drills into that type's category view.
    if (s.typeKind) {
      head.title = `Open ${s.cat.name}`;
      head.onclick = () => {
        resetFilter();
        state.filter.kind = s.typeKind;
        state.collapsed = new Set(TYPE_KINDS.filter((k) => k !== s.typeKind));
        persistCollapsed();
        refresh();
      };
    }
    section.appendChild(head);
    const sgrid = document.createElement("div");
    sgrid.className = "section-grid";
    if (!collapsed && s.items.length) {
      for (const a of s.items) {
        const di = ordered.length;
        ordered.push(a); secOf.push(secKey);
        const card = buildCard(a, di);
        // srcCat: only category sections carry a drag-from-category origin.
        card.dataset.srcCat = (s.uncat || s.typeKind) ? "" : s.cat.name;
        sgrid.appendChild(card);
      }
    } else if (!collapsed) {
      const hint = document.createElement("div");
      hint.className = "section-empty";
      hint.textContent = "Drag or right-click a tile here to add it";
      sgrid.appendChild(hint);
    }
    section.appendChild(sgrid);

    // Category sections are drop targets — dragging a tile onto another category
    // MOVES it (added to target, removed from origin). Type sections in the
    // All-assets view are just groupings, not drop targets.
    if (!s.typeKind) {
      const targetCat = s.uncat ? "" : s.cat.name;
      section.title = s.uncat
        ? "Drop a tile here to remove it from its category"
        : `Drop a tile here to move it into ${s.cat.name}`;
      section.addEventListener("dragover", (e) => {
        e.preventDefault(); e.dataTransfer.dropEffect = "move";
        section.classList.add("drop-over");
      });
      section.addEventListener("dragleave", (e) => {
        if (!section.contains(e.relatedTarget)) section.classList.remove("drop-over");
      });
      section.addEventListener("drop", async (e) => {
        e.preventDefault(); section.classList.remove("drop-over");
        const id = e.dataTransfer.getData("text/x-hangar-asset-id");
        const srcCat = e.dataTransfer.getData("text/x-hangar-src-cat") || "";
        if (!id || srcCat === targetCat) return;     // dropped back where it was
        if (targetCat) await post(`assets/${id}/category`, { category: targetCat, add: true });
        if (srcCat) await post(`assets/${id}/category`, { category: srcCat, add: false });
        toast(targetCat
          ? `Moved to ${s.cat.icon || ""} ${s.cat.name}`.trim()
          : "Removed from category", "success");
        refresh(); loadState();
      });
    }
    frag.appendChild(section);
    secKey++;
  }

  // Inline "new category" affordance — only in a per-type view (categories are
  // type-scoped; the All-assets view groups by type, not category).
  if (!isAll) {
    const adder = document.createElement("button");
    adder.className = "section-add";
    adder.innerHTML = `<span class="sa-plus">＋</span> New ${esc(KIND_LABELS[kind] || kind)} category`;
    adder.onclick = async () => { if (await promptNewCategory(kind)) refresh(); };
    frag.appendChild(adder);
  }

  _currentAssets = ordered;
  _displaySections = secOf;
  grid.replaceChildren(frag);
  grid.scrollTop = 0;
}

// Grouped view for a library folder: one section per immediate parent directory.
function renderGroupedByFolder(assets, libraryPath, opts = {}) {
  const grid = $("#grid"); const empty = $("#emptyState");
  _vAssets = []; _vRange = { start: -1, end: -1 };
  _currentAssets = assets;
  grid.classList.remove("grouped");
  if (!assets.length) { renderGrid(assets, 0); return; }
  empty.classList.add("hidden");
  grid.classList.add("grouped");
  bindGridDragScroll();

  const libRoot = (libraryPath || "").replace(/[\\/]+$/, "");

  // Group by full parent directory path; compute display label relative to root.
  const groups = new Map();  // fullParentPath → {label, items[], fullPath}
  for (const a of assets) {
    const parentDir = (a.path || "").replace(/[\\/][^\\/]+$/, "");
    let groupDir = parentDir;
    const parentOfParent = parentDir.replace(/[\\/][^\\/]+$/, "");
    if (parentOfParent && looksSelfNamedAssetFolder(baseName(parentDir), stemName(a.path || a.name || ""))) {
      groupDir = parentOfParent;
    }
    let label = groupDir;
    let subtitle = "";
    if (opts.parentOnly) {
      label = baseName(groupDir) || groupDir || "(root)";
      subtitle = groupDir;
    }
    if (libRoot && groupDir.toLowerCase().startsWith(libRoot.toLowerCase())) {
      label = groupDir.slice(libRoot.length).replace(/^[\\/]+/, "") || baseName(libRoot) || "(root)";
    }
    if (!groups.has(groupDir)) groups.set(groupDir, {
      label, subtitle, key: `folder:${groupDir}`, items: [], fullPath: groupDir
    });
    groups.get(groupDir).items.push(a);
  }

  const sections = [...groups.values()]
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));

  // Breadcrumbs above the grid when filtering by folder (or author with parent).
  const crumbBar = $("#folderBreadcrumb");
  if (crumbBar) {
    const crumbs = renderBreadcrumbs(libraryPath);
    crumbBar.innerHTML = "";
    if (crumbs.childNodes.length) {
      crumbBar.appendChild(crumbs);
      crumbBar.classList.remove("hidden");
    } else {
      crumbBar.classList.add("hidden");
    }
  }

  const ordered = [];
  const secOf = [];
  let secKey = 0;
  const frag = document.createDocumentFragment();
  const tools = sectionBulkToolbar(sections);
  if (tools) frag.appendChild(tools);
  for (const s of sections) {
    const section = document.createElement("div");
    const collapsed = sectionIsCollapsed(s.key);
    section.className = "grid-section" + (collapsed ? " collapsed" : "");
    const head = document.createElement("div");
    head.className = "section-head";
    // Build clickable path segments for the section label.
    const nameSpan = renderClickablePath(s.label, s.fullPath, libRoot);
    const ico = document.createElement("span");
    ico.className = "section-ico";
    ico.textContent = "📁";
    const count = document.createElement("span");
    count.className = "section-count";
    count.textContent = s.items.length;
    head.appendChild(ico);
    head.appendChild(nameSpan);
    if (s.subtitle) {
      const sub = renderClickablePath(s.subtitle, s.fullPath, "");
      sub.className = "section-subtitle";
      head.appendChild(sub);
    }
    head.appendChild(count);
    head.prepend(sectionCollapseButton(s.key, s.label));
    section.appendChild(head);
    const sgrid = document.createElement("div");
    sgrid.className = "section-grid";
    if (!collapsed) {
      for (const a of s.items) {
        const di = ordered.length;
        ordered.push(a); secOf.push(secKey);
        sgrid.appendChild(buildCard(a, di));
      }
    }
    section.appendChild(sgrid);
    frag.appendChild(section);
    secKey++;
  }

  _currentAssets = ordered;
  _displaySections = secOf;
  grid.replaceChildren(frag);
  grid.scrollTop = 0;
}

// Duplicates view: one section per identical file CONTENT (same content hash),
// each holding every byte-for-byte copy so you can compare and clean them up.
// Backend already limits the set to hashes shared by more than one file, so a
// renamed copy still groups with its original while two different files that
// merely share a name stay apart.
function renderGroupedByContent(assets) {
  const grid = $("#grid"); const empty = $("#emptyState");
  _vAssets = []; _vRange = { start: -1, end: -1 };
  _currentAssets = assets;
  grid.classList.remove("grouped");
  if (!assets.length) { renderGrid(assets, 0); return; }
  empty.classList.add("hidden");
  grid.classList.add("grouped");
  bindGridDragScroll();

  // Kind chips: narrow the duplicates view to just models / textures / etc.
  const dupCounts = {};
  for (const a of assets) dupCounts[a.kind] = (dupCounts[a.kind] || 0) + 1;
  const dk = state.filter.dupKind || "";
  const shown = dk ? assets.filter((a) => a.kind === dk) : assets;
  const chipBar = document.createElement("div");
  chipBar.className = "dup-kinds";
  for (const [key, label] of [["", "All"], ["model", "Models"],
                              ["texture", "Textures"], ["hdri", "HDRIs"],
                              ["material", "Materials"]]) {
    const n = key ? (dupCounts[key] || 0) : assets.length;
    if (key && !n) continue;
    const b = document.createElement("button");
    b.className = "facet-chip" + (dk === key ? " is-on" : "");
    b.textContent = `${label} (${n})`;
    b.onclick = () => { state.filter.dupKind = key; refresh(); };
    chipBar.appendChild(b);
  }

  const groups = new Map();  // content hash → {names, key, items[], size}
  for (const a of shown) {
    const key = a.content_hash || `id:${a.id}`;
    if (!groups.has(key)) {
      groups.set(key, { names: new Set(), key: `dup:${key}`, items: [], size: a.size || 0 });
    }
    const g = groups.get(key);
    g.names.add(`${a.name}${a.ext}`);
    g.items.push(a);
  }

  // Label each group with the distinct file names its copies go by; biggest
  // files first, since those are the ones worth cleaning up.
  const sections = [...groups.values()].map((g) => {
    const names = [...g.names];
    g.label = names.slice(0, 3).join("  ·  ")
      + (names.length > 3 ? `  (+${names.length - 3} more names)` : "");
    return g;
  }).sort((a, b) => (b.size - a.size)
    || a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));

  const ordered = [];
  const secOf = [];
  let secKey = 0;
  const frag = document.createDocumentFragment();
  frag.appendChild(chipBar);
  if (!shown.length) {
    const note = document.createElement("div");
    note.className = "dup-kinds-none";
    note.textContent = "No duplicates of this type.";
    frag.appendChild(note);
  }
  for (const s of sections) {
    const section = document.createElement("div");
    const collapsed = sectionIsCollapsed(s.key);
    section.className = "grid-section" + (collapsed ? " collapsed" : "");
    const head = document.createElement("div");
    head.className = "section-head";
    head.innerHTML =
      `<span class="section-ico">⧉</span>` +
      `<span class="section-name">${esc(s.label)}</span>` +
      `<span class="section-count">${s.items.length} × ${fmtSize(s.size)}</span>`;
    head.prepend(sectionCollapseButton(s.key, s.label));
    section.appendChild(head);
    const sgrid = document.createElement("div");
    sgrid.className = "section-grid";
    if (!collapsed) {
      for (const a of s.items) {
        const di = ordered.length;
        ordered.push(a); secOf.push(secKey);
        sgrid.appendChild(buildCard(a, di));
      }
    }
    section.appendChild(sgrid);
    frag.appendChild(section);
    secKey++;
  }

  _currentAssets = ordered;
  _displaySections = secOf;
  grid.replaceChildren(frag);
  grid.scrollTop = 0;
}

function renderDuplicatePacks(groups, hiddenCount) {
  const grid = $("#grid"); const empty = $("#emptyState");
  _vAssets = []; _vRange = { start: -1, end: -1 };
  _currentAssets = [];
  currentAssets = [];
  grid.classList.remove("grouped");
  grid.classList.add("grouped");
  empty.classList.add("hidden");
  const crumbBar = $("#folderBreadcrumb");
  if (crumbBar) crumbBar.classList.add("hidden");
  const texBar = $("#texfixBar");
  if (texBar) texBar.classList.add("hidden");

  if (!groups.length) {
    grid.replaceChildren();
    empty.classList.remove("hidden");
    empty.innerHTML = hiddenCount
      ? `<h2>Duplicate packs hidden</h2><p>The extra indexed copies are hidden from browsing. Use Restore hidden packs if you want them back.</p>`
      : `<h2>No duplicate packs found</h2><p>Hangar did not find the same model pack indexed from more than one top-level folder.</p>`;
    return;
  }

  const frag = document.createDocumentFragment();
  const tools = document.createElement("div");
  tools.className = "dup-pack-tools";
  const summary = document.createElement("span");
  summary.textContent = hiddenCount
    ? `${hiddenCount} indexed file${hiddenCount === 1 ? "" : "s"} currently hidden`
    : "Choose the root to keep visible. Files are not moved or deleted.";
  tools.appendChild(summary);
  const hideAll = document.createElement("button");
  hideAll.className = "facet-chip";
  hideAll.textContent = "Hide all safe extras";
  hideAll.title = "Hide non-preferred packs only when every file in that pack folder also exists in the preferred folder with the same path and size.";
  hideAll.onclick = async () => {
    const extra = groups.reduce((sum, g) => sum + Math.max(0, (g.duplicate_count || 0) - (g.hidden_count || 0)), 0);
    if (!confirm(`Hide all safe duplicate-pack extras?\n\nHangar will keep the preferred root visible and only hide a pack when every file in the extra folder is also in the kept folder with the same path and size. Files stay on disk.\n\nPossible indexed rows to hide: ${extra}`)) return;
    const r = await post("duplicate-packs/hide-all", {});
    const msg = `Hidden ${r.changed || 0} indexed file${(r.changed || 0) === 1 ? "" : "s"} across ${r.groups || 0} pack${(r.groups || 0) === 1 ? "" : "s"}.`
      + ((r.skipped || 0) ? ` ${r.skipped} indexed row${(r.skipped || 0) === 1 ? "" : "s"} skipped because the kept folder was not a complete match.` : "");
    toast(msg, "success");
    refresh(); loadState();
  };
  tools.appendChild(hideAll);
  if (hiddenCount) {
    const restore = document.createElement("button");
    restore.className = "facet-chip";
    restore.textContent = "Restore hidden packs";
    restore.onclick = async () => {
      const r = await post("duplicate-packs/restore", {});
      toast(`Restored ${r.changed || 0} indexed file${(r.changed || 0) === 1 ? "" : "s"}.`, "success");
      refresh(); loadState();
    };
    tools.appendChild(restore);
  }
  frag.appendChild(tools);

  for (const g of groups) {
    const section = document.createElement("div");
    const collapsed = sectionIsCollapsed(`dup-pack:${g.key}`);
    section.className = "grid-section dup-pack-section" + (collapsed ? " collapsed" : "");
    const head = document.createElement("div");
    head.className = "section-head";
    head.innerHTML =
      `<span class="section-ico">⧉</span>` +
      `<span class="section-name">${esc(g.logical_path || g.label)}</span>` +
      `<span class="section-count">${g.duplicate_count} extra</span>`;
    head.prepend(sectionCollapseButton(`dup-pack:${g.key}`, g.label || "duplicate pack"));
    section.appendChild(head);

    const body = document.createElement("div");
    body.className = "dup-pack-roots";
    if (!collapsed) {
      for (const root of g.roots || []) {
        const row = document.createElement("div");
        row.className = "dup-pack-root" + (root.preferred ? " preferred" : "") + (root.hidden ? " is-hidden" : "");
        const meta = [
          `${root.count} file${root.count === 1 ? "" : "s"}`,
          fmtSize(root.size || 0),
          (root.formats || []).join(", "),
          root.hidden ? `${root.hidden} hidden` : "",
        ].filter(Boolean).join(" · ");
        row.innerHTML =
          `<div class="dup-pack-main">` +
          `<div class="dup-pack-root-name">${esc(root.root)}${root.preferred ? " · preferred" : ""}</div>` +
          `<div class="dup-pack-folder">${esc(root.folder)}</div>` +
          `<div class="dup-pack-meta">${esc(meta)}</div>` +
          `</div>`;
        const actions = document.createElement("div");
        actions.className = "dup-pack-actions";
        const keep = document.createElement("button");
        keep.className = "rescan";
        keep.textContent = root.hidden ? "Show this root" : "Keep this root";
        keep.onclick = async () => {
          const r = await post("duplicate-packs/hide", { key: g.key, keep_root: root.root });
          const msg = `Updated ${r.changed || 0} indexed file${(r.changed || 0) === 1 ? "" : "s"}.`
            + ((r.skipped || 0) ? ` ${r.skipped} skipped because the kept folder was not a complete match.` : "");
          toast(msg, "success");
          refresh(); loadState();
        };
        actions.appendChild(keep);
        if (root.hidden) {
          const restore = document.createElement("button");
          restore.className = "rescan";
          restore.textContent = "Restore pack";
          restore.onclick = async () => {
            const r = await post("duplicate-packs/restore", { key: g.key });
            toast(`Restored ${r.changed || 0} indexed file${(r.changed || 0) === 1 ? "" : "s"}.`, "success");
            refresh(); loadState();
          };
          actions.appendChild(restore);
        }
        row.appendChild(actions);
        body.appendChild(row);
      }
    }
    section.appendChild(body);
    frag.appendChild(section);
  }

  grid.replaceChildren(frag);
  grid.scrollTop = 0;
}

let _organisePoll = null;
let _organiseCleanupPoll = null;
let _organisePlanData = null;
let _organiseLoadingTimer = null;

function stopOrganiseLoadingTimer() {
  if (_organiseLoadingTimer) clearInterval(_organiseLoadingTimer);
  _organiseLoadingTimer = null;
}

function organiseTaskSpec(st) {
  st = st || {};
  const copied = st.copied || 0;
  const limit = st.limit || 0;
  const elapsed = st.started_at ? (Date.now() / 1000 - st.started_at) : 0;
  const rate = elapsed > 2 && copied ? copied / elapsed : 0;
  const eta = rate && limit > copied ? `ETA ${fmtDuration((limit - copied) / rate)}` : "ETA estimating";
  return {
    label: "Organising disk",
    done: copied,
    total: limit || null,
    detail: `${copied}/${limit || "?"} items · ${fmtSize(st.bytes_copied || 0)} · ${eta}`,
    file: st.current_source || st.current_target || "",
  };
}

function organiseCleanupTaskSpec(st) {
  st = st || {};
  const deleted = st.deleted || 0;
  const attempted = st.attempted || deleted;
  const checked = st.checked || 0;
  const limit = st.limit || 0;
  const elapsed = st.started_at ? (Date.now() / 1000 - st.started_at) : 0;
  const rate = elapsed > 2 && deleted ? deleted / elapsed : 0;
  const eta = rate && limit > attempted ? `ETA ${fmtDuration((limit - attempted) / rate)}` : "ETA estimating";
  if (st.phase === "finalising") {
    return {
      label: "Finalising cleanup",
      done: deleted,
      total: limit || null,
      detail: `${deleted}/${limit || "?"} folders deleted`,
      file: "",
    };
  }
  if (st.phase === "checking") {
    return {
      label: "Checking old folders",
      done: checked,
      total: limit || null,
      detail: `${checked}/${limit || "?"} folders checked`,
      file: st.current_source || "",
    };
  }
  return {
    label: "Cleaning old folders",
    done: attempted,
    total: limit || null,
    detail: `${deleted}/${limit || "?"} folders · ${fmtSize(st.bytes_deleted || 0)} · ${eta}`,
    file: st.current_source || "",
  };
}

function applyOrganiseResultToPlan(plan, result) {
  state.organiseLastResult = result;
  state.organiseProgress = null;
  const copiedSources = new Set((result.results || []).filter((x) => x.result === "copied").map((x) => (x.source || "").toLowerCase()));
  const remainingItems = ((plan || {}).items || []).filter((item) => !copiedSources.has((item.source || "").toLowerCase()));
  const remainingMoves = remainingItems.filter((item) => (item.status || "move") === "move");
  const nextSummary = { ...((plan || {}).summary || {}) };
  nextSummary.move = remainingMoves.length;
  nextSummary.already_clean = (nextSummary.already_clean || 0) + (result.copied || 0);
  nextSummary.model_pack_moves = remainingMoves.filter((x) => (x.mode || "pack") === "pack").length;
  nextSummary.loose_file_moves = remainingMoves.filter((x) => x.mode === "file").length;
  nextSummary.bytes_to_organise = Math.max(0, (nextSummary.bytes_to_organise || 0) - (result.bytes_copied || 0));
  nextSummary.copy_stage_bytes = Math.max(0, (nextSummary.copy_stage_bytes || 0) - (result.bytes_copied || 0));
  renderOrganisePlan({
    ...(plan || {}),
    summary: nextSummary,
    organise_result: result,
    items: remainingItems,
  });
}

function startOrganiseCleanupPolling(plan) {
  _organisePlanData = plan || _organisePlanData;
  if (_organiseCleanupPoll) clearInterval(_organiseCleanupPoll);
  let cleanupPollFails = 0;
  _organiseCleanupPoll = setInterval(async () => {
    let st; try { st = await api("organise/cleanup-status"); } catch (_) { st = null; }
    if (!st || !st.ok) {
      // Stop after repeated failures — otherwise a dead server leaves this
      // interval spinning forever with the Tasks pill stuck on "running".
      if (++cleanupPollFails >= 5) {
        clearInterval(_organiseCleanupPoll); _organiseCleanupPoll = null;
        Tasks.done("organise-cleanup");
        toast("Lost contact with the cleanup job — reopen Organise disk to check it.", "error");
      }
      return;
    }
    cleanupPollFails = 0;
    state.organiseCleanupProgress = st;
    if (st.running) {
      Tasks.set("organise-cleanup", organiseCleanupTaskSpec(st));
      // Only repaint if the organise view is still on screen — this poller
      // outlives navigation, and renderOrganisePlan wipes the whole grid.
      if (state.filter.organiseDisk) renderOrganisePlan(_organisePlanData || {});
      return;
    }
    clearInterval(_organiseCleanupPoll); _organiseCleanupPoll = null;
    Tasks.done("organise-cleanup");
    state.organiseCleanupProgress = null;
    if (st.error) {
      if (state.filter.organiseDisk) renderOrganisePlan(_organisePlanData || {});
      toast(`Cleanup failed: ${st.error}`, "error");
      return;
    }
    if (st.result) {
      state.organiseLastCleanupResult = st.result;
      await refresh();
      const failedRows = (st.result.results || []).filter((x) => x.result === "failed");
      const skippedRows = (st.result.results || []).filter((x) => x.result === "skipped");
      const problem = failedRows[0] || skippedRows[0];
      const msg = problem
        ? `Deleted ${st.result.deleted || 0} old folder${(st.result.deleted || 0) === 1 ? "" : "s"}. ${problem.pack || baseName(problem.source)} did not delete: ${problem.reason || problem.status || "unknown reason"}.`
        : `Deleted ${st.result.deleted || 0} old folder${(st.result.deleted || 0) === 1 ? "" : "s"} and reclaimed ${fmtSize(st.result.bytes_deleted || 0)}. Removed ${st.result.index_deleted || 0} stale indexed row${(st.result.index_deleted || 0) === 1 ? "" : "s"}.`;
      toast(msg, (st.result.failed || st.result.skipped) ? "error" : "success");
      return;
    }
    if (state.filter.organiseDisk) renderOrganisePlan(_organisePlanData || {});
  }, 1000);
}

function startOrganisePolling(plan) {
  _organisePlanData = plan || _organisePlanData;
  if (_organisePoll) clearInterval(_organisePoll);
  let organisePollFails = 0;
  _organisePoll = setInterval(async () => {
    let st; try { st = await api("organise/status"); } catch (_) { st = null; }
    if (!st || !st.ok) {
      if (++organisePollFails >= 5) {
        clearInterval(_organisePoll); _organisePoll = null;
        Tasks.done("organise");
        toast("Lost contact with the organise job — reopen Organise disk to check it.", "error");
      }
      return;
    }
    organisePollFails = 0;
    state.organiseProgress = st;
    if (st.running) {
      Tasks.set("organise", organiseTaskSpec(st));
      if (state.filter.organiseDisk) renderOrganisePlan(_organisePlanData || {});
      return;
    }
    clearInterval(_organisePoll); _organisePoll = null;
    Tasks.done("organise");
    if (st.error) {
      state.organiseProgress = null;
      if (state.filter.organiseDisk) renderOrganisePlan(_organisePlanData || {});
      toast(`Organise failed: ${st.error}`, "error");
      return;
    }
    if (st.result) {
      state.organiseLastResult = st.result;
      state.organiseProgress = null;
      await refresh();
      loadState();
      toast(`Copied ${st.result.copied || 0} item${(st.result.copied || 0) === 1 ? "" : "s"}; ${st.result.updated_assets || 0} indexed row${(st.result.updated_assets || 0) === 1 ? "" : "s"} updated or retired.`, st.result.failed ? "error" : "success");
      return;
    }
    state.organiseProgress = null;
    if (state.filter.organiseDisk) renderOrganisePlan(_organisePlanData || {});
  }, 1000);
}

function renderOrganiseLoading(target) {
  stopOrganiseLoadingTimer();
  const grid = $("#grid"); const empty = $("#emptyState");
  _vAssets = []; _vRange = { start: -1, end: -1 };
  _currentAssets = [];
  currentAssets = [];
  grid.classList.remove("grouped");
  grid.classList.add("grouped");
  empty.classList.add("hidden");
  const crumbBar = $("#folderBreadcrumb");
  if (crumbBar) crumbBar.classList.add("hidden");
  const texBar = $("#texfixBar");
  if (texBar) texBar.classList.add("hidden");
  const panel = document.createElement("div");
  panel.className = "organise-result organise-running";
  const started = Date.now();
  const stages = [
    "Reading the asset index",
    "Grouping model folders and loose files",
    "Checking clean-library destinations",
    "Separating copyable items from review items",
    "Preparing cleanup counts",
  ];
  panel.innerHTML =
    `<div class="organise-result-title">Planning clean library</div>` +
    `<div class="organise-result-meta"><span id="organisePlanningElapsed">Reading the model index for ${esc(target || "D:\\Hangar")}... 0s</span></div>` +
    `<div class="organise-progress-bar organise-indeterminate"><span></span></div>`;
  grid.replaceChildren(panel);
  grid.scrollTop = 0;
  _organiseLoadingTimer = setInterval(() => {
    const el = $("#organisePlanningElapsed");
    if (!el) { stopOrganiseLoadingTimer(); return; }
    const seconds = Math.floor((Date.now() - started) / 1000);
    const stage = stages[Math.min(stages.length - 1, Math.floor(seconds / 3) % stages.length)];
    el.textContent = `${stage} for ${target || "D:\\Hangar"}... ${seconds}s`;
  }, 1000);
}

function renderOrganiseLoadError(err) {
  stopOrganiseLoadingTimer();
  const grid = $("#grid"); const empty = $("#emptyState");
  _vAssets = []; _vRange = { start: -1, end: -1 };
  _currentAssets = [];
  currentAssets = [];
  grid.classList.remove("grouped");
  empty.classList.add("hidden");
  const timedOut = err && err.name === "AbortError";
  const panel = document.createElement("div");
  panel.className = "organise-result";
  panel.innerHTML =
    `<div class="organise-result-title">${timedOut ? "Organise Disk is still planning" : "Organise Disk could not load"}</div>` +
    `<div class="organise-result-meta">${timedOut ? "The library check is taking longer than expected after recent disk changes." : "The plan request did not finish cleanly."}</div>` +
    `<button id="organiseRetryPlan" class="rescan organise-primary">Retry</button>`;
  grid.replaceChildren(panel);
  const btn = $("#organiseRetryPlan");
  if (btn) btn.onclick = () => refresh();
}

function renderOrganisePlan(data) {
  stopOrganiseLoadingTimer();
  const grid = $("#grid"); const empty = $("#emptyState");
  _vAssets = []; _vRange = { start: -1, end: -1 };
  _currentAssets = [];
  currentAssets = [];
  grid.classList.remove("grouped");
  grid.classList.add("grouped");
  empty.classList.add("hidden");
  const crumbBar = $("#folderBreadcrumb");
  if (crumbBar) crumbBar.classList.add("hidden");
  const texBar = $("#texfixBar");
  if (texBar) texBar.classList.add("hidden");

  const items = (data.items || []).filter((x) => (x.status || "move") !== "already_clean");
  const s = data.summary || {};
  const reviewItems = items.filter((x) => ["collision", "target_exists"].includes(x.status || ""));
  const moveCount = s.move || 0;
  const packMoves = s.model_pack_moves || 0;
  const looseMoves = s.loose_file_moves || 0;
  const reviewCount = (s.collision || 0) + (s.target_exists || 0);
  const visibleReviewCount = reviewCount || reviewItems.length;
  const reviewOnly = !!data.review_only;
  const cleanup = data.cleanup || {};
  const cleanupSummary = cleanup.summary || {};
  const cleanupProgress = state.organiseCleanupProgress;
  const spaceKnown = Object.prototype.hasOwnProperty.call(s, "target_free");
  const frag = document.createDocumentFragment();
  const tools = document.createElement("div");
  tools.className = "organise-tools";
  tools.innerHTML =
    `<label class="organise-target">Target root ` +
    `<input id="organiseTargetRoot" class="organise-root-input" value="${esc(data.target_root || state.organiseTargetRoot || "D:\\Hangar")}"></label>` +
    `<button id="organiseTargetBrowse" class="rescan" title="Choose the folder where Hangar should plan the clean library">Browse</button>` +
    `<button id="organiseTargetApply" class="rescan" title="Recalculate the plan for this target root">Apply</button>` +
    `<button id="organiseCopyVerified" class="rescan organise-primary" ${state.organiseProgress?.running ? "disabled" : ""} title="Copy the next verified folders and loose files into the clean Hangar library. Old source files are kept.">${state.organiseProgress?.running ? "Copying..." : "Copy into Hangar"}</button>` +
    `<button id="organiseSpaceDetails" class="rescan" title="Toggle slower accurate disk-space figures for this plan">${state.organiseSpaceDetails ? "Fast preview" : "Calculate space"}</button>` +
    (visibleReviewCount ? `<button id="organiseReviewOnly" class="rescan${reviewOnly ? " active" : ""}" title="Show only the items that need a decision">${reviewOnly ? "Show normal plan" : "Show all review items"}</button>` : "") +
    `<label class="organise-batch">Batch ` +
    `<select id="organiseBatchSize" class="organise-batch-select">` +
    `${[100, 500, 1000, 5000, 10000, 100000].map((v) => `<option value="${v}"${v === state.organiseBatchSize ? " selected" : ""}>${v.toLocaleString()}</option>`).join("")}` +
    `</select></label>` +
    (spaceKnown ? `<span>${fmtSize(s.target_free || 0)} free</span>` : `<span title="Fast preview skips slower disk-space scanning">fast preview</span>`) +
    (s.bytes_to_organise ? `<span>${fmtSize(s.bytes_to_organise || 0)} to organise</span>` : "") +
    (s.potential_duplicate_savings ? `<span title="Estimated space in duplicate pack folders that look safe to remove later after review. Nothing is deleted by this plan.">${fmtSize(s.potential_duplicate_savings || 0)} duplicate estimate</span>` : "") +
    (cleanupSummary.ready ? `<span title="Old copied source folders verified safe to remove">${fmtSize(cleanupSummary.bytes_ready || 0)} reclaimable</span>` : "") +
    `<span>${moveCount || 0} to copy</span>` +
    ((packMoves || looseMoves) ? `<span>${packMoves || 0} packs · ${looseMoves || 0} loose files</span>` : "") +
    `<span>${s.already_clean || 0} already clean</span>` +
    `<span>${visibleReviewCount || 0} need review</span>`;
  frag.appendChild(tools);
  if (!moveCount && visibleReviewCount) {
    const panel = document.createElement("div");
    panel.className = "organise-result organise-warning";
    const shown = reviewOnly
      ? ` Showing all ${reviewItems.length} review item${reviewItems.length === 1 ? "" : "s"}.`
      : reviewItems.length && reviewItems.length < visibleReviewCount
      ? ` Showing ${reviewItems.length} in this preview.`
      : "";
    panel.innerHTML =
      `<div class="organise-result-title">No files are ready to copy</div>` +
      `<div class="organise-result-meta">${visibleReviewCount} item${visibleReviewCount === 1 ? "" : "s"} need review because Hangar found an existing destination or two sources mapping to the same clean folder.${shown}</div>`;
    frag.appendChild(panel);
  }
  const lastResult = data.organise_result || state.organiseLastResult;
  if (lastResult) {
    const copiedRows = (lastResult.results || []).filter((x) => x.result === "copied");
    const panel = document.createElement("div");
    panel.className = "organise-result";
    const targets = copiedRows.slice(0, 5).map((x) =>
      `<div class="organise-result-path"><span>${esc(x.pack || baseName(x.target))}</span><code>${esc(x.target || "")}</code></div>`
    ).join("");
    panel.innerHTML =
      `<button class="organise-dismiss" id="organiseDismissCopy" title="Hide this result">×</button>` +
      `<div class="organise-result-title">Last copy: ${lastResult.copied || 0} item${(lastResult.copied || 0) === 1 ? "" : "s"} copied</div>` +
      `<div class="organise-result-meta">` +
      `${lastResult.updated_assets || 0} indexed row${(lastResult.updated_assets || 0) === 1 ? "" : "s"} updated or retired` +
      ` · ${fmtSize(lastResult.bytes_copied || 0)} copied` +
      ` · ${lastResult.failed || 0} failed` +
      ` · ${lastResult.skipped || 0} skipped</div>` +
      (targets ? `<div class="organise-result-list">${targets}</div>` : "");
    frag.appendChild(panel);
  }
  const lastCleanup = data.cleanup_result || state.organiseLastCleanupResult;
  if (lastCleanup) {
    const failedRows = (lastCleanup.results || []).filter((x) => x.result === "failed");
    const skippedRows = (lastCleanup.results || []).filter((x) => x.result === "skipped");
    const problemRows = [...failedRows, ...skippedRows].slice(0, 6);
    const problems = problemRows.map((x) =>
      `<div class="organise-result-path"><span>${esc(x.pack || baseName(x.source))}</span><code>${esc(x.reason || x.status || x.source || "")}</code></div>`
    ).join("");
    const panel = document.createElement("div");
    panel.className = `organise-result organise-cleanup${(lastCleanup.failed || lastCleanup.skipped) ? " organise-warning" : ""}`;
    panel.innerHTML =
      `<button class="organise-dismiss" id="organiseDismissCleanup" title="Hide this result">×</button>` +
      `<div class="organise-result-title">Last cleanup: ${lastCleanup.deleted || 0} old folder${(lastCleanup.deleted || 0) === 1 ? "" : "s"} deleted</div>` +
      `<div class="organise-result-meta">` +
      `${fmtSize(lastCleanup.bytes_deleted || 0)} reclaimed` +
      ` - ${lastCleanup.index_deleted || 0} stale indexed row${(lastCleanup.index_deleted || 0) === 1 ? "" : "s"} removed` +
      ` - ${lastCleanup.failed || 0} failed` +
      ` - ${lastCleanup.skipped || 0} skipped</div>` +
      (problems ? `<div class="organise-result-list">${problems}</div>` : "");
    frag.appendChild(panel);
  }
  const progress = state.organiseProgress;
  if (progress && progress.running) {
    const elapsed = progress.started_at ? (Date.now() / 1000 - progress.started_at) : 0;
    const copied = progress.copied || 0;
    const limit = progress.limit || 0;
    const rate = elapsed > 2 && copied ? copied / elapsed : 0;
    const eta = rate && limit > copied ? fmtDuration((limit - copied) / rate) : "estimating";
    const pct = limit ? Math.max(0, Math.min(100, Math.round(copied / limit * 100))) : 0;
    const panel = document.createElement("div");
    panel.className = "organise-result organise-running";
    panel.innerHTML =
      `<div class="organise-result-title">Copying into Hangar: ${copied}/${limit || "?"}</div>` +
      `<div class="organise-result-meta">` +
      `${fmtSize(progress.bytes_copied || 0)} copied` +
      ` · ${progress.updated_assets || 0} indexed rows updated` +
      ` · ${progress.skipped || 0} skipped` +
      ` · ${progress.failed || 0} failed` +
      ` · elapsed ${fmtDuration(elapsed)} · ETA ${eta}</div>` +
      `<div class="organise-progress-bar"><span style="width:${pct}%"></span></div>` +
      (progress.current_pack ? `<div class="organise-result-path"><span>${esc(progress.current_pack)}</span><code>${esc(progress.current_target || progress.current_source || "")}</code></div>` : "");
    frag.appendChild(panel);
  }
  if (cleanup.loading || cleanup.error) {
    const panel = document.createElement("div");
    panel.className = "organise-result organise-cleanup";
    panel.innerHTML =
      `<div class="organise-result-title">${cleanup.loading ? "Checking old copied folders" : "Cleanup check delayed"}</div>` +
      `<div class="organise-result-meta">${esc(cleanup.error || "Hangar is checking which old source folders are safe to remove. You can still review/copy the main plan while this finishes.")}</div>`;
    frag.appendChild(panel);
  }
  if ((cleanupSummary.ready || cleanupSummary.blocked)) {
    const panel = document.createElement("div");
    panel.className = "organise-result organise-cleanup";
    const readyRows = (cleanup.items || []).filter((x) => x.status === "ready");
    const indexedRows = readyRows.reduce((sum, x) => sum + (x.indexed || 0), 0);
    const readyList = readyRows.slice(0, 6).map((x) =>
      `<div class="organise-result-path"><span>${esc(x.pack || baseName(x.source))}</span><code>${esc(x.source || "")}</code></div>`
    ).join("");
    const blockedNote = cleanupSummary.blocked
      ? ` · ${cleanupSummary.blocked} blocked until the clean copy fully matches`
      : "";
    panel.innerHTML =
      `<div class="organise-result-title">Old copied folders ready for cleanup</div>` +
      `<div class="organise-result-meta">` +
      `${cleanupSummary.ready || 0} verified folder${(cleanupSummary.ready || 0) === 1 ? "" : "s"} can be removed` +
      ` · ${fmtSize(cleanupSummary.bytes_ready || 0)} reclaimable` +
      (indexedRows ? ` · ${indexedRows} stale indexed row${indexedRows === 1 ? "" : "s"} will be removed` : "") +
      (cleanupSummary.gone ? ` · ${cleanupSummary.gone} already gone` : "") +
      blockedNote +
      `</div>` +
      (readyList ? `<div class="organise-result-list">${readyList}</div>` : "") +
      (readyRows.length ? `<button id="organiseCleanupApply" class="rescan organise-danger" ${cleanupProgress?.running ? "disabled" : ""} title="Delete old source folders only after Hangar re-checks that the clean copy contains every file">${cleanupProgress?.running ? "Deleting..." : "Delete old verified folders"}</button>` : "");
    frag.appendChild(panel);
  }
  if (cleanupProgress && cleanupProgress.running) {
    const elapsed = cleanupProgress.started_at ? (Date.now() / 1000 - cleanupProgress.started_at) : 0;
    const deleted = cleanupProgress.deleted || 0;
    const attempted = cleanupProgress.attempted || deleted;
    const checked = cleanupProgress.checked || 0;
    const limit = cleanupProgress.limit || 0;
    const rate = elapsed > 2 && deleted ? deleted / elapsed : 0;
    const eta = rate && limit > attempted ? fmtDuration((limit - attempted) / rate) : "estimating";
    const isChecking = cleanupProgress.phase === "checking";
    const isFinalising = cleanupProgress.phase === "finalising";
    const done = isChecking ? checked : attempted;
    const pct = limit ? Math.max(0, Math.min(100, Math.round(done / limit * 100))) : 0;
    const panel = document.createElement("div");
    panel.className = "organise-result organise-cleanup organise-running";
    const title = isChecking ? "Checking old folders" : isFinalising ? "Finalising cleanup" : "Deleting old verified folders";
    panel.innerHTML =
      `<div class="organise-result-title">${title}: ${done}/${limit || "?"}</div>` +
      `<div class="organise-result-meta">` +
      `${fmtSize(cleanupProgress.bytes_deleted || 0)} reclaimed` +
      ` · ${cleanupProgress.index_deleted || 0} stale indexed rows removed` +
      ` · ${cleanupProgress.skipped || 0} skipped` +
      ` · ${cleanupProgress.failed || 0} failed` +
      ` · elapsed ${fmtDuration(elapsed)} · ETA ${eta}</div>` +
      `<div class="organise-progress-bar"><span style="width:${pct}%"></span></div>` +
      (cleanupProgress.current_pack ? `<div class="organise-result-path"><span>${esc(cleanupProgress.current_pack)}</span><code>${esc(cleanupProgress.current_source || "")}</code></div>` : "");
    frag.appendChild(panel);
  }
  if (!items.length) {
    const panel = document.createElement("div");
    panel.className = "organise-result";
    panel.innerHTML =
      `<div class="organise-result-title">No items waiting to copy or review</div>` +
      `<div class="organise-result-meta">Everything currently shown in this plan is already in the clean library layout.</div>`;
    frag.appendChild(panel);
  }
  const applyTarget = () => {
    const input = tools.querySelector("#organiseTargetRoot");
    const next = (input && input.value.trim()) || "D:\\Hangar";
    state.organiseTargetRoot = next;
    localStorage.setItem("hangar_organise_target_root", next);
    state.organiseLastResult = null;
    refresh();
  };
  tools.querySelector("#organiseTargetApply").onclick = applyTarget;
  tools.querySelector("#organiseSpaceDetails").onclick = () => {
    state.organiseSpaceDetails = !state.organiseSpaceDetails;
    localStorage.setItem("hangar_organise_space_details", state.organiseSpaceDetails ? "1" : "0");
    refresh();
  };
  const reviewOnlyBtn = tools.querySelector("#organiseReviewOnly");
  if (reviewOnlyBtn) reviewOnlyBtn.onclick = () => {
    state.organiseReviewOnly = !state.organiseReviewOnly;
    localStorage.setItem("hangar_organise_review_only", state.organiseReviewOnly ? "1" : "0");
    refresh();
  };
  tools.querySelector("#organiseBatchSize").onchange = (e) => {
    state.organiseBatchSize = parseInt(e.target.value || "100", 10) || 100;
    localStorage.setItem("hangar_organise_batch_size", String(state.organiseBatchSize));
    refresh();
  };
  tools.querySelector("#organiseTargetRoot").addEventListener("keydown", (e) => {
    if (e.key === "Enter") applyTarget();
  });
  tools.querySelector("#organiseTargetBrowse").onclick = async () => {
    const p = await chooseFolder();
    if (!p) return;
    const input = tools.querySelector("#organiseTargetRoot");
    if (input) input.value = p;
    applyTarget();
  };
  tools.querySelector("#organiseCopyVerified").onclick = async (e) => {
    const btn = e.currentTarget;
    const input = tools.querySelector("#organiseTargetRoot");
    const target = (input && input.value.trim()) || state.organiseTargetRoot || "D:\\Hangar";
    const batch = Math.max(1, Math.min(100000, parseInt(tools.querySelector("#organiseBatchSize")?.value || state.organiseBatchSize || "100", 10) || 100));
    const n = moveCount || 0;
    if (!n) {
      toast("There are no planned items ready to copy.", "success");
      return;
    }
    if (!confirm(`Copy the next ${Math.min(batch, n)} verified item${Math.min(batch, n) === 1 ? "" : "s"} into:\n${target}\n\nHangar will verify each copy and update its index. Old source folders and files stay on disk.`)) return;
    btn.disabled = true;
    btn.textContent = "Starting...";
    let r;
    try {
      r = await post("organise/apply", { target, limit: batch });
    } catch (err) {
      btn.disabled = false;
      btn.textContent = "Copy into Hangar";
      toast("Organise failed before it could start.", "error");
      return;
    }
    if (!r || r.error) {
      btn.disabled = false;
      btn.textContent = "Copy into Hangar";
      toast((r && r.error) || "Organise failed.", "error");
      return;
    }
    state.organiseTargetRoot = target;
    localStorage.setItem("hangar_organise_target_root", state.organiseTargetRoot);
    state.organiseProgress = (r && r.status) || { running: true, limit: batch, copied: 0, skipped: 0, failed: 0, bytes_copied: 0 };
    renderOrganisePlan(data);
    Tasks.set("organise", organiseTaskSpec(state.organiseProgress));
    startOrganisePolling(data);
    toast(`Organising ${Math.min(batch, n)} item${Math.min(batch, n) === 1 ? "" : "s"} in the background.`, "success");
  };
  const byCat = new Map();
  for (const item of items) {
    const key = item.category || "Uncategorised";
    if (!byCat.has(key)) byCat.set(key, []);
    byCat.get(key).push(item);
  }
  const sections = [...byCat.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, { sensitivity: "base" }));
  for (const [cat, rows] of sections) {
    const section = document.createElement("div");
    const key = `organise:${cat}`;
    const collapsed = sectionIsCollapsed(key);
    section.className = "grid-section organise-section" + (collapsed ? " collapsed" : "");
    const head = document.createElement("div");
    head.className = "section-head";
    head.innerHTML =
      `<span class="section-ico">📁</span>` +
      `<span class="section-name">${esc(cat)}</span>` +
      `<span class="section-count">${rows.length}</span>`;
    head.prepend(sectionCollapseButton(key, cat));
    section.appendChild(head);
    const body = document.createElement("div");
    body.className = "organise-rows";
    if (!collapsed) {
      for (const item of rows) {
        const row = document.createElement("div");
        row.className = `organise-row status-${esc(item.status || "move")}`;
        row.dataset.source = item.source || "";
        row.dataset.target = item.target || "";
        row.dataset.pack = item.pack || baseName(item.source);
        const meta = [
          item.subcategory || "",
          item.author || "Unknown",
          `${item.count || 0} file${(item.count || 0) === 1 ? "" : "s"}`,
          fmtSize(item.disk_size || item.size || 0),
          (item.formats || []).join(", "),
          item.status === "already_clean" ? "already clean" : item.status === "collision" ? "needs review: same clean path" : item.status === "target_exists" ? "needs review: target exists" : "planned",
        ].filter(Boolean).join(" · ");
        const needsReview = ["collision", "target_exists"].includes(item.status || "");
        row.innerHTML =
          `<div class="organise-pack">${esc(item.pack || baseName(item.source))}</div>` +
          `<div class="organise-meta">${esc(meta)}</div>` +
          `<div class="organise-path"><span>From</span><code>${esc(item.source)}</code></div>` +
          `<div class="organise-path"><span>To</span><code>${esc(item.target)}</code></div>` +
          (needsReview
            ? `<div class="organise-review-actions">` +
              `<button class="rescan organise-open-source" title="Open the old source folder">Open source</button>` +
              `<button class="rescan organise-open-target" title="Open the clean Hangar folder">Open clean copy</button>` +
              `<button class="rescan organise-copy-missing" title="Copy files that exist in source but are missing from the clean copy. Existing files are not overwritten.">Copy missing files</button>` +
              `<button class="rescan organise-primary organise-keep-target" title="Hide the old source from Hangar's index. Files are not deleted.">Keep clean copy</button>` +
              `</div>`
            : "");
        body.appendChild(row);
      }
    }
    section.appendChild(body);
    frag.appendChild(section);
  }
  grid.replaceChildren(frag);
  const dismissCopy = grid.querySelector("#organiseDismissCopy");
  if (dismissCopy) dismissCopy.onclick = () => {
    state.organiseLastResult = null;
    data.organise_result = null;
    renderOrganisePlan(data);
  };
  const dismissCleanup = grid.querySelector("#organiseDismissCleanup");
  if (dismissCleanup) dismissCleanup.onclick = () => {
    state.organiseLastCleanupResult = null;
    data.cleanup_result = null;
    renderOrganisePlan(data);
  };
  grid.querySelectorAll(".organise-open-source").forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      const row = btn.closest(".organise-row");
      const r = await post("organise/reveal", { path: row?.dataset.source || "" });
      if (!r || !r.ok) toast((r && r.error) || "Couldn't open the source folder.", "error");
    };
  });
  grid.querySelectorAll(".organise-open-target").forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      const row = btn.closest(".organise-row");
      const r = await post("organise/reveal", { path: row?.dataset.target || "" });
      if (!r || !r.ok) toast((r && r.error) || "Couldn't open the clean folder.", "error");
    };
  });
  grid.querySelectorAll(".organise-copy-missing").forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      const row = btn.closest(".organise-row");
      const source = row?.dataset.source || "";
      const target = row?.dataset.target || "";
      const pack = row?.dataset.pack || baseName(source);
      if (!confirm(`Copy missing files into the clean Hangar folder for:\n${pack}\n\nHangar will only copy files that are absent from the clean copy. Existing files will not be overwritten.\n\nSource:\n${source}\n\nClean copy:\n${target}`)) return;
      btn.disabled = true;
      btn.textContent = "Copying...";
      const r = await post("organise/review/copy-missing", { source, target });
      if (!r || !r.ok) {
        btn.disabled = false;
        btn.textContent = "Copy missing files";
        toast((r && r.error) || "Couldn't copy the missing files.", "error");
        return;
      }
      state.organiseLastResult = null;
      toast(`Copied ${r.copied || 0} missing file${(r.copied || 0) === 1 ? "" : "s"}; ${r.hidden || 0} old indexed row${(r.hidden || 0) === 1 ? "" : "s"} hidden.`, "success");
      refresh();
    };
  });
  grid.querySelectorAll(".organise-keep-target").forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      const row = btn.closest(".organise-row");
      const source = row?.dataset.source || "";
      const target = row?.dataset.target || "";
      const pack = row?.dataset.pack || baseName(source);
      if (!confirm(`Keep the clean Hangar copy for:\n${pack}\n\nThis hides the old source from Hangar's index only. It does not delete files from disk.\n\nOld source:\n${source}\n\nClean copy:\n${target}`)) return;
      btn.disabled = true;
      btn.textContent = "Keeping...";
      const r = await post("organise/review/keep-target", { source, target });
      if (!r || !r.ok) {
        btn.disabled = false;
        btn.textContent = "Keep clean copy";
        toast((r && r.error) || "Couldn't apply that review decision.", "error");
        return;
      }
      state.organiseLastResult = null;
      toast(`Kept clean copy; ${r.hidden || 0} old indexed row${(r.hidden || 0) === 1 ? "" : "s"} hidden.`, "success");
      refresh();
    };
  });
  const cleanupBtn = grid.querySelector("#organiseCleanupApply");
  if (cleanupBtn) cleanupBtn.onclick = async () => {
    const target = state.organiseTargetRoot || "D:\\Hangar";
    const batch = Math.max(1, Math.min(100000, parseInt(tools.querySelector("#organiseBatchSize")?.value || state.organiseBatchSize || "100", 10) || 100));
    const ready = cleanupSummary.ready || 0;
    const n = Math.min(batch, ready);
    if (!ready) {
      toast("There are no old verified folders ready to remove.", "success");
      return;
    }
    if (!confirm(`Delete ${n} old verified source folder${n === 1 ? "" : "s"}?\n\nHangar will re-check each folder first. It only deletes an old folder when the clean copy still contains every file with the same path and size.\n\nAny stale indexed rows from those old folders will be removed too.\n\nExpected space reclaimed: ${fmtSize(cleanupSummary.bytes_ready || 0)}\n\nThis deletes files from disk.`)) return;
    cleanupBtn.disabled = true;
    cleanupBtn.textContent = "Deleting...";
    state.organiseLastCleanupResult = null;
    let r;
    try {
      r = await post("organise/cleanup-apply", { target, limit: batch });
    } catch (_) {
      toast("Cleanup failed before it could start.", "error");
      cleanupBtn.disabled = false;
      cleanupBtn.textContent = "Delete old verified folders";
      return;
    }
    if (!r || !r.ok) {
      toast((r && r.error) || "Cleanup failed.", "error");
      cleanupBtn.disabled = false;
      cleanupBtn.textContent = "Delete old verified folders";
      return;
    }
    state.organiseCleanupProgress = (r && r.status) || { running: true, limit: batch, attempted: 0, deleted: 0, skipped: 0, failed: 0, bytes_deleted: 0, index_deleted: 0 };
    renderOrganisePlan(data);
    Tasks.set("organise-cleanup", organiseCleanupTaskSpec(state.organiseCleanupProgress));
    startOrganiseCleanupPolling(data);
    toast(`Deleting ${n} old verified folder${n === 1 ? "" : "s"} in the background.`, "success");
  };
  grid.scrollTop = 0;
}

function updateActiveLabel(total) {
  let label = state.filter.corrupt ? "🩺 Damaged .blend files"
    : state.filter.linked ? "🔗 Linked textures"
    : state.filter.noAuthor ? "🏷 No author"
    : state.filter.author && state.filter.category ? `${state.filter.category} · 👤 ${state.filter.author}`
    : state.filter.author ? `👤 ${state.filter.author}`
    : state.filter.organiseDisk ? "Organise disk plan"
    : state.filter.duplicatePacks ? "Duplicate packs"
    : state.filter.duplicates ? "⧉ Duplicates"
    : state.filter.favorite ? "Favorites"
    : state.filter.missing ? "Missing files"
    : state.filter.missing_blend_textures ? "Blend missing textures"
    : state.filter.tag ? `#${state.filter.tag}`
    : state.filter.category ? state.filter.category
    : state.filter.folder ? `📁 ${baseName(state.filter.folder)}`
    : state.filter.collection ? state.filter.collection
    : state.filter.ext ? modelFormatLabel(state.filter.ext)
    : KIND_LABELS[state.filter.kind || "all"];
  $("#activeFilter").textContent = `${label} · ${total}`;
}

// Jump to "everything by this author" — used by the card author line and the
// drawer's Author detail row.
function filterByAuthor(name) {
  if (!name) return;
  if (isDrawerOpen()) closeDrawer();
  resetFilter();
  state.filter.author = name;
  state.search = ""; const s = $("#search"); if (s) s.value = "";
  refresh();
}

function filterToFolder(path) {
  resetFilter();
  state.filter.folder = path;
  state.search = ""; const s = $("#search"); if (s) s.value = "";
  refresh();
}

function showHomeView() {
  resetFilter();
  state.search = ""; const s = $("#search"); if (s) s.value = "";
  refresh();
}

// Turn a relative path label ("iMeshh\\Ceiling Fans\\Subfolder") into
// clickable breadcrumb-style <span> elements where each segment narrows the
// filter to that folder level.
function renderClickablePath(label, fullPath, libRoot) {
  const span = document.createElement("span");
  span.className = "section-name";
  const parts = label.split(/[\\/]/).filter(p => p);
  if (!parts.length) { span.textContent = label; return span; }
  const root = (libRoot || "").replace(/[\\/]+$/, "");
  const levels = pathLevels(fullPath);
  const tailStart = Math.max(0, levels.length - parts.length);
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) span.appendChild(document.createTextNode(" \\ "));
    const seg = document.createElement("span");
    seg.className = "path-seg";
    seg.textContent = parts[i];
    // Build absolute path for this depth so clicking "iMeshh" filters
    // to root + "\\iMeshh" rather than the full sub-folder.
    const segPath = root
      ? root + "\\" + parts.slice(0, i + 1).join("\\")
      : (levels[tailStart + i] ? levels[tailStart + i].path : parts.slice(0, i + 1).join("\\"));
    seg.title = `Show everything in ${segPath}`;
    seg.onclick = (e) => { e.stopPropagation(); e.preventDefault(); filterToFolder(segPath); };
    span.appendChild(seg);
  }
  return span;
}

// Breadcrumb bar above the grid when filtered to a folder. Builds real DOM
// nodes with closure click handlers — NOT an HTML string — because Windows
// paths contain backslashes that an onclick="filterToFolder('C:\Users\…')"
// attribute would silently mangle (`\U` → `U`), corrupting the folder filter
// so a full folder shows "Nothing matches". Each crumb carries its absolute
// path verbatim in a closure. Returns a DocumentFragment (empty if nothing).
function renderBreadcrumbs(folderPath) {
  const frag = document.createDocumentFragment();
  if (!folderPath) return frag;
  const levels = pathLevels(folderPath);
  if (!levels.length) return frag;

  const addCrumb = (label, onClick, active) => {
    const span = document.createElement("span");
    span.className = active ? "crumb crumb-active" : "crumb";
    const a = document.createElement("a");
    a.textContent = label;
    a.onclick = onClick;
    span.appendChild(a);
    frag.appendChild(span);
  };
  const addSep = () => {
    const s = document.createElement("span");
    s.className = "crumb-sep";
    s.textContent = ">";
    frag.appendChild(s);
  };

  addCrumb("Home", (e) => { e.preventDefault(); showHomeView(); }, false);
  for (let i = 0; i < levels.length; i++) {
    const item = levels[i];
    const p = item.path;   // captured absolute path, backslashes intact
    addSep();
    addCrumb(item.label, (e) => { e.preventDefault(); filterToFolder(p); }, i === levels.length - 1);
  }
  return frag;
}

function escAttr(s) {
  return (s || "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/'/g, "&#39;");
}

// Shared lazy loader for card thumbnails: each card registers a _loadThumb
// callback and the observer fires it (once) as the card nears the viewport,
// with a generous margin so scrolling never waits on a request. Registered
// targets are weakly held per spec, so discarded cards don't leak.
const _thumbObserver = ("IntersectionObserver" in window)
  ? new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        _thumbObserver.unobserve(en.target);
        const load = en.target._loadThumb;
        if (load) { delete en.target._loadThumb; load(); }
      }
    }, { rootMargin: "600px" })
  : null;


function buildCard(a, i) {
  const card = document.createElement("div");
  card.className = "card" + (a.favorite ? " is-fav" : "")
    + (selection.has(a.id) ? " is-selected" : "")
    + ((a.blend_missing_textures || 0) > 0 ? " has-missing-tex" : "");
  card.dataset.id = a.id;
  // Tiles are keyboard-reachable: Tab lands on a card, arrows move between
  // cards (grid-level handler), Enter/Space opens it like a click.
  card.tabIndex = 0;
  card.setAttribute("role", "button");
  const color = KIND_COLORS[a.kind] || "var(--mute)";
  const ext = a.ext.replace(".", "").toUpperCase();
  const isMaterialSet = a.kind === "material" && (a.set_count || 0) > 1;
  const displayName = isMaterialSet && a.set_name ? a.set_name : a.name;
  const displaySize = isMaterialSet && a.set_size ? a.set_size : a.size;
  const roleOrder = ["diffuse", "albedo", "basecolor", "normal", "roughness", "metallic", "ao", "height", "displacement", "opacity", "emission"];
  const roleSet = new Set(String(a.set_roles || "").split("|").map((r) => r.trim()).filter(Boolean));
  const materialRoles = isMaterialSet
    ? roleOrder.filter((r) => roleSet.has(r)).concat([...roleSet].filter((r) => !roleOrder.includes(r))).slice(0, 4)
    : [];
  const materialRoleLine = materialRoles.length
    ? `<div class="card-material-roles">${materialRoles.map((r) => `<span>${esc(r)}</span>`).join("")}</div>`
    : "";
  card.setAttribute("aria-label", displayName);
  const tagDots = (a.tags || []).slice(0, 4)
    .map((t) => `<span class="tdot" style="background:${safeColor(t.color)}"></span>`).join("");
  // Texture sets collapse many maps into one tile — show how many it represents.
  const setBadge = (a.set_count > 1)
    ? `<span class="set-badge" title="${a.set_count} texture maps in this set">⛃ ${a.set_count} maps</span>`
    : "";
  // Immediate parent folder name, so a tile shows where on disk it lives.
  // In the duplicates view the copies often share the same parent folder NAME
  // (Bedroom/ vs Bedroom/ in a different tree), so telling them apart needs
  // the whole directory path — shown on the tile, full path on hover.
  const parts = (a.path || "").replace(/[\\/]+$/, "").split(/[\\/]/);
  const folder = parts.length > 1 ? parts[parts.length - 2] : "";
  let folderLine = "";
  if (state.filter.duplicates && parts.length > 1) {
    const dir = parts.slice(0, -1).join("/");
    folderLine =
      `<div class="card-folder card-folder-full" title="${esc(a.path || "")}">🗀 ${esc(dir)}</div>`;
    card.title = a.path || "";
  } else if (folder) {
    folderLine =
      `<div class="card-folder" title="${esc(a.path || "")}">🗀 ${esc(folder)}</div>`;
  }
  // Author (source pack) on the tile, so you can see origin at a glance.
  const authorLine = a.author
    ? `<div class="card-author" title="Author: ${esc(a.author)}">👤 ${esc(a.author)}</div>`
    : "";
  // Warn when a .blend references external textures that are missing on disk.
  const nMissTex = a.blend_missing_textures || 0;
  const texWarn = nMissTex > 0
    ? `<span class="tex-warn" title="${nMissTex} missing texture reference${nMissTex > 1 ? "s" : ""} — this .blend points at external images not found on disk">⚠ ${nMissTex}</span>`
    : "";
  // Packed (embedded, self-contained) vs linked (external image files).
  // Tooltips split ordinary texture maps from HDRI lighting images.
  let texKind = "";
  if (a.ext === ".blend") {
    const ext = a.blend_external_tex || 0, pk = a.blend_packed_tex || 0;
    const linkedMaps = a.blend_external_texture_maps || 0;
    const linkedHdris = a.blend_external_hdris || 0;
    const packedMaps = a.blend_packed_texture_maps || 0;
    const packedHdris = a.blend_packed_hdris || 0;
    if (ext > 0) {
      texKind = `<span class="tex-kind tex-linked" title="References ${ext} external image file${ext > 1 ? "s" : ""}: ${linkedMaps} texture map${linkedMaps === 1 ? "" : "s"}, ${linkedHdris} HDRI${linkedHdris === 1 ? "" : "s"}">Linked</span>`;
    } else if (pk > 0) {
      texKind = `<span class="tex-kind tex-packed" title="${pk} image file${pk > 1 ? "s" : ""} packed into the .blend: ${packedMaps} texture map${packedMaps === 1 ? "" : "s"}, ${packedHdris} HDRI${packedHdris === 1 ? "" : "s"}">Packed</span>`;
    }
  }
  card.innerHTML = `
    <div class="card-thumb">
      <span class="kind-stripe" style="background:${color}"></span>
      <span class="fav-pin">●</span>
      ${texWarn}
      ${setBadge}
      ${texKind}
      <div class="badge-tile">
        <span class="badge-ext" style="color:${color}">${esc(ext)}</span>
      </div>
    </div>
    <div class="card-meta">
      <div class="card-name">${esc(displayName)}</div>
      ${materialRoleLine}
      ${folderLine}
      ${authorLine}
      <div class="card-line">
        <span class="card-ext" style="color:${color}">${esc(ext)}</span>
        <span>·</span><span>${fmtSize(a.size)}</span>
        <span class="card-tags">${tagDots}</span>
      </div>
    </div>`;
  const authorEl = card.querySelector(".card-author");
  if (authorEl && a.author) {
    authorEl.title = `Show everything by ${a.author}`;
    authorEl.onclick = (e) => { e.stopPropagation(); filterByAuthor(a.author); };
  }
  const tile = card.querySelector(".badge-tile");
  const img = new Image();
  img.onload = () => { tile.replaceWith(img); };
  // Thumbnails load lazily via _thumbObserver (grouped views build every card
  // up front, and an eager .src here fired thousands of concurrent requests
  // the moment a big library rendered).
  // One delayed retry with a cache-buster: a request that raced the warm pass,
  // or a truncated JPEG an older build let the browser cache, heals itself
  // instead of leaving the tile image-less until the next rebake. Genuinely
  // thumb-less assets just 404 once more and keep the format badge.
  let retriedThumb = false;
  img.onerror = () => {
    if (retriedThumb) return;
    retriedThumb = true;
    setTimeout(() => {
      if (!card.isConnected) return;
      const u = thumbUrl(a.id);
      img.src = u + (u.includes("?") ? "&" : "?") + "r=" + Date.now();
    }, 1200);
  };
  img.alt = a.name;
  // Without this the browser drags the thumbnail picture itself instead of the
  // card, so the card's dragstart payload never reaches a category drop target.
  img.draggable = false;
  if (_thumbObserver) {
    card._loadThumb = () => { img.src = thumbUrl(a.id); };
    _thumbObserver.observe(card);
  } else {
    img.src = thumbUrl(a.id);
  }
  // Ctrl/Cmd-click toggles selection; Shift-click extends to a range;
  // once a selection is active a plain click keeps building it.
  // Otherwise a click opens the detail drawer.
  card.onkeydown = (e) => {
    if ((e.key === "Enter" || e.key === " ") && e.target === card) {
      e.preventDefault();
      card.click();
    }
  };
  // A name cut off by the ellipsis reveals itself in full on hover/focus, as a
  // wrapped flap over the thumbnail (see .card-meta.has-trunc::after). The
  // check runs lazily on hover because cards are built off-DOM (no widths yet).
  const meta = card.querySelector(".card-meta");
  meta.dataset.fullName = a.name;
  const markTrunc = () => {
    const nameEl = card.querySelector(".card-name");
    meta.classList.toggle("has-trunc", nameEl.scrollWidth > nameEl.clientWidth + 1);
  };
  card.addEventListener("mouseenter", markTrunc);
  card.addEventListener("focus", markTrunc);
  card.onclick = (e) => {
    if (e.shiftKey && _lastSelectedIdx >= 0) {
      e.preventDefault();
      rangeSelect(i);
      _lastSelectedIdx = i;
    } else if (e.ctrlKey || e.metaKey || selection.size > 0) {
      e.preventDefault();
      toggleSelect(a.id, card, i);
    } else {
      openDrawer(a.id, i);
    }
  };

  // Drag support — any asset can be dropped onto a sidebar category or
  // collection to file it there (works for models, textures, HDRIs, materials).
  card.draggable = true;
  card.addEventListener("dragstart", (e) => {
    e.dataTransfer.setData("text/x-hangar-asset-id", String(a.id));
    // srcCat is set by renderGroupedGrid; empty in the flat/sidebar views.
    e.dataTransfer.setData("text/x-hangar-src-cat", card.dataset.srcCat || "");
    e.dataTransfer.effectAllowed = "copyMove";
    card.classList.add("dragging");
  });
  card.addEventListener("dragend", () => card.classList.remove("dragging"));

  // Right-click → move this asset into a category (a reliable alternative to
  // dragging, and the only way to file into a category that has no tiles yet).
  card.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    // With a multi-selection active, right-click acts on the whole selection.
    if (selection.size > 0) showBatchMenu(e.clientX, e.clientY);
    else showCategoryMenu(e.clientX, e.clientY, a);
  });
  // Hover dwell → floating auto-rotating 3D quick-preview (viewable models only).
  bindHoverPreview(card, a);
  return card;
}

// ---- right-click "move to category" menu ----------------------------------
let _ctxMenuEl = null;
function _onCtxOutside(e) { if (_ctxMenuEl && !_ctxMenuEl.contains(e.target)) closeCtxMenu(); }
function _onCtxKey(e) { if (e.key === "Escape") closeCtxMenu(); }
function closeCtxMenu() {
  if (!_ctxMenuEl) return;
  _ctxMenuEl.remove(); _ctxMenuEl = null;
  document.removeEventListener("mousedown", _onCtxOutside, true);
  document.removeEventListener("keydown", _onCtxKey, true);
}

// Place a built menu at (x, y), nudged back on-screen if it would overflow, and
// wire up dismiss-on-outside-click / Escape. Shared by every right-click menu.
function _mountCtxMenu(menu, x, y) {
  menu.style.visibility = "hidden";
  document.body.appendChild(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(x, window.innerWidth - r.width - 8)) + "px";
  menu.style.top = Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) + "px";
  menu.style.visibility = "visible";
  _ctxMenuEl = menu;
  setTimeout(() => {
    document.addEventListener("mousedown", _onCtxOutside, true);
    document.addEventListener("keydown", _onCtxKey, true);
  }, 0);
}

function categoryScoreForAsset(c, a) {
  let score = 0;
  const current = new Set(a.categories || []);
  if (current.has(c.name)) score += 100;
  if (state.filter.category === c.name) score += 80;
  const hay = `${a.path || ""} ${a.name || ""}`.toLowerCase();
  const tokens = new Set(hay.split(/[^a-z0-9]+/).filter(Boolean));
  for (const kw of String(c.keywords || "").split(",")) {
    const k = kw.trim().toLowerCase();
    if (!k) continue;
    if (tokens.has(k) || tokens.has(k + "s") || (k.endsWith("s") && tokens.has(k.slice(0, -1)))) score += 12;
    else if (hay.includes(k)) score += 4;
  }
  if (score === 0 && (c.c || 0) > 0) score += 1;
  return score;
}

function categoryDepthMap(cats) {
  const byId = new Map(cats.map((c) => [c.id, c]));
  const memo = new Map();
  function depth(c) {
    if (!c || !c.parent_id) return 0;
    if (memo.has(c.id)) return memo.get(c.id);
    const d = 1 + depth(byId.get(c.parent_id));
    memo.set(c.id, d);
    return d;
  }
  for (const c of cats) depth(c);
  return memo;
}

function compactCategoryChoices(cats, a, max = 10) {
  const current = new Set(a.categories || []);
  const useful = cats
    .map((c) => ({ c, score: categoryScoreForAsset(c, a) }))
    .filter((x) => x.score > 1 || current.has(x.c.name))
    .sort((a2, b2) => b2.score - a2.score
      || a2.c.name.localeCompare(b2.c.name, undefined, { sensitivity: "base" }))
    .slice(0, max)
    .map((x) => x.c);
  if (useful.length) return useful;
  const depth = categoryDepthMap(cats);
  return cats
    .filter((c) => (depth.get(c.id) || 0) <= 1)
    .sort((a2, b2) => (b2.c || 0) - (a2.c || 0)
      || a2.name.localeCompare(b2.name, undefined, { sensitivity: "base" }))
    .slice(0, max);
}

function showCategoryMenu(x, y, a, opts = {}) {
  closeCtxMenu();
  // Categories that apply to this asset: its own type, plus shared ones (kind "").
  const allCatsForAsset = allCategories.filter((c) => !c.kind || c.kind === a.kind);
  const full = !!opts.full;
  const cats = full ? allCatsForAsset : compactCategoryChoices(allCatsForAsset, a);
  const current = new Set(a.categories || []);
  const menu = document.createElement("div");
  menu.className = "ctx-menu";

  const title = document.createElement("div");
  title.className = "ctx-title";
  title.textContent = full ? "All categories" : "Move to category";
  menu.appendChild(title);

  if (!cats.length) {
    const none = document.createElement("div");
    none.className = "ctx-empty";
    none.textContent = "No categories for this type yet";
    menu.appendChild(none);
  }
  // Show the category tree so nested subcategories appear indented under their
  // parent and can be picked directly.
  const allowedIds = new Set(cats.map((c) => c.id));
  const kids = new Map();
  for (const c of (allCategories || [])) {
    const p = c.parent_id || 0;
    (kids.get(p) || kids.set(p, []).get(p)).push(c);
  }
  for (const arr of kids.values())
    arr.sort((a2, b2) => a2.name.localeCompare(b2.name, undefined, { sensitivity: "base" }));
  (function walk(pid, depth) {
    for (const c of (kids.get(pid) || [])) {
      if (allowedIds.has(c.id)) {
        const item = document.createElement("button");
        item.className = "ctx-item" + (current.has(c.name) ? " on" : "");
        if (depth > 0) item.style.paddingLeft = `${9 + depth * 16}px`;
        item.innerHTML =
          `<span class="ctx-ico">${esc(c.icon || (depth > 0 ? "↳" : ""))}</span>` +
          `<span class="ctx-name">${esc(c.name)}</span>` +
          (current.has(c.name) ? `<span class="ctx-check">✓</span>` : "");
        item.onclick = async (e) => {
          e.stopPropagation(); closeCtxMenu();
          await moveAssetToCategory(a, c.name, c);
        };
        menu.appendChild(item);
        // This category's folders (the Furniture › Beds level shown in the
        // sidebar) as deeper drop targets — picking one files the asset under the
        // category AND moves its file into that folder on disk.
        if (full) for (const f of foldersForCategory(c)) {
          const fitem = document.createElement("button");
          fitem.className = "ctx-item ctx-subitem";
          fitem.style.paddingLeft = `${9 + (depth + 1) * 16}px`;
          fitem.title = `Move the file into ${f.path}`;
          fitem.innerHTML =
            `<span class="ctx-ico">📁</span><span class="ctx-name">${esc(f.name)}</span>`;
          fitem.onclick = async (e) => {
            e.stopPropagation(); closeCtxMenu();
            await moveAssetToFolder(a, c, f);
          };
          menu.appendChild(fitem);
        }
      }
      walk(c.id, depth + 1);
    }
  })(0, 0);

  const sep = document.createElement("div"); sep.className = "ctx-sep";
  menu.appendChild(sep);
  if (!full && allCatsForAsset.length > cats.length) {
    const more = document.createElement("button");
    more.className = "ctx-item";
    more.innerHTML = `<span class="ctx-ico">...</span><span class="ctx-name">All categories...</span>`;
    more.onclick = (e) => { e.stopPropagation(); showCategoryMenu(x, y, a, { full: true }); };
    menu.appendChild(more);
  }
  if (current.size) {
    const rm = document.createElement("button");
    rm.className = "ctx-item ctx-danger";
    rm.innerHTML = `<span class="ctx-ico">📂</span><span class="ctx-name">Remove from category</span>`;
    rm.onclick = async (e) => { e.stopPropagation(); closeCtxMenu(); await uncategorizeAsset(a); };
    menu.appendChild(rm);
  }
  const mk = document.createElement("button");
  mk.className = "ctx-item";
  mk.innerHTML = `<span class="ctx-ico">＋</span><span class="ctx-name">New category…</span>`;
  mk.onclick = async (e) => {
    e.stopPropagation(); closeCtxMenu();
    const name = (prompt("New category name:") || "").trim();
    if (!name) return;
    const icon = prompt("Icon (emoji, optional — press Cancel to skip):") || "";
    await post("categories", { name, icon, kind: a.kind });
    await moveAssetToCategory(a, name);
  };
  menu.appendChild(mk);

  // ---- asset actions (open / reveal / drop cached preview) ----
  const sep2 = document.createElement("div"); sep2.className = "ctx-sep";
  menu.appendChild(sep2);

  if (a.kind === "model") {
    const openBl = document.createElement("button");
    openBl.className = "ctx-item";
    openBl.innerHTML = `<span class="ctx-ico">🔶</span><span class="ctx-name">Open in Blender</span>`;
    openBl.onclick = async (e) => { e.stopPropagation(); closeCtxMenu(); await openAssetInBlender(a); };
    menu.appendChild(openBl);
  }

  const reveal = document.createElement("button");
  reveal.className = "ctx-item";
  reveal.innerHTML = `<span class="ctx-ico">📁</span><span class="ctx-name">Reveal in file manager</span>`;
  reveal.onclick = async (e) => { e.stopPropagation(); closeCtxMenu(); await revealAsset(a); };
  menu.appendChild(reveal);

  const renameItem = document.createElement("button");
  renameItem.className = "ctx-item";
  renameItem.innerHTML = `<span class="ctx-ico">✏</span><span class="ctx-name">Rename file</span>`;
  renameItem.onclick = (e) => { e.stopPropagation(); closeCtxMenu(); renameAsset(a, -1); };
  menu.appendChild(renameItem);

  // Only Blender-renderable models can have a fresh preview rendered; textures
  // and HDRIs already carry their own image. Mirrors the multi-select batch menu.
  if (a.kind === "model" && appCaps.renderExts.includes(a.ext)) {
    const regen = document.createElement("button");
    regen.className = "ctx-item";
    regen.innerHTML = `<span class="ctx-ico">🖼</span><span class="ctx-name">Regenerate preview</span>`;
    regen.onclick = async (e) => { e.stopPropagation(); closeCtxMenu(); await regenerateSelectedPreviews([a]); };
    menu.appendChild(regen);
  }

  const customPrev = document.createElement("button");
  customPrev.className = "ctx-item";
  customPrev.innerHTML = `<span class="ctx-ico">🖌</span><span class="ctx-name">Set custom preview…</span>`;
  customPrev.onclick = (e) => { e.stopPropagation(); closeCtxMenu(); setCustomPreview(a); };
  menu.appendChild(customPrev);

  const delPrev = document.createElement("button");
  delPrev.className = "ctx-item";
  delPrev.innerHTML = `<span class="ctx-ico">🗑</span><span class="ctx-name">Delete preview</span>`;
  delPrev.onclick = async (e) => { e.stopPropagation(); closeCtxMenu(); await clearAssetPreview(a); };
  menu.appendChild(delPrev);

  if (a.ext === ".blend") {
    const markSep = document.createElement("div"); markSep.className = "ctx-sep";
    menu.appendChild(markSep);
    const packBtn = document.createElement("button");
    packBtn.className = "ctx-item";
    packBtn.innerHTML = `<span class="ctx-ico">📦</span><span class="ctx-name">Pack textures into .blend</span>`;
    packBtn.onclick = (e) => { e.stopPropagation(); closeCtxMenu(); packBlendTextures(a); };
    menu.appendChild(packBtn);
    const markObj = document.createElement("button");
    markObj.className = "ctx-item";
    markObj.innerHTML = `<span class="ctx-ico">📦</span><span class="ctx-name">Mark objects as assets</span>`;
    markObj.onclick = async (e) => {
      e.stopPropagation(); closeCtxMenu();
      toast("Marking objects as assets — Blender is running, please wait…");
      const r = await post(`assets/${a.id}/mark-assets`, { target: "objects" });
      if (r.ok) toast(`Marked ${r.marked || 0} objects. Preview gallery ready.`, "success");
      else toast(r.error || "Marking failed.", "error");
      if (isDrawerOpen() && drawerAssetId === a.id) renderBlendInfo(a);
    };
    menu.appendChild(markObj);
    const markCol = document.createElement("button");
    markCol.className = "ctx-item";
    markCol.innerHTML = `<span class="ctx-ico">📦</span><span class="ctx-name">Mark collections as assets</span>`;
    markCol.onclick = async (e) => {
      e.stopPropagation(); closeCtxMenu();
      toast("Marking collections as assets — Blender is running, please wait…");
      const r = await post(`assets/${a.id}/mark-assets`, { target: "collections" });
      if (r.ok) toast(`Marked ${r.marked || 0} collections. Preview gallery ready.`, "success");
      else toast(r.error || "Marking failed.", "error");
      if (isDrawerOpen() && drawerAssetId === a.id) renderBlendInfo(a);
    };
    menu.appendChild(markCol);
    const unmarkCol = document.createElement("button");
    unmarkCol.className = "ctx-item";
    unmarkCol.innerHTML = `<span class="ctx-ico">x</span><span class="ctx-name">Unmark collections as assets</span>`;
    unmarkCol.onclick = async (e) => {
      e.stopPropagation(); closeCtxMenu();
      if (!confirm("Remove the Asset Browser mark from collections in this .blend file? The file will be saved.")) return;
      toast("Unmarking collections - Blender is running, please wait...");
      const r = await post(`assets/${a.id}/unmark-assets`, { target: "collections" });
      if (r.ok) toast(`Unmarked ${r.unmarked || 0} collections.`, "success");
      else toast(r.error || "Unmarking failed.", "error");
      if (isDrawerOpen() && drawerAssetId === a.id) renderBlendInfo(a);
    };
    menu.appendChild(unmarkCol);
  }

  _mountCtxMenu(menu, x, y);
}

// Open the asset's file with the OS default application (double-click behaviour).
async function openAssetFile(a) {
  let r;
  try { r = await post(`assets/${a.id}/open-file`); }
  catch (_) { r = null; }
  if (!r || !r.ok) toast((r && r.error) || "Couldn't open the file.", "error");
}

// Rename an asset's file on disk. Prompts for a new base name (extension kept),
// then updates the drawer header, path, and grid in place.
async function renameAsset(a, idx) {
  const next = prompt(`Rename file (the ${a.ext} extension is kept):`, a.name);
  if (next === null) return;                       // cancelled
  const base = next.trim();
  if (!base || base === a.name) return;            // empty or unchanged
  let r;
  try { r = await post(`assets/${a.id}/rename`, { name: base }); }
  catch (_) { r = null; }
  if (!r || !r.ok) { toast((r && r.error) || "Couldn't rename the file.", "error"); return; }
  a.name = r.name; a.path = r.path;                // mutate the in-memory asset
  const nameEl = $("#dName");
  if (nameEl) nameEl.textContent = r.name;
  const pathEl = $("#dPath");
  if (pathEl) { pathEl.textContent = r.path; pathEl.title = `Open this file — ${r.path}`; }
  toast("File renamed.", "success");
  refresh();                                       // reflect the new name in the grid
}

// Small modal to edit a marked datablock's Blender metadata (author, description,
// license, copyright, tags) and write it back into the .blend (#5).
function openMetaEditor(blendAsset, asset) {
  document.querySelector(".meta-overlay")?.remove();
  const ov = document.createElement("div");
  ov.className = "meta-overlay";
  ov.innerHTML =
    `<div class="meta-card">
       <div class="meta-title">Edit metadata — ${esc(asset.name)} <span class="meta-kind">${esc(asset.kind || "")}</span></div>
       <label class="meta-field"><span>Author</span><input class="meta-in" id="mAuthor" type="text"></label>
       <label class="meta-field"><span>Description</span><textarea class="meta-in" id="mDesc" rows="2"></textarea></label>
       <label class="meta-field"><span>License</span><input class="meta-in" id="mLicense" type="text"></label>
       <label class="meta-field"><span>Copyright</span><input class="meta-in" id="mCopyright" type="text"></label>
       <label class="meta-field"><span>Tags <em>(comma-separated)</em></span><input class="meta-in" id="mTags" type="text"></label>
       <div class="meta-actions">
         <button class="meta-btn" id="mCancel">Cancel</button>
         <button class="meta-btn meta-save" id="mSave">Save to .blend</button>
       </div>
       <div class="meta-note">Writing runs Blender and re-saves the file — can take a moment.</div>
     </div>`;
  document.body.appendChild(ov);
  ov.querySelector("#mAuthor").value = asset.author || "";
  ov.querySelector("#mDesc").value = asset.description || "";
  ov.querySelector("#mLicense").value = asset.license || "";
  ov.querySelector("#mCopyright").value = asset.copyright || "";
  ov.querySelector("#mTags").value = (asset.tags || []).join(", ");
  const close = () => ov.remove();
  ov.addEventListener("mousedown", (e) => { if (e.target === ov) close(); });
  ov.querySelector("#mCancel").onclick = close;
  ov.querySelector("#mSave").onclick = async () => {
    const save = ov.querySelector("#mSave");
    save.disabled = true; save.textContent = "Saving…";
    const payload = {
      name: asset.name, kind: asset.kind || "Object",
      author: ov.querySelector("#mAuthor").value.trim(),
      description: ov.querySelector("#mDesc").value.trim(),
      license: ov.querySelector("#mLicense").value.trim(),
      copyright: ov.querySelector("#mCopyright").value.trim(),
      tags: ov.querySelector("#mTags").value.split(",").map(t => t.trim()).filter(Boolean),
    };
    let r;
    try { r = await post(`assets/${blendAsset.id}/asset-meta`, payload); }
    catch (_) { r = null; }
    if (!r || !r.ok) {
      save.disabled = false; save.textContent = "Save to .blend";
      toast((r && r.error) || "Couldn't save metadata.", "error");
      return;
    }
    close();
    toast("Metadata saved to the .blend.", "success");
    if (isDrawerOpen() && drawerAssetId === blendAsset.id) renderBlendInfo(blendAsset);
  };
}

// Fetch + render the .blend info panel: marked-asset gallery and missing textures.
async function renderBlendInfo(a) {
  const el = $("#dBlend");
  if (!el) return;
  el.innerHTML = `<div class="d-blend-loading">Loading .blend info…</div>`;
  let info;
  try { info = await api(`assets/${a.id}/blend-info`); }
  catch (_) { el.innerHTML = ""; return; }
  if (!info || info.error) { el.innerHTML = ""; return; }

  let html = "";

  // ── Preview source ─────────────────────────────────────────────────────────
  // Tell the user what the big preview is sourced from: the .blend's own 128px
  // embedded thumbnail, or a full Hangar render (and which engine — EEVEE, or
  // CYCLES after a GPU-crash CPU fallback).
  if (info.preview && info.preview.label) {
    const isRender = info.preview.source === "render";
    html += `<div class="d-preview-source" title="What this tile's image was generated from">`;
    html += `<span class="d-preview-source-ico">${isRender ? "🎬" : "🖼"}</span>`;
    html += `<span class="d-preview-source-label">Preview: ${esc(info.preview.label)}</span>`;
    html += `</div>`;
  }

  // Texture status: exact counts behind the tile's Packed/Linked badges.
  {
    const pk = info.packed_textures || 0;
    const ext = info.external_textures || 0;
    const packedMaps = info.packed_texture_maps || 0;
    const packedHdris = info.packed_hdris || 0;
    const linkedMaps = info.external_texture_maps || 0;
    const linkedHdris = info.external_hdris || 0;
    const miss = (info.missing_textures || []).length;
    if (pk || ext || miss) {
      const parts = [];
      if (packedMaps) parts.push(`${packedMaps} packed texture map${packedMaps === 1 ? "" : "s"}`);
      if (packedHdris) parts.push(`${packedHdris} packed HDRI${packedHdris === 1 ? "" : "s"}`);
      if (linkedMaps) parts.push(`${linkedMaps} linked texture map${linkedMaps === 1 ? "" : "s"}`);
      if (linkedHdris) parts.push(`${linkedHdris} linked HDRI${linkedHdris === 1 ? "" : "s"}`);
      if (miss) parts.push(`${miss} missing`);
      if (!parts.length && pk) parts.push(`${pk} packed image${pk === 1 ? "" : "s"}`);
      if (!parts.length && ext) parts.push(`${ext} linked image${ext === 1 ? "" : "s"}`);
      html += `<div class="d-preview-source" title="Texture and HDRI references in this .blend">` +
        `<span class="d-preview-source-ico">IMG</span>` +
        `<span class="d-preview-source-label">Images: ${esc(parts.join(" / "))}</span></div>`;
    }
  }
  // ── Marked assets gallery ──────────────────────────────────────────────────
  if (info.assets && info.assets.length) {
    html += `<div class="d-section-label">Marked assets (${info.assets.length})</div>`;
    html += `<div class="d-asset-gallery">`;
    for (const asset of info.assets) {
      // Request the PNG by the exact manifest key (preview_name), which can differ
      // from the display name when the server matched via the normalized fallback.
      const safe = encodeURIComponent(asset.preview_name || asset.name);
      const thumbUrl = asset.has_thumb
        ? `/api/assets/${a.id}/blend-asset-thumb?name=${safe}&v=${asset.thumb_mtime || 0}`
        : null;
      const source = asset.preview_source || (asset.has_thumb
        ? "Hangar rendered asset preview cache"
        : "No rendered asset preview; showing type badge");
      // Blender asset metadata (author/description/license/copyright/tags/
      // catalog) read straight from the .blend — surfaced in the tooltip and, for
      // the useful bits, shown on the tile.
      const tip = [`${asset.kind}: ${asset.name}`, source];
      if (asset.author) tip.push(`Author: ${asset.author}`);
      if (asset.description) tip.push(asset.description);
      if (asset.license) tip.push(`License: ${asset.license}`);
      if (asset.copyright) tip.push(`© ${asset.copyright}`);
      if (asset.catalog) tip.push(`Catalog: ${asset.catalog}`);
      if (asset.tags && asset.tags.length) tip.push(`Tags: ${asset.tags.join(", ")}`);
      if (asset.has_individual) tip.push(`Has its own ${asset.name}.blend in the library`);
      html += `<div class="d-asset-tile" title="${esc(tip.join("\n"))}">`;
      if (asset.has_individual) {
        html += `<span class="d-asset-tick" title="Saved as its own .blend file">✓</span>`;
      }
      if (thumbUrl) {
        html += `<img class="d-asset-img" src="${thumbUrl}" alt="${esc(asset.name)}" loading="lazy">`;
      } else {
        html += `<div class="d-asset-noimg"><span>${esc(asset.kind[0])}</span></div>`;
      }
      html += `<div class="d-asset-name">${esc(asset.name)}</div>`;
      const hasMeta = asset.author || asset.description || asset.catalog
        || asset.license || asset.copyright || (asset.tags && asset.tags.length);
      if (asset.catalog) html += `<div class="d-asset-cat" title="Catalog">📁 ${esc(asset.catalog)}</div>`;
      if (asset.author) html += `<div class="d-asset-author">by ${esc(asset.author)}</div>`;
      if (asset.description) html += `<div class="d-asset-desc">${esc(asset.description)}</div>`;
      if (asset.license) html += `<div class="d-asset-desc" title="License">⚖ ${esc(asset.license)}</div>`;
      if (asset.tags && asset.tags.length) {
        html += `<div class="d-asset-tags">` +
          asset.tags.slice(0, 8).map((t) => `<span class="d-asset-tag">${esc(t)}</span>`).join("") +
          `</div>`;
      }
      // State plainly when a marked asset carries no metadata yet, rather than
      // showing nothing — so it's clear the fields exist and are just empty.
      if (!hasMeta) html += `<div class="d-asset-nometa">No metadata — ✎ to add</div>`;
      html += `<button class="d-meta-btn" data-name="${esc(asset.name)}" data-kind="${esc(asset.kind)}" title="Edit metadata — author, description, license, tags">✎ Metadata</button>`;
      if (asset.has_individual) {
        html += `<div class="d-asset-have">Own .blend ✓</div>`;
      } else {
        html += `<button class="d-extract-btn" data-name="${esc(asset.name)}" data-kind="${esc(asset.kind)}" title="Save “${esc(asset.name)}” to its own .blend file">Extract</button>`;
      }
      html += `</div>`;
    }
    html += `</div>`;
    const hasCollections = info.assets.some(x => x.kind === "Collection");
    const extractable = info.assets.filter(x =>
      ["Object", "Collection", "Material"].includes(x.kind) && !x.has_individual);
    html += `<div class="d-mark-actions">`;
    if (extractable.length) {
      html += `<button class="d-mark-btn d-bulk-extract-btn" id="dExtractAllMissing">Extract all missing (${extractable.length})</button>`;
    }
    html += `<button class="d-mark-btn" id="dMarkObjects">Mark objects as assets</button>`;
    if (hasCollections) {
      html += `<button class="d-mark-btn d-danger-btn" id="dUnmarkCollections">Unmark collections as assets</button>`;
    }
    html += `<button class="d-mark-btn d-danger-btn" id="dUnmarkAll">Unmark all asset marks</button>`;
    html += `</div>`;
  } else if (info.count === 0) {
    html += `<div class="d-section-label">Marked assets</div>`;
    html += `<div class="d-blend-note">Nothing in this file is marked as an asset yet.</div>`;
    html += `<div class="d-mark-actions">`;
    html += `<button class="d-mark-btn" id="dMarkObjects">Mark objects as assets</button>`;
    html += `<button class="d-mark-btn" id="dMarkCollections">Mark collections as assets</button>`;
    html += `</div>`;
  }

  // ── Generate previews button ───────────────────────────────────────────────
  const needPreview = (info.assets || []).filter(x => !x.has_thumb).length;
  if (needPreview) {
    const label = needPreview === (info.assets || []).length
      ? `Generate previews (${needPreview})`
      : `Generate missing previews (${needPreview})`;
    html += `<button class="d-gen-previews-btn" id="dGenPreviews">${label}</button>`;
  }
  // Status line for long-running Blender jobs (marking / rendering).
  html += `<div class="d-blend-status" id="dBlendStatus" hidden></div>`;

  // ── Missing textures ───────────────────────────────────────────────────────
  // `missing_textures` is an array whenever the .blend parsed; show the empty
  // case explicitly ("all found") so the panel never just silently omits the
  // section and leaves the user unsure whether it ran.
  if (Array.isArray(info.missing_textures)) {
    if (info.missing_textures.length) {
      html += `<div class="d-section-label d-missing-label">Missing textures (${info.missing_textures.length})</div>`;
      html += `<div class="d-missing-textures">`;
      for (const t of info.missing_textures) {
        html += `<div class="d-missing-tex" title="${esc(t.path)}">`;
        html += `<span class="d-missing-ico">&#9724;</span>`;
        html += `<span class="d-missing-name">${esc(t.name)}</span>`;
        html += `<span class="d-missing-path">${esc(t.path)}</span>`;
        html += `</div>`;
      }
      html += `</div>`;
    } else {
      html += `<div class="d-section-label">Textures</div>`;
      html += `<div class="d-blend-note">✓ All referenced textures found on disk.</div>`;
    }
  }

  el.innerHTML = html;

  const status = $("#dBlendStatus");
  // Show an animated status while a Blender job runs; disable all buttons so the
  // user can't kick off a second job. `verb` is e.g. "Marking objects".
  const setBusy = (busy, verb) => {
    el.querySelectorAll(".d-mark-btn, .d-gen-previews-btn, .d-extract-btn, .d-bulk-extract-btn").forEach(b => { b.disabled = busy; });
    if (!status) return;
    if (busy) {
      status.hidden = false;
      status.className = "d-blend-status d-blend-status-busy";
      status.innerHTML = `<span class="d-spinner"></span>${esc(verb)}… Blender is running, this can take a minute.`;
    }
  };
  const setDone = (msg, ok) => {
    if (!status) return;
    status.hidden = false;
    status.className = "d-blend-status " + (ok ? "d-blend-status-ok" : "d-blend-status-err");
    status.textContent = msg;
  };

  const markBtnObj = $("#dMarkObjects");
  const markBtnCol = $("#dMarkCollections");
  const unmarkBtnCol = $("#dUnmarkCollections");
  const unmarkBtnAll = $("#dUnmarkAll");
  const runMark = async (target, verb) => {
    setBusy(true, verb);
    let r;
    try { r = await post(`assets/${a.id}/mark-assets`, { target }); }
    catch (_) { r = null; }
    if (r && r.ok) {
      setDone(`Marked ${r.marked || 0} ${target}. Refreshing…`, true);
      renderBlendInfo(a);
    } else {
      setBusy(false);
      setDone((r && r.error) || "Marking failed — check last_render.log.", false);
    }
  };
  const runUnmark = async (target, label) => {
    if (!confirm(`Remove the Asset Browser mark from ${label} in this .blend file? The file will be saved.`)) return;
    setBusy(true, `Unmarking ${label}`);
    let r;
    try { r = await post(`assets/${a.id}/unmark-assets`, { target }); }
    catch (_) { r = null; }
    if (r && r.ok) {
      setDone(`Unmarked ${r.unmarked || 0} ${label}. Refreshing...`, true);
      renderBlendInfo(a);
    } else {
      setBusy(false);
      setDone((r && r.error) || "Unmarking failed - check last_render.log.", false);
    }
  };
  if (markBtnObj) markBtnObj.onclick = () => runMark("objects", "Marking objects");
  if (markBtnCol) markBtnCol.onclick = () => runMark("collections", "Marking collections");
  if (unmarkBtnCol) unmarkBtnCol.onclick = () => runUnmark("collections", "collections");
  if (unmarkBtnAll) unmarkBtnAll.onclick = () => runUnmark("all", "all asset marks");

  const bulkExtractBtn = $("#dExtractAllMissing");
  const updateBulkExtractStatus = (st) => {
    if (!status || !st) return;
    const done = st.done_count || st.created || 0;
    const total = st.total || 0;
    const elapsed = st.started_at ? (Date.now() / 1000 - st.started_at) : 0;
    const rate = elapsed > 3 && done ? done / elapsed : 0;
    const eta = rate && total > done ? ` ETA ${fmtDuration((total - done) / rate)}` : "";
    status.hidden = false;
    status.className = "d-blend-status d-blend-status-busy";
    status.innerHTML = `<span class="d-spinner"></span>Extracting ${done}/${total || "?"}${eta}` +
      (st.current ? `<br><span>${esc(st.current)}</span>` : "");
    Tasks.set("blend-extract", {
      label: "Extracting Blender assets",
      done,
      total: total || null,
      detail: `${done}/${total || "?"} individual .blend files${eta}`,
      file: st.current || st.output_dir || "",
    });
  };
  const pollBulkExtract = () => {
    const timer = setInterval(async () => {
      let st;
      try { st = await api(`assets/${a.id}/extract-assets/status`); }
      catch (_) { return; }
      if (!st || !st.ok) return;
      if (st.running) {
        updateBulkExtractStatus(st);
        return;
      }
      clearInterval(timer);
      Tasks.done("blend-extract");
      if (st.error || (st.result && !st.result.ok)) {
        setBusy(false);
        setDone(st.error || st.result.error || "Bulk extraction failed - check last_render.log.", false);
        return;
      }
      const r = st.result || {};
      setDone(`Extracted ${r.created || 0} file${(r.created || 0) === 1 ? "" : "s"} and indexed ${r.indexed || 0}. Refreshing...`, true);
      refresh();
      renderBlendInfo(a);
    }, 1200);
  };
  if (bulkExtractBtn) bulkExtractBtn.onclick = async () => {
    const n = extractable.length;
    if (!confirm(`Extract ${n} marked asset${n === 1 ? "" : "s"} from "${a.name}.blend" into individual .blend files?\n\nThe source file will not be changed. Hangar will create a folder beside it and index the new files.`)) return;
    setBusy(true, "Preparing extraction");
    let r;
    try { r = await post(`assets/${a.id}/extract-assets`, { only_missing: true }); }
    catch (_) { r = null; }
    if (!r || !r.ok) {
      setBusy(false);
      setDone((r && r.error) || "Bulk extraction failed before it could start.", false);
      return;
    }
    if (!r.running) {
      const result = r.result || {};
      setDone(`Extracted ${result.created || 0} file${(result.created || 0) === 1 ? "" : "s"}.`, true);
      refresh();
      renderBlendInfo(a);
      return;
    }
    updateBulkExtractStatus(r.status);
    pollBulkExtract();
  };

  // Extract a marked datablock to its own .blend file. On success the file is
  // indexed and the tile flips to the green "own .blend" state.
  el.querySelectorAll(".d-extract-btn").forEach(btn => {
    btn.onclick = async () => {
      const name = btn.dataset.name, kind = btn.dataset.kind;
      setBusy(true, `Extracting ${name}`);
      let r;
      try { r = await post(`assets/${a.id}/extract-asset`, { name, kind }); }
      catch (_) { r = null; }
      if (r && r.ok) {
        setDone(`Saved ${r.extracted_name || name}.blend. Refreshing…`, true);
        refresh();                 // surface the new file in the grid
        renderBlendInfo(a);        // re-fetch so this tile gets its green tick
      } else {
        setBusy(false);
        setDone((r && r.error) || "Extract failed — check last_render.log.", false);
      }
    };
  });

  el.querySelectorAll(".d-meta-btn").forEach(btn => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const name = btn.dataset.name, kind = btn.dataset.kind;
      const asset = (info.assets || []).find(x => x.name === name && x.kind === kind) || { name, kind };
      openMetaEditor(a, asset);
    };
  });

  const genBtn = $("#dGenPreviews");
  if (genBtn) {
    genBtn.onclick = async () => {
      setBusy(true, `Rendering ${info.assets.length} preview${info.assets.length === 1 ? "" : "s"}`);
      let r;
      try { r = await post(`assets/${a.id}/generate-asset-previews`); }
      catch (_) { r = null; }
      if (r && r.ok) {
        setDone("Previews ready. Refreshing…", true);
        renderBlendInfo(a);
      } else {
        setBusy(false);
        setDone((r && r.error) || "Preview render failed — check last_render.log.", false);
      }
    };
  }
}

// Launch Blender on this asset (.blend opens directly; other models import into
// a fresh Blender). Distinct from "Send to Blender", which needs the add-on
// running in an already-open Blender.
async function openAssetInBlender(a) {
  let r;
  try { r = await post(`assets/${a.id}/open-blender`); }
  catch (_) { r = null; }
  if (!r || !r.ok) {
    toast((r && r.error) || "Couldn't open in Blender.", "error");
    return;
  }
  toast(`Opening ${a.name} in Blender…`, "success");
}

// Open the OS file manager with this asset's file selected.
async function revealAsset(a) {
  let r;
  try { r = await post(`assets/${a.id}/reveal`); }
  catch (_) { r = null; }
  if (!r || !r.ok) toast((r && r.error) || "Couldn't open the file manager.", "error");
}

// Drop the cached thumbnail and let Hangar re-bake it from source. For a .blend
// that re-reads the preview embedded in the file — the fix for a tile that
// cached blank/stale. Repaints the on-screen tile with the fresh image.
async function clearAssetPreview(a) {
  let r;
  try { r = await post(`assets/${a.id}/preview/clear`); }
  catch (_) { r = null; }
  if (!r || !r.ok) {
    toast((r && r.error) || "Couldn't delete the preview.", "error");
    return;
  }
  thumbBust[a.id] = Date.now();
  const ca = currentAssets.find((x) => x.id === a.id);
  if (ca) ca.has_thumb = !!r.rebaked;
  const card = $(`#grid .card[data-id="${a.id}"]`);
  if (card) {
    const cardImg = card.querySelector("img");
    if (cardImg) {
      cardImg.src = thumbUrl(a.id);                 // live <img>: just re-fetch
    } else if (r.rebaked) {                          // placeholder tile: swap one in
      const tile = card.querySelector(".badge-tile");
      if (tile) {
        const img = new Image();
        img.draggable = false; img.alt = a.name;
        img.onload = () => { if (tile.isConnected) tile.replaceWith(img); };
        img.src = thumbUrl(a.id);
      }
    }
  }
  toast(r.rebaked ? "Preview refreshed from source." : "Preview deleted.", "success");
}

// Let the user pick any image file to use as this asset's thumbnail (Blender's
// "custom preview"). Reads it in the browser and posts the data URL to the
// existing /thumb endpoint, then repaints the tile. "Delete preview" reverts it.
function setCustomPreview(a) {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/*";
  input.style.display = "none";
  input.onchange = async () => {
    const file = input.files && input.files[0];
    input.remove();
    if (!file) return;
    const dataUrl = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = reject;
      fr.readAsDataURL(file);
    }).catch(() => null);
    if (!dataUrl) { toast("Couldn't read that image.", "error"); return; }
    let r;
    try { r = await post(`assets/${a.id}/thumb`, { image: dataUrl }); }
    catch (_) { r = null; }
    if (!r || !r.ok) { toast((r && r.error) || "Couldn't set the preview.", "error"); return; }
    thumbBust[a.id] = Date.now();
    const ca = currentAssets.find((x) => x.id === a.id);
    if (ca) ca.has_thumb = true;
    const cardImg = $(`#grid .card[data-id="${a.id}"] img`);
    if (cardImg) cardImg.src = thumbUrl(a.id);
    if (drawerAssetId === a.id) loadPreview(a);
    toast("Custom preview set.", "success");
  };
  document.body.appendChild(input);
  input.click();
}

// ---- right-click batch menu (shown when a multi-selection is active) -------
function showBatchMenu(x, y) {
  closeCtxMenu();
  const ids = [...selection];
  const menu = document.createElement("div");
  menu.className = "ctx-menu";

  const title = document.createElement("div");
  title.className = "ctx-title";
  title.textContent = `${ids.length} selected`;
  menu.appendChild(title);

  // Only Blender-renderable models can have a preview regenerated; textures and
  // HDRIs already carry their own image, so they're filtered out of the count.
  const renderable = ids
    .map((id) => _currentAssets.find((a) => a.id === id))
    .filter((a) => a && a.kind === "model" && appCaps.renderExts.includes(a.ext));

  if (!renderable.length) {
    const none = document.createElement("div");
    none.className = "ctx-empty";
    none.textContent = "No renderable models selected";
    menu.appendChild(none);
  } else {
    const regen = document.createElement("button");
    regen.className = "ctx-item";
    regen.innerHTML =
      `<span class="ctx-ico">🖼</span>` +
      `<span class="ctx-name">Regenerate previews (${renderable.length})</span>`;
    regen.onclick = async (e) => {
      e.stopPropagation(); closeCtxMenu();
      await regenerateSelectedPreviews(renderable);
    };
    menu.appendChild(regen);
  }

  const sep = document.createElement("div"); sep.className = "ctx-sep";
  menu.appendChild(sep);
  const addCat = document.createElement("button");
  addCat.className = "ctx-item";
  addCat.innerHTML = `<span class="ctx-ico">+</span><span class="ctx-name">Move to category…</span>`;
  addCat.onclick = (e) => { e.stopPropagation(); closeCtxMenu(); showBatchCategoryMenu(true, x, y); };
  menu.appendChild(addCat);
  const removeCat = document.createElement("button");
  removeCat.className = "ctx-item ctx-danger";
  removeCat.innerHTML = `<span class="ctx-ico">-</span><span class="ctx-name">Remove from category…</span>`;
  removeCat.onclick = (e) => { e.stopPropagation(); closeCtxMenu(); showBatchCategoryMenu(false, x, y); };
  menu.appendChild(removeCat);

  _mountCtxMenu(menu, x, y);
}

// Force a fresh full Blender render for each selected model — the manual escape
// hatch for .blend files whose embedded 128px thumbnail looks blurry. The work
// runs server-side in a background worker (ONE Blender at a time); we poll its
// status and drive the status-bar progress UI so the user sees live feedback.
// Firing it again while a run is going APPENDS to the queue (the total grows)
// rather than being rejected.
let _regenIds = new Set();   // every id queued in the current run, for the final repaint
async function regenerateSelectedPreviews(assets) {
  if (!appCaps.blenderReady) {
    toast("Blender not found — set its path first to regenerate previews.", "error");
    return;
  }
  const ids = assets.map((a) => a.id);
  let r;
  try { r = await post("assets/batch/render", { ids }); }
  catch (_) { r = null; }
  if (!r || !r.ok) {
    toast((r && r.error) || "Couldn't start preview regeneration.", "error");
    return;
  }
  ids.forEach((id) => _regenIds.add(id));
  toast(
    r.queued
      ? `Added ${ids.length} to the queue (${r.total} total)…`
      : `Regenerating ${ids.length} preview${ids.length === 1 ? "" : "s"}…`,
    "success");
  startRegenPolling();        // no-op if a poll is already running
}

function startRegenPolling() {
  if (state.regenTimer) return;
  const tick = async () => {
    let s;
    try { s = await api("assets/batch/render/status"); } catch (_) { return; }
    Tasks.set("regen", { label: "Regenerating previews", done: s.done,
                         total: s.total, pct: s.pct || 0, file: s.current });
    if (!s.running) {
      clearInterval(state.regenTimer); state.regenTimer = null;
      Tasks.done("regen");
      // Bust caches so the freshly rendered tiles reload instead of showing the
      // browser-cached blurry version, then repaint the grid + open drawer.
      const ids = [..._regenIds];
      _regenIds = new Set();
      for (const id of ids) thumbBust[id] = Date.now();
      refresh();
      const a = _currentAssets.find((x) => x.id === drawerAssetId);
      if (a && ids.includes(a.id)) loadPreview(a);
      const ok = s.ok || 0, failed = s.failed || 0;
      toast(
        failed
          ? `Regenerated ${ok}, ${failed} failed${s.last_error ? " — " + s.last_error : ""}`
          : `Regenerated ${ok} preview${ok === 1 ? "" : "s"}`,
        failed ? "error" : "success");
    }
  };
  state.regenTimer = setInterval(tick, 400);
  tick();
}

// Move semantics: the asset ends up in exactly `name` among the categories that
// apply to its type — added to the target, removed from any sibling categories.
async function moveAssetToCategory(a, name, category = null) {
  const applicable = new Set(
    allCategories.filter((c) => !c.kind || c.kind === a.kind).map((c) => c.name));
  const targetCategory = category || allCategories.find((c) => c.name === name && (!c.kind || c.kind === a.kind));
  const dest = targetCategory ? destinationFolderForCategory(a, targetCategory) : null;
  if (dest) {
    let r;
    try { r = await post(`assets/${a.id}/move-to-folder`, { folder: dest.path }); }
    catch (_) { r = null; }
    if (!r || !r.ok) {
      toast((r && r.error) || `Couldn't move the file into ${dest.name}.`, "error");
      return;
    }
    a.path = r.path;
  }
  await post(`assets/${a.id}/category`, { category: name, add: true });
  for (const other of (a.categories || [])) {
    if (other !== name && applicable.has(other))
      await post(`assets/${a.id}/category`, { category: other, add: false });
  }
  a.categories = [name];
  toast(dest ? `Moved to ${name} folder` : `Moved to ${name}`, "success");
  if (drawerAssetId === a.id) renderDrawerCategoryEditor(a);
  refresh(); loadState();
}

// Physically move the asset's file into one of a category's folders, then file
// it under that category. Confirms first because it relocates a file on disk.
async function moveAssetToFolder(a, c, f) {
  const warn = a.ext === ".blend"
    ? "\n\n⚠ This is a .blend — if it references textures by relative path, moving it may break those links."
    : "";
  if (!confirm(`Move "${a.name}${a.ext}" into:\n${f.path}\n\nThis relocates the file on disk and files it under "${c.name}".${warn}`))
    return;
  let r;
  try { r = await post(`assets/${a.id}/move-to-folder`, { folder: f.path }); }
  catch (_) { r = null; }
  if (!r || !r.ok) { toast((r && r.error) || "Couldn't move the file.", "error"); return; }
  a.path = r.path;
  await moveAssetToCategory(a, c.name);   // file under the category (also refreshes)
  toast(`Moved into ${f.name}`, "success");
}

// Embed a .blend's external textures into the file (Blender pack) so it's
// self-contained. Confirms first because it modifies and re-saves the file.
async function packBlendTextures(a) {
  if (!confirm(`Pack all external textures into "${a.name}.blend"?\n\nThis embeds the image files inside the .blend (making it self-contained and larger) and re-saves the file. Textures that are missing on disk can't be packed.`))
    return;
  toast("Packing textures — Blender is running, please wait…");
  let r;
  try { r = await post(`assets/${a.id}/pack-textures`); }
  catch (_) { r = null; }
  if (!r || !r.ok) { toast((r && r.error) || "Couldn't pack textures.", "error"); return; }
  const msg = r.failed
    ? `Packed ${r.packed} texture${r.packed === 1 ? "" : "s"}; ${r.failed} couldn't be packed (missing on disk).`
    : `Packed ${r.packed} texture${r.packed === 1 ? "" : "s"} — the .blend is now self-contained.`;
  toast(msg, r.failed ? "error" : "success");
  refresh();   // tile badges (Linked → Packed) update on the next scan/inspect
  if (isDrawerOpen() && drawerAssetId === a.id) renderBlendInfo(a);
}

async function uncategorizeAsset(a) {
  for (const name of (a.categories || []))
    await post(`assets/${a.id}/category`, { category: name, add: false });
  a.categories = [];
  toast("Removed from category", "success");
  if (drawerAssetId === a.id) renderDrawerCategoryEditor(a);
  refresh(); loadState();
}

// ---- drag auto-scroll -----------------------------------------------------
// While dragging a tile, scroll the grid when the cursor nears its top/bottom
// edge, so a category section that's off-screen can still be reached as a drop
// target. Speed ramps up the closer the cursor gets to the edge.
const DRAG_SCROLL_ZONE = 80;   // px from an edge where auto-scroll kicks in
const DRAG_SCROLL_MAX = 22;    // px/frame at the very edge
let _dragScrollDir = 0;        // <0 up, >0 down, 0 idle
let _dragScrollRaf = 0;
let _dragScrollBound = false;

function _dragScrollStep() {
  const grid = $("#grid");
  if (_dragScrollDir && grid) {
    grid.scrollTop += _dragScrollDir;
    _dragScrollRaf = requestAnimationFrame(_dragScrollStep);
  } else {
    _dragScrollRaf = 0;
  }
}

function handleDragAutoScroll(clientY) {
  const grid = $("#grid");
  if (!grid) return;
  const r = grid.getBoundingClientRect();
  let speed = 0;
  if (clientY < r.top + DRAG_SCROLL_ZONE) {
    const f = Math.min(1, (r.top + DRAG_SCROLL_ZONE - clientY) / DRAG_SCROLL_ZONE);
    speed = -Math.ceil(f * DRAG_SCROLL_MAX);
  } else if (clientY > r.bottom - DRAG_SCROLL_ZONE) {
    const f = Math.min(1, (clientY - (r.bottom - DRAG_SCROLL_ZONE)) / DRAG_SCROLL_ZONE);
    speed = Math.ceil(f * DRAG_SCROLL_MAX);
  }
  _dragScrollDir = speed;
  if (speed && !_dragScrollRaf) _dragScrollRaf = requestAnimationFrame(_dragScrollStep);
}

function stopDragAutoScroll() {
  _dragScrollDir = 0;
  if (_dragScrollRaf) { cancelAnimationFrame(_dragScrollRaf); _dragScrollRaf = 0; }
}

// Bind once — #grid is a stable container (its children are replaced, not it).
function bindGridDragScroll() {
  if (_dragScrollBound) return;
  const grid = $("#grid");
  if (!grid) return;
  _dragScrollBound = true;
  grid.addEventListener("dragover", (e) => handleDragAutoScroll(e.clientY));
  document.addEventListener("dragend", stopDragAutoScroll, true);
  document.addEventListener("drop", stopDragAutoScroll, true);
}

// ---- virtual scrolling ----------------------------------------------------
// Only the cards near the viewport live in the DOM. Spacer divs span whole
// grid rows above and below the window so the scrollbar height (and thus the
// scroll position of every card) stays exact, while big libraries render and
// scroll in constant time. Mirrors .grid's CSS: 272px rows, 14px gap, etc.
const VROW = 272, VGAP = 14, VPAD_TOP = 20, VPAD_X = 22, VMIN_COL = 192, VBUFFER = 4;
let _vAssets = [];
let _vRange = { start: -1, end: -1 };
let _vRaf = 0;
let _vBound = false;

function vCols() {
  const avail = $("#grid").clientWidth - 2 * VPAD_X;
  return Math.max(1, Math.floor((avail + VGAP) / (VMIN_COL + VGAP)));
}

function renderWindow() {
  const grid = $("#grid");
  const n = _vAssets.length;
  if (!n) return;
  const cols = vCols();
  const stride = VROW + VGAP;
  const totalRows = Math.ceil(n / cols);
  const firstRow = Math.min(
    Math.max(0, totalRows - 1),
    Math.max(0, Math.floor((grid.scrollTop - VPAD_TOP) / stride) - VBUFFER)
  );
  const visRows = Math.ceil(grid.clientHeight / stride) + VBUFFER * 2;
  const start = firstRow * cols;
  const end = Math.min(n, start + visRows * cols);
  if (start === _vRange.start && end === _vRange.end) return; // window unchanged
  _vRange = { start, end };

  // Recycling replaces every card node, which would silently drop keyboard
  // focus mid-arrow-navigation — remember the focused card to re-focus after.
  const act = document.activeElement;
  const focusId = act && act.classList && act.classList.contains("card")
    && grid.contains(act) ? act.dataset.id : null;

  const lastRow = Math.ceil(end / cols);
  const frag = document.createDocumentFragment();
  if (firstRow > 0) {
    const top = document.createElement("div");
    top.className = "vspacer";
    top.style.gridRow = "span " + firstRow;
    frag.appendChild(top);
  }
  for (let i = start; i < end; i++) frag.appendChild(buildCard(_vAssets[i], i));
  const bottomRows = totalRows - lastRow;
  if (bottomRows > 0) {
    const bottom = document.createElement("div");
    bottom.className = "vspacer";
    bottom.style.gridRow = "span " + bottomRows;
    frag.appendChild(bottom);
  }
  grid.replaceChildren(frag);
  if (focusId) {
    const c = grid.querySelector(`.card[data-id="${focusId}"]`);
    if (c) c.focus({ preventScroll: true });
  }
}

function bindVirtual() {
  if (_vBound) return;
  _vBound = true;
  const grid = $("#grid");
  grid.addEventListener("scroll", () => {
    // Scrolling recycles cards out of the DOM, orphaning any hover popup.
    if (_hoverEl || _hoverTimer) _closeHoverPreview();
    if (_vRaf) return;
    _vRaf = requestAnimationFrame(() => { _vRaf = 0; renderWindow(); });
  }, { passive: true });
  // The grid's content width changes when the scrollbar appears/disappears or
  // the window resizes — either can change the column count, which invalidates
  // the spacer spans. A ResizeObserver catches both (a scrollbar toggle is not
  // a window 'resize' event), so the window is recomputed whenever width moves.
  new ResizeObserver(() => { _vRange = { start: -1, end: -1 }; renderWindow(); }).observe(grid);
}

// Placeholder tiles shown while the asset list is being fetched, so the pane
// never sits blank. Replaced wholesale by the real renderer when data lands.
function renderGridSkeleton() {
  const grid = $("#grid");
  grid.classList.remove("grouped");
  $("#emptyState").classList.add("hidden");
  const frag = document.createDocumentFragment();
  for (let i = 0; i < 12; i++) {
    const s = document.createElement("div");
    s.className = "skel-card";
    s.innerHTML =
      `<div class="skel-thumb"></div>` +
      `<div class="skel-meta"><div class="skel-line"></div><div class="skel-line short"></div></div>`;
    frag.appendChild(s);
  }
  grid.replaceChildren(frag);
}

function renderGridLoadError(err) {
  const grid = $("#grid");
  const empty = $("#emptyState");
  grid.classList.remove("grouped");
  grid.replaceChildren();
  _vAssets = []; _vRange = { start: -1, end: -1 };
  _currentAssets = []; _displaySections = [];
  currentAssets = [];
  empty.classList.remove("hidden");
  const timedOut = err && err.name === "AbortError";
  empty.innerHTML =
    `<h2>${timedOut ? "Still loading assets" : "Couldn't load this view"}</h2>` +
    `<p>${timedOut
      ? "Hangar is taking longer than expected after recent library changes."
      : "The asset list did not finish loading cleanly."}</p>` +
    `<button id="gridRetryBtn">Retry</button>`;
  const btn = $("#gridRetryBtn");
  if (btn) btn.onclick = () => refresh();
  if (timedOut) setTimeout(() => refresh(), 2000);
}

function renderGrid(assets, total) {
  const grid = $("#grid"); const empty = $("#emptyState");
  grid.classList.remove("grouped");  // leave grouped-section layout
  if (!assets.length) {
    _vAssets = []; _vRange = { start: -1, end: -1 };
    _currentAssets = []; _displaySections = [];
    grid.replaceChildren();
    empty.classList.remove("hidden");
    // "No assets indexed yet" is only true with an empty library AND no active
    // filter — a filter (no-author, favorites, …) that matches nothing must say
    // so, not claim the library is empty.
    const f = state.filter;
    const anyFilter = state.search || f.kind || f.ext || f.tag || f.collection ||
      f.category || f.folder || f.subtype || f.resolution || f.favorite ||
      f.missing || f.missing_blend_textures || f.duplicates || f.duplicatePacks || f.organiseDisk || f.corrupt ||
      f.noAuthor || f.linked || f.author;
    empty.innerHTML = total === 0 && !anyFilter
      ? `<h2>No assets indexed yet</h2>
         <p>Add a folder of models, textures and HDRIs and Hangar will index it.
         Your files are never moved or copied.</p>
         <button onclick="document.getElementById('addFolderBtn').click()">Add asset folder</button>`
      : f.noAuthor
      ? `<h2>No unattributed assets</h2>
         <p>Every indexed asset has author metadata — nothing needs attributing.</p>`
      : f.missing_blend_textures
      ? `<h2>No .blend files with missing textures</h2>
         <p>Every referenced texture is present on disk.</p>`
      : `<h2>Nothing matches</h2><p>Try a different search or clear the active filter.</p>`;
    return;
  }
  empty.classList.add("hidden");
  _vAssets = assets;
  _currentAssets = assets;
  _displaySections = assets.map(() => "");   // one flat section → contiguous shift-range
  _vRange = { start: -1, end: -1 };
  grid.scrollTop = 0;
  bindVirtual();
  renderWindow();
}

// When the 3D viewer caches a thumbnail for an asset, refresh that grid card so
// the rendered preview replaces the format badge without a full reload.
window.onViewerThumbCached = (id) => {
  thumbBust[id] = Date.now();
  const card = $(`#grid .card[data-id="${id}"]`);
  const thumb = card && card.querySelector(".card-thumb");
  if (!thumb) return;
  const img = new Image();
  img.onload = () => {
    const existing = thumb.querySelector("img");
    const tile = thumb.querySelector(".badge-tile");
    if (existing) existing.src = img.src;
    else if (tile) tile.replaceWith(img);
  };
  img.src = thumbUrl(id);
  img.alt = "";
};

// ---- detail drawer --------------------------------------------------------
let allTags = [];
// Blender capabilities, refreshed by loadState — used by the right-click menu
// and the background preview renderer without re-fetching /state each time.
const appCaps = { blenderReady: false, renderExts: [] };

// Load the cached thumbnail into the drawer preview area (in place).
function loadPreview(a) {
  const pv = new Image();
  pv.onload = () => {
    const ph = $("#dPreview");
    if (!ph) return;
    ph.innerHTML = "";
    ph.appendChild(pv);
  };
  pv.src = thumbUrl(a.id);
}

// Render a one-off Blender preview for a model that has no thumbnail yet (USD,
// Alembic, …), the first time its drawer is opened. Shows an inline spinner and
// swaps in the image + grid tile when done. Stays a no-op on failure (the manual
// "Render preview" button remains available with full error feedback).
async function autoRenderModelPreview(a) {
  const ph = $("#dPreview");
  if (ph) {
    ph.innerHTML =
      `<div class="d-rendering"><span class="d-render-spin"></span>` +
      `<span>Rendering preview…</span></div>`;
  }
  try {
    const r = await post(`assets/${a.id}/render`);
    // Drawer may have moved on to another asset while Blender worked.
    if (drawerAssetId !== a.id) return;
    if (r && r.ok) {
      a.has_thumb = true;
      thumbBust[a.id] = Date.now();
      loadPreview(a);
      const cardImg = $(`#grid .card[data-id="${a.id}"] img`);
      if (cardImg) cardImg.src = thumbUrl(a.id);
    } else if (ph) {
      // Leave the format placeholder; the manual Render button can retry.
      ph.innerHTML = `<div class="d-rendering muted">Preview unavailable — use “Render preview”.</div>`;
    }
  } catch (_) {
    if (ph && drawerAssetId === a.id)
      ph.innerHTML = `<div class="d-rendering muted">Preview unavailable — use “Render preview”.</div>`;
  }
}

// Silently upgrade a .blend embedded thumbnail (128 px source, always blurry)
// to a full EEVEE render the first time the drawer opens. Keeps the existing
// blurry thumb visible while Blender works, then swaps in the sharp one.
// One upgrade per asset per session — subsequent drawer opens use the cached
// full render without touching Blender again.
const _blendUpgraded = new Set();
async function _upgradeBlendPreview(a) {
  // Off by default: keep the file's own embedded thumbnail (what Blender's file
  // browser shows) rather than silently replacing it with an EEVEE render that
  // may frame/light the scene differently and look worse. Opt in via the
  // "Auto-render sharp .blend previews" toggle in Logs; a manual "Render
  // preview" always still works.
  if (localStorage.getItem("hangarAutoRenderBlend") !== "1") return;
  if (_blendUpgraded.has(a.id)) return;
  _blendUpgraded.add(a.id);
  try {
    const r = await post(`assets/${a.id}/render`);
    if (drawerAssetId !== a.id) return;
    if (r && r.ok) {
      thumbBust[a.id] = Date.now();
      loadPreview(a);
      const cardImg = $(`#grid .card[data-id="${a.id}"] img`);
      if (cardImg) cardImg.src = thumbUrl(a.id);
      if (a.ext === ".blend") renderBlendInfo(a);  // refresh the "Preview:" source line
    }
  } catch (_) {}
}

// ---- background previews for Blender-only model formats (USD, Alembic…) ----
// These formats have no in-browser loader and trimesh can't decode them, so they
// land in the grid with just a format badge. We render their thumbnails in the
// background — but strictly ONE Blender process at a time (a queue, not a swarm),
// which is what made the old passive-on-scroll approach unusable. A sequence
// token cancels in-flight work the moment the view changes.
const _thumbQueue = [];
let _thumbWorking = false;
let _thumbSeq = 0;

function enqueueMissingThumbs(assets) {
  const seq = ++_thumbSeq;       // invalidate anything queued for the old view
  _thumbQueue.length = 0;
  if (!appCaps.blenderReady) return;
  const exts = new Set(appCaps.renderExts);
  for (const a of assets) {
    if (a.has_thumb !== false || a.kind !== "model") continue;
    if (VIEWER_EXTS.has(a.ext) || !exts.has(a.ext)) continue;  // GLB/GLTF/FBX use the viewer
    _thumbQueue.push({ id: a.id, seq });
  }
  if (_thumbQueue.length && !_thumbWorking) _drainThumbQueue();
}

async function _drainThumbQueue() {
  _thumbWorking = true;
  try {
    while (_thumbQueue.length) {
      const job = _thumbQueue.shift();
      if (job.seq !== _thumbSeq) continue;          // view moved on — drop it
      let r;
      try { r = await post(`assets/${job.id}/render`); }
      catch (_) { continue; }
      if (job.seq !== _thumbSeq || !r || !r.ok) continue;
      thumbBust[job.id] = Date.now();
      const ca = currentAssets.find((x) => x.id === job.id);
      if (ca) ca.has_thumb = true;
      // Swap the freshly rendered image into the live tile, if it's on screen.
      const card = $(`#grid .card[data-id="${job.id}"]`);
      const tile = card && card.querySelector(".badge-tile");
      if (tile) {
        const img = new Image();
        img.draggable = false; img.alt = "";
        img.onload = () => { if (tile.isConnected) tile.replaceWith(img); };
        img.src = thumbUrl(job.id);
      }
    }
  } finally {
    _thumbWorking = false;
  }
}

// Reflect a favourite toggle in the grid + cached list without rebuilding the
// drawer. Keeps the sidebar count fresh; drops the card if the Favourites
// filter is active and the asset was just unfavourited.
function syncFavoriteInGrid(id, fav) {
  const ca = currentAssets.find((x) => x.id === id);
  if (ca) ca.favorite = fav;
  const card = $(`#grid .card[data-id="${id}"]`);
  if (card) card.classList.toggle("is-fav", fav);
  if (state.filter.favorite && !fav) refresh();
  else loadState();
}

async function openDrawer(id, idx) {
  _closeHoverPreview();
  destroyViewerIfActive();
  // idx is the position in currentAssets — used for prev/next navigation.
  if (idx === undefined) idx = currentAssets.findIndex(a => a.id === id);
  drawerIdx = idx;
  drawerAssetId = id;
  const a = await api(`assets/${id}`);
  if (a && a.id != null) thumbMtime[a.id] = a.mtime;
  const st = await api("state");
  // A faster click on another card may have re-entered openDrawer while we
  // awaited — don't paint this (now stale) asset over the newer one's drawer.
  if (drawerAssetId !== id) return;
  allTags = st.tags;
  allCategories = st.categories || [];
  const blenderReady = st.blender_render;
  const color = KIND_COLORS[a.kind] || "var(--mute)";
  const ext = a.ext.replace(".", "").toUpperCase();
  const canBlender = a.kind === "model";
  const canMaterial = a.kind === "texture" || a.kind === "material";
  const canWorld = a.kind === "hdri";
  // Any model format Blender can open/import gets an on-demand render button.
  const canRender = canBlender && (st.blender_render_exts || []).includes(a.ext);

  const hasPrev = idx > 0;
  const hasNext = idx >= 0 && idx < currentAssets.length - 1;

  $("#drawerBody").innerHTML = `
    <div class="d-preview" id="dPreview">
      <div class="d-thumb-placeholder">
        <span class="d-ph-stripe" style="background:${color}"></span>
        <span class="d-ph-ext" style="color:${color}">${esc(ext)}</span>
      </div>
    </div>
    <div class="d-nav">
      <button class="d-nav-btn" id="dPrev" ${hasPrev ? "" : "disabled"}>← Prev</button>
      <span class="d-nav-pos">${idx >= 0 ? idx + 1 : "?"} / ${currentAssets.length}</span>
      <button class="d-nav-btn" id="dNext" ${hasNext ? "" : "disabled"}>Next →</button>
    </div>
    <div class="d-body">
      <div class="d-name-row">
        <h2 class="d-name" id="dName">${esc(a.name)}</h2>
        <button class="d-rename-btn" id="dRename" title="Rename file">✏</button>
      </div>
      <div class="d-path clickable" id="dPath" title="Open this file — ${esc(a.path)}">${esc(a.path)}</div>
      ${a.exists === false ? `<div class="d-missing">⚠ This file isn't accessible right now — the drive/folder may be disconnected, moved, or deleted. <button class="d-recheck" id="dRecheck">Recheck</button></div>` : ""}
      ${a.blend_corrupt ? `<div class="d-missing">🩺 This .blend is damaged (truncated — Blender can't open it).${a.blend_backup
        ? ` A .blend1 backup exists next to it. <button class="d-recheck" id="dRestoreBackup">Restore backup</button>`
        : ` No .blend1 backup was found. Hangar can try to rebuild it — everything saved before the cut-off is salvageable; anything after it is gone. <button class="d-recheck" id="dRepairBlend">Attempt repair</button>`}</div>` : ""}
      <div class="d-format-row">
        <span class="d-format-badge" style="color:${color};border-color:${color}40">${esc(ext)}</span>
        <span class="d-kind-label">${esc(a.kind)}</span>
      </div>
      <div class="d-specs">
        <div><div class="spec-k">Size</div><div class="spec-v">${fmtSize(a.size)}</div></div>
        <div><div class="spec-k">Vertices</div><div class="spec-v">${fmtNum(a.vertices)}</div></div>
        <div><div class="spec-k">Faces</div><div class="spec-v">${fmtNum(a.faces)}</div></div>
        ${a.ext === ".blend" && a.blend_assets != null ? `
        <div><div class="spec-k">Marked assets</div><div class="spec-v">${fmtNum(a.blend_assets)}</div></div>` : ""}
      </div>
      <div id="dMaps"></div>
      ${a.ext === ".blend" ? `<div id="dBlend"></div>` : ""}
      <div class="d-section-label">Tags</div>
      <div class="tag-row" id="tagRow"></div>
      <div class="d-section-label d-details-label">Details
        <button class="d-details-edit" id="dDetailsEdit" title="Edit author, description, license, copyright">✎ Edit</button>
      </div>
      <div id="dDetails" class="d-details"></div>
      <div class="d-section-label">Category</div>
      <div id="dCatRow" class="d-cat-row"></div>
      ${(a.collections || []).length ? `
        <div class="d-section-label">Collections</div>
        <div class="d-collections">${(a.collections || []).map(c =>
          `<span class="chip on" style="border-color:var(--select)">${esc(c)}</span>`).join("")}
        </div>` : ""}
      <div class="d-actions">
        <button class="act" id="favAct">
          <span class="act-ico">${a.favorite ? "★" : "☆"}</span>
          <span class="act-label">${a.favorite ? "Remove from favorites" : "Add to favorites"}</span></button>
        ${canBlender ? `<button class="act primary" id="blenderAct">
          <span class="act-ico">⤴</span> <span class="act-label">Send to Blender</span></button>` : ""}
        ${canBlender ? `<button class="act" id="blenderCursorAct">
          <span class="act-ico">✛</span> <span class="act-label">Send at 3D cursor</span></button>` : ""}
        ${canBlender && a.ext === ".blend" ? `<button class="act" id="blenderLinkAct" title="Keep a live reference to this file instead of copying its data in — edits to the source .blend show up automatically">
          <span class="act-ico">🔗</span> <span class="act-label">Send to Blender (Linked)</span></button>` : ""}
        ${canMaterial ? `<button class="act primary" id="materialAct">
          <span class="act-ico">⬢</span> <span class="act-label">Build material in Blender</span></button>` : ""}
        ${canWorld ? `<button class="act primary" id="worldAct">
          <span class="act-ico">☀</span> <span class="act-label">Set as world HDRI</span></button>` : ""}
        ${canRender ? `<button class="act" id="renderAct">
          <span class="act-ico">◳</span> <span class="act-label">Render preview${blenderReady ? "" : " (Blender not found)"}</span></button>` : ""}
        ${canRender && !blenderReady ? `<button class="act" id="setBlenderAct">
          <span class="act-ico">⚙</span> <span class="act-label">Set Blender path…</span></button>` : ""}
        <button class="act" id="revealAct"><span class="act-ico">⊞</span> Reveal in file manager</button>
        <button class="act" id="copyAct"><span class="act-ico">⧉</span> Copy file path</button>
      </div>
    </div>`;

  // Load preview: 3D viewer for GLB/GLTF/FBX, thumbnail for everything else.
  // Once a thumbnail is cached we show it instantly and make the (heavier) 3D
  // viewer opt-in, so reopening an asset no longer re-generates the model every
  // time. The first open (no thumb yet) loads the viewer, which caches a poster.
  if (VIEWER_EXTS.has(a.ext)) {
    const pv = $("#dPreview");
    const start3D = () => {
      pv.classList.remove("has-poster");
      pv.style.backgroundImage = "";
      pv.innerHTML = "";
      getViewerMod().then(mod => mod.startViewer(pv, a.id, a.ext));
    };
    if (a.has_thumb) {
      pv.classList.add("has-poster");
      pv.style.backgroundImage = `url("${thumbUrl(a.id)}")`;
      pv.innerHTML = `<button class="view-3d" id="view3dBtn" title="Load the interactive 3D model">▸ View in 3D</button>`;
      $("#view3dBtn").onclick = start3D;
    } else {
      start3D();
    }
  } else {
    loadPreview(a);
    // Non-viewer models (USD/USDA/USDC, Alembic…) have no in-browser 3D loader
    // and trimesh can't decode them, so they arrive with no thumbnail. Render
    // one in Blender on demand — ONCE, here on open (never during a grid scroll)
    // — so a preview appears without the background-render lag.
    if (!a.has_thumb && a.kind === "model" && canRender && blenderReady) {
      autoRenderModelPreview(a);
    }
    // .blend embedded thumbnails are 128 px — always blurry at drawer size.
    // Silently upgrade to a full EEVEE render in the background (once per session).
    if (a.ext === ".blend" && canRender && blenderReady) {
      _upgradeBlendPreview(a);
    }
  }

  renderTagEditor(a);
  renderDrawerCategoryEditor(a);
  renderDrawerDetails(a);
  if (a.kind === "texture" || a.kind === "material") renderTextureMaps(a);

  // Re-verify a file flagged inaccessible — a dropped USB/drive that's since been
  // reconnected re-checks live and clears the warning without reopening.
  const recheckBtn = $("#dRecheck");
  if (recheckBtn) recheckBtn.onclick = async () => {
    recheckBtn.disabled = true; recheckBtn.textContent = "Rechecking…";
    let fresh; try { fresh = await api(`assets/${a.id}`); } catch (_) { fresh = null; }
    if (fresh && fresh.exists) {
      toast("File is reachable again.", "success");
      openDrawer(a.id, drawerIdx);          // rebuild the drawer without the warning
    } else {
      recheckBtn.disabled = false; recheckBtn.textContent = "Recheck";
      toast("Still not reachable — check the drive/folder is connected.", "error");
    }
  };

  // Replace a damaged .blend with its .blend1 sibling (verified server-side
  // first; the damaged file is kept as .blend.corrupt).
  const restoreBtn = $("#dRestoreBackup");
  if (restoreBtn) restoreBtn.onclick = async () => {
    restoreBtn.disabled = true; restoreBtn.textContent = "Restoring…";
    let r; try { r = await post(`assets/${a.id}/restore-backup`); } catch (_) { r = null; }
    if (r && r.ok) {
      toast("Restored from the .blend1 backup and verified. The damaged copy was kept as .blend.corrupt.", "success");
      thumbBust[a.id] = Date.now();
      openDrawer(a.id, drawerIdx);          // rebuild without the warning
      refresh();                            // drop it from the damaged-files view
    } else {
      restoreBtn.disabled = false; restoreBtn.textContent = "Restore backup";
      toast((r && r.error) || "Restore failed.", "error");
    }
  };

  // Rebuild a truncated .blend (trim + DNA graft from a same-version donor,
  // verified by actually opening it in Blender before it's swapped in).
  const repairBtn = $("#dRepairBlend");
  if (repairBtn) repairBtn.onclick = async () => {
    repairBtn.disabled = true; repairBtn.textContent = "Repairing…";
    toast("Attempting repair — Blender will verify the result, this can take a minute.");
    let r; try { r = await post(`assets/${a.id}/repair`); } catch (_) { r = null; }
    if (r && r.ok) {
      const what = r.objects >= 0 ? `${r.objects} object${r.objects === 1 ? "" : "s"} recovered` : "verified";
      // Only warn about lost content when whole datablocks had to be dropped to
      // make it load — a clean rebuild discards just the incomplete tail record.
      const partial = r.dropped_ids
        ? ` The last ${r.dropped_ids} datablock${r.dropped_ids === 1 ? "" : "s"} had to be dropped to make it load — check what survived.` : "";
      toast(`Repaired and opened in Blender — ${what}.${partial} ` +
            `${fmtSize(r.lost_bytes)} at the end of the file was beyond saving. ` +
            `The damaged copy was kept as .blend.corrupt.`, "success");
      thumbBust[a.id] = Date.now();
      openDrawer(a.id, drawerIdx);
      refresh();
    } else {
      repairBtn.disabled = false; repairBtn.textContent = "Attempt repair";
      toast((r && r.error) || "Repair failed.", "error");
    }
  };

  $("#favAct").onclick = async () => {
    const r = await post(`assets/${a.id}/favorite`, { value: !a.favorite });
    a.favorite = r.favorite;
    // Update the button + grid in place — the drawer stays open (no rebuild/flash).
    const btn = $("#favAct");
    btn.querySelector(".act-ico").textContent = a.favorite ? "★" : "☆";
    btn.querySelector(".act-label").textContent =
      a.favorite ? "Remove from favorites" : "Add to favorites";
    syncFavoriteInGrid(a.id, a.favorite);
    toast(a.favorite ? "Added to favorites ★" : "Removed from favorites", "success");
  };

  // Run a "send to Blender" action button: disable it, POST, toast the result.
  const wireSend = (id, path, body, sending, idle, okMsg) => {
    const btn = $("#" + id); if (!btn) return;
    const lbl = btn.querySelector(".act-label");
    btn.onclick = async () => {
      btn.disabled = true; lbl.textContent = sending;
      let r; try { r = await post(`assets/${a.id}/${path}`, body); } catch (_) { r = null; }
      btn.disabled = false; lbl.textContent = idle;
      if (r && r.ok) toast(typeof okMsg === "function" ? okMsg(r) : okMsg, "success");
      else toast((r && r.error) || "Couldn't queue for Blender. Is the bridge connected?", "error");
    };
  };

  if (canBlender) {
    wireSend("blenderAct", "send-blender", {}, "Sending…", "Send to Blender",
      "Queued — the Blender bridge will import it.");
    wireSend("blenderCursorAct", "send-blender", { place_at_cursor: true },
      "Sending…", "Send at 3D cursor", "Queued — imports at the 3D cursor.");
    if (a.ext === ".blend") {
      wireSend("blenderLinkAct", "send-blender", { mode: "link" },
        "Sending…", "Send to Blender (Linked)",
        "Queued as a Link — the bridge will keep it referencing this file.");
    }
  }
  if (canMaterial) {
    wireSend("materialAct", "send-material", { to_selection: true },
      "Building…", "Build material in Blender",
      (r) => `Material queued (${(r.maps || []).join(", ") || "base colour"}) — applies to your selection.`);
  }
  if (canWorld) {
    wireSend("worldAct", "send-hdri", {}, "Sending…", "Set as world HDRI",
      "Queued — sets the scene's world lighting.");
  }

  if (canRender) {
    $("#renderAct").onclick = async () => {
      const btn = $("#renderAct"); const lbl = btn.querySelector(".act-label");
      const prev = lbl.textContent; btn.disabled = true;
      lbl.textContent = "Rendering in Blender…";
      toast("Rendering preview — this can take a moment.");
      // force: the explicit button retries even a recorded past failure.
      const r = await post(`assets/${a.id}/render`, { force: true });
      btn.disabled = false; lbl.textContent = prev;
      if (r.ok) {
        thumbBust[a.id] = Date.now();
        // Reload preview + grid thumbnail in place; drawer stays open.
        loadPreview(a);
        const cardImg = $(`#grid .card[data-id="${a.id}"] img`);
        if (cardImg) cardImg.src = thumbUrl(a.id);
        toast("Preview rendered.", "success");
      } else if (r.blender === false) {
        // Blender wasn't found — offer to point Hangar at it right away.
        toast(r.error || "Blender not found.", "error");
        if (confirm((r.error || "Blender wasn't found.") +
            "\n\nSet the path to your Blender executable now?")) {
          setBlenderPath(a.id, idx);
        }
      } else {
        toast(r.error || "Render failed.", "error");
      }
    };
  }

  const setBlenderBtn = $("#setBlenderAct");
  if (setBlenderBtn) setBlenderBtn.onclick = () => setBlenderPath(a.id, idx);

  // Clickable path → open the file with the OS default app.
  const dPath = $("#dPath");
  if (dPath) dPath.onclick = () => openAssetFile(a);

  // Rename the underlying file (keeps its extension and folder).
  const dRename = $("#dRename");
  if (dRename) dRename.onclick = () => renameAsset(a, idx);

  // .blend: list marked assets (names + previews) and missing textures.
  if (a.ext === ".blend") renderBlendInfo(a);

  $("#revealAct").onclick = async () => {
    const r = await post(`assets/${a.id}/reveal`);
    if (r.ok) toast("Opened in file manager.", "success");
    else toast(r.error || "Couldn't open file manager.", "error");
  };

  $("#copyAct").onclick = async () => {
    try {
      await navigator.clipboard.writeText(a.path);
      toast("Path copied to clipboard.", "success");
    } catch (_) {
      // Fallback for non-HTTPS / restricted contexts.
      const ta = document.createElement("textarea");
      ta.value = a.path;
      ta.style.cssText = "position:fixed;opacity:0";
      document.body.appendChild(ta);
      ta.focus(); ta.select();
      try { document.execCommand("copy"); toast("Path copied to clipboard.", "success"); }
      catch (e) { toast("Copy failed — check browser permissions.", "error"); }
      document.body.removeChild(ta);
    }
  };

  if (hasPrev) {
    $("#dPrev").onclick = () => openDrawer(currentAssets[idx - 1].id, idx - 1);
  }
  if (hasNext) {
    $("#dNext").onclick = () => openDrawer(currentAssets[idx + 1].id, idx + 1);
  }

  $("#drawer").classList.add("open");
  $("#scrim").classList.remove("hidden");
}

function renderTagEditor(a) {
  const row = $("#tagRow");
  const current = new Set((a.tags || []).map((t) => t.name));
  row.innerHTML = "";
  for (const t of allTags) {
    const chip = document.createElement("span");
    chip.className = "chip" + (current.has(t.name) ? " on" : "");
    chip.innerHTML = `<span class="tdot" style="background:${safeColor(t.color)}"></span>${esc(t.name)}`;
    chip.onclick = async () => {
      if (current.has(t.name)) current.delete(t.name); else current.add(t.name);
      await post(`assets/${a.id}/tags`, { tags: [...current] });
      a.tags = [...current].map((n) => allTags.find((x) => x.name === n) || { name: n, color: "#8A8F9A" });
      renderTagEditor(a); refresh();
    };
    row.appendChild(chip);
  }
  const add = document.createElement("span");
  add.className = "chip"; add.style.borderStyle = "dashed";
  add.textContent = "+ new tag";
  add.onclick = async () => {
    const name = prompt("Tag name:");
    if (!name) return;
    await post("tags", { name });
    allTags = (await api("state")).tags;
    current.add(name.trim());
    await post(`assets/${a.id}/tags`, { tags: [...current] });
    a.tags = [...current].map((n) => allTags.find((x) => x.name === n) || { name: n, color: "#8A8F9A" });
    renderTagEditor(a); refresh();
  };
  row.appendChild(add);
}

let allCategories = [];
let categoryFolders = [];
let categoryAuthors = [];

// File-level metadata (author/description/license/copyright) — stored in Hangar
// for any asset, no marking needed. Shows the fields (—  when unset) with an
// Edit button; the search box also matches author/description.
function renderDrawerDetails(a) {
  const box = $("#dDetails");
  if (!box) return;
  const rows = [
    ["Author", a.author],
    ["Description", a.description],
    ["License", a.license],
    ["Copyright", a.copyright],
  ];
  box.innerHTML = rows.map(([k, v]) =>
    `<div class="d-detail"><span class="d-detail-k">${k}</span>` +
    `<span class="d-detail-v${v ? "" : " unset"}` +
    `${k === "Author" && v ? " d-detail-link" : ""}">${v ? esc(v) : "—"}</span></div>`
  ).join("");
  const link = box.querySelector(".d-detail-link");
  if (link) {
    link.title = `Show everything by ${a.author}`;
    link.onclick = () => filterByAuthor(a.author);
  }
  const edit = $("#dDetailsEdit");
  if (edit) edit.onclick = () => openDetailsEditor(a);
}

function openDetailsEditor(a) {
  document.querySelector(".meta-overlay")?.remove();
  const ov = document.createElement("div");
  ov.className = "meta-overlay";
  ov.innerHTML =
    `<div class="meta-card">
       <div class="meta-title">Details — ${esc(a.name)}</div>
       <label class="meta-field"><span>Author</span><input class="meta-in" id="dAuthor" type="text"></label>
       <label class="meta-field"><span>Description</span><textarea class="meta-in" id="dDesc" rows="2"></textarea></label>
       <label class="meta-field"><span>License</span><input class="meta-in" id="dLicense" type="text"></label>
       <label class="meta-field"><span>Copyright</span><input class="meta-in" id="dCopyright" type="text"></label>
       <div class="meta-actions">
         <button class="meta-btn" id="dCancel">Cancel</button>
         <button class="meta-btn meta-save" id="dSave">Save</button>
       </div>
       <div class="meta-note">Stored in Hangar for this file — searchable, no Blender needed.</div>
     </div>`;
  document.body.appendChild(ov);
  ov.querySelector("#dAuthor").value = a.author || "";
  ov.querySelector("#dDesc").value = a.description || "";
  ov.querySelector("#dLicense").value = a.license || "";
  ov.querySelector("#dCopyright").value = a.copyright || "";
  const close = () => ov.remove();
  ov.addEventListener("mousedown", (e) => { if (e.target === ov) close(); });
  ov.querySelector("#dCancel").onclick = close;
  ov.querySelector("#dSave").onclick = async () => {
    const save = ov.querySelector("#dSave");
    save.disabled = true; save.textContent = "Saving…";
    const payload = {
      author: ov.querySelector("#dAuthor").value.trim(),
      description: ov.querySelector("#dDesc").value.trim(),
      license: ov.querySelector("#dLicense").value.trim(),
      copyright: ov.querySelector("#dCopyright").value.trim(),
    };
    let r;
    try { r = await post(`assets/${a.id}/details`, payload); }
    catch (_) { r = null; }
    if (!r || !r.ok) {
      save.disabled = false; save.textContent = "Save";
      toast((r && r.error) || "Couldn't save details.", "error");
      return;
    }
    Object.assign(a, payload);
    close();
    toast("Details saved.", "success");
    if (drawerAssetId === a.id) renderDrawerDetails(a);
  };
}

function renderDrawerCategoryEditor(a) {
  const row = $("#dCatRow");
  if (!row) return;
  const current = new Set(a.categories || []);
  row.innerHTML = "";
  for (const c of allCategories) {
    const chip = document.createElement("span");
    chip.className = "chip cat-chip" + (current.has(c.name) ? " on" : "");
    chip.innerHTML = `${c.icon ? `<span class="cat-ico">${esc(c.icon)}</span>` : ""}${esc(c.name)}`;
    chip.title = current.has(c.name) ? "Click to remove from this category" : "Click to move to this category";
    chip.onclick = async () => {
      const add = !current.has(c.name);
      await post(`assets/${a.id}/category`, { category: c.name, add });
      // A category is exclusive (a move): adding lands the asset in only this
      // one; removing leaves it uncategorised.
      a.categories = add ? [c.name] : [];
      renderDrawerCategoryEditor(a);
      loadState();
    };
    row.appendChild(chip);
  }
  const add = document.createElement("span");
  add.className = "chip"; add.style.borderStyle = "dashed";
  add.textContent = "+ new";
  add.onclick = async () => {
    const name = prompt("Category name (e.g. Vehicles):"); if (!name) return;
    const icon = prompt("Icon (emoji, optional — press Cancel to skip):") || "";
    await post("categories", { name, icon });
    allCategories = (await api("state")).categories || [];
    await post(`assets/${a.id}/category`, { category: name.trim(), add: true });
    a.categories = [name.trim()];   // exclusive move
    renderDrawerCategoryEditor(a);
    loadState();
  };
  row.appendChild(add);
}

// Texture sets bundle several maps (diffuse, normal, roughness…). Show them all
// as a compact list under the preview; clicking a map swaps the preview image.
async function renderTextureMaps(a) {
  const host = $("#dMaps");
  if (!host) return;
  const r = await api(`assets/${a.id}/set`);
  const members = r.members || [];
  recordThumbMtimes(members);
  if (members.length <= 1) return;  // a lone texture isn't a set — nothing to show
  host.innerHTML =
    `<div class="d-section-label">Maps · ${members.length}</div>` +
    `<div class="d-maps">` +
    members.map((m) => {
      const role = m.map_role || "other";
      const mext = m.ext.replace(".", "").toUpperCase();
      const active = m.id === a.id ? " active" : "";
      return `<button class="map-row${active}" data-id="${m.id}" title="${esc(m.path)}">
        <img class="map-thumb" src="${thumbUrl(m.id)}" alt="" loading="lazy" />
        <span class="map-role">${esc(role)}</span>
        <span class="map-ext">${esc(mext)}</span>
        <span class="map-size">${fmtSize(m.size)}</span>
      </button>`;
    }).join("") +
    `</div>`;
  host.querySelectorAll(".map-row").forEach((btn) => {
    btn.onclick = () => {
      const id = Number(btn.dataset.id);
      const pv = new Image();
      pv.onload = () => {
        const ph = $("#dPreview");
        if (ph) { ph.innerHTML = ""; ph.appendChild(pv); }
      };
      pv.src = thumbUrl(id);
      host.querySelectorAll(".map-row").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
    };
  });
}

function closeDrawer() {
  destroyViewerIfActive();
  $("#drawer").classList.remove("open");
  $("#scrim").classList.add("hidden");
  drawerIdx = -1;
  drawerAssetId = null;
}

function isDrawerOpen() { return $("#drawer").classList.contains("open"); }

// True when focus is in a text field — so shortcuts don't hijack typing.
function isTyping(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}

// ---- Blender path ---------------------------------------------------------
// Lets the user point Hangar at their Blender executable when auto-discovery
// failed, so on-demand "Render preview" works. Re-opens the drawer on success
// so the button state (and blender_render flag) refreshes.
async function setBlenderPath(reopenId, reopenIdx) {
  const eg = navigator.platform.startsWith("Win")
    ? "e.g. C:\\Program Files\\Blender Foundation\\Blender 4.2\\blender.exe"
    : "e.g. /usr/bin/blender  or  /Applications/Blender.app/Contents/MacOS/Blender";
  const path = prompt("Full path to your Blender executable:\n" + eg);
  if (path === null) return;
  const r = await post("settings/blender", { path: path.trim() });
  if (r.ok && r.available) {
    toast("Blender path set — render away.", "success");
    if (reopenId != null) openDrawer(reopenId, reopenIdx);
  } else if (r.ok) {
    toast("Saved, but that file isn't a working Blender.", "error");
  } else {
    toast(r.error || "That path doesn't exist.", "error");
  }
}

// ---- folder picking + scanning -------------------------------------------
async function chooseFolder() {
  if (window.pywebview && window.pywebview.api && window.pywebview.api.pick_folder) {
    try { return await window.pywebview.api.pick_folder(); } catch (e) { /* fall through */ }
  }
  const r = await post("pick-folder");
  if (r && r.path) return r.path;
  if (r && r.cancelled) return null;
  if (r && r.error) toast(r.error, "error");
  return prompt("Paste the full path to an asset folder:") || null;
}

function startScanPolling(warmOnly = false) {
  if (state.scanTimer) return;
  // warmOnly = boot-time pre-baking with no fresh index, so skip the
  // "indexed N assets" toast but still show the progress bar.
  state.wasScanning = !warmOnly;
  $("#rescanBtn").disabled = true;
  state.scanTimer = setInterval(pollScan, 350);
  pollScan();
}

let _scanPollFails = 0;
let _scanLastStateLoad = 0;
let _lastWarmPaint = -1;

async function pollScan() {
  let s;
  try {
    s = await api("scan/status");
    _scanPollFails = 0;
  } catch (_) {
    // Transient server hiccups just retry; a dead server must not leave this
    // 350ms interval throwing forever with the scan pill stuck on "running".
    if (++_scanPollFails >= 8) {
      clearInterval(state.scanTimer); state.scanTimer = null;
      Tasks.done("scan");
      $("#rescanBtn").disabled = false;
      toast("Lost contact with the server during the scan.", "error");
    }
    return;
  }
  const warm = s.warm || {};
  if (s.running) {
    Tasks.set("scan", { label: `Indexing ${s.library || "library"}`,
                        detail: `${s.scanned.toLocaleString()}/${s.total.toLocaleString()} files`,
                        pct: s.pct });
    // The sidebar (kinds/categories/authors/libraries) is rebuilt from scratch
    // by loadState — every 2s is plenty; every 350ms tick made scans janky.
    if (Date.now() - _scanLastStateLoad > 2000) {
      _scanLastStateLoad = Date.now();
      await loadState();
    }
  } else if (warm.running) {
    // Indexing is done; previews are now pre-baking in the background. Keep the
    // bar up so the user sees thumbnails filling in rather than a frozen grid.
    if (state.wasScanning) {
      state.wasScanning = false;
      toast(`Indexed ${s.indexed.toLocaleString()} assets — checking previews…`, "success");
      refresh();
    }
    Tasks.set("scan", { label: "Generating missing previews", done: warm.done,
                        total: warm.total, pct: warm.pct, file: warm.current });
    // Periodically repaint so freshly-baked thumbnails replace badge tiles.
    // Guard on the counter having *moved*: a slow bake keeps warm.done sitting
    // on a multiple of 40 across many 350ms ticks, which used to re-fire a
    // full grid refetch+rebuild several times a second.
    if (warm.done !== _lastWarmPaint && warm.done % 40 === 0) {
      _lastWarmPaint = warm.done;
      refresh();
    }
  } else {
    clearInterval(state.scanTimer); state.scanTimer = null;
    Tasks.done("scan");
    $("#rescanBtn").disabled = false;
    if (state.wasScanning) {
      state.wasScanning = false;
      toast(`Done — ${s.indexed.toLocaleString()} assets indexed`, "success");
    }
    // Files on a disconnected drive are skipped, not attempted — say so once
    // instead of looking like previews are being generated for absent files.
    if (warm.offline) {
      toast(`${warm.offline.toLocaleString()} preview${warm.offline === 1 ? "" : "s"} ` +
            `skipped — their library folder isn't connected. They'll generate ` +
            `when it's back.`);
    }
    // USD/FBX/Alembic need Blender to preview — if the warm pass couldn't find
    // it, say so once instead of leaving the user with silent blank tiles.
    if (warm.failed && !warm.blender) {
      toast(`${warm.failed} model${warm.failed === 1 ? "" : "s"} need Blender to ` +
            `preview (USD/FBX/Alembic). Set its path in ⚙ to enable them.`, "error");
    }
    refresh();  // final repaint to pick up the last baked previews
  }
}

// ---- events ---------------------------------------------------------------
$("#addFolderBtn").onclick = async () => {
  const path = await chooseFolder();
  if (!path) return;
  const r = await post("libraries", { path });
  if (r.error) { toast(r.error, "error"); return; }
  await loadState();
  if (r.scanning) startScanPolling();
  else toast("Folder added. A scan is already running; use Rescan all when it finishes.", "success");
};

$("#rescanBtn").onclick = async () => {
  const r = await post("scan");
  if (r.error) { toast(r.error, "error"); return; }
  if (r.scanning) startScanPolling();
};

// ---- diagnostics / logs ---------------------------------------------------
async function openDiagnostics() {
  const ta = $("#diagText");
  ta.value = "Loading…";
  $("#diagModal").classList.remove("hidden");
  refreshFarm();
  if (_farmPoll) clearInterval(_farmPoll);
  _farmPoll = setInterval(() => {
    if ($("#diagModal").classList.contains("hidden")) { clearInterval(_farmPoll); _farmPoll = null; return; }
    refreshFarm();
  }, 2000);
  try {
    const d = await api("diagnostics");
    const parts = [d.info, ""];
    for (const [name, text] of Object.entries(d.logs || {})) {
      parts.push(`===== ${name} =====`, (text || "(empty)").trim(), "");
    }
    ta.value = parts.join("\n");
  } catch (e) {
    ta.value = "Couldn't load diagnostics: " + e;
  }
}

// ---- render farm panel ----------------------------------------------------
let _farmPoll = null;
async function refreshFarm() {
  let d;
  try { d = await api("farm/workers"); } catch (_) { return; }
  $("#farmChunkVal").textContent = d.chunk;
  const box = $("#farmWorkers");
  if (!d.workers.length) {
    box.innerHTML = `<div class="farm-empty">No workers connected.</div>`;
    return;
  }
  box.innerHTML = d.workers.map((w) => `
    <div class="farm-worker${w.online ? "" : " offline"}">
      <span class="fw-dot"></span>
      <span class="fw-name" title="${esc(w.id)}">${esc(w.name)}</span>
      <span class="fw-gpu" title="${esc(w.gpu)}">${esc(w.gpu)}</span>
      <span class="fw-stats">${w.claimed ? w.claimed + " active · " : ""}${w.done} done${w.failed ? " · " + w.failed + " failed" : ""}</span>
    </div>`).join("");
}
async function _setFarmChunk(delta) {
  const cur = parseInt($("#farmChunkVal").textContent, 10) || 30;
  const next = Math.max(1, Math.min(500, cur + delta));
  try {
    const r = await post("farm/chunk", { chunk: next });
    if (r && r.ok) $("#farmChunkVal").textContent = r.chunk;
  } catch (_) { /* ignore */ }
}
$("#farmChunkUp").onclick = () => _setFarmChunk(+5);
$("#farmChunkDown").onclick = () => _setFarmChunk(-5);
// Download the standalone render-worker bundle (pre-filled with this Hangar's
// address) to copy onto another machine — no full app install needed.
const _farmDl = $("#farmDownload");
if (_farmDl) _farmDl.onclick = () => { window.location.href = "/api/farm/worker-download"; };
// ---- in-app updater -------------------------------------------------------
let _updateInfo = null;
let _updatePoll = null;
let _updateReady = false;   // download finished, exe ready to launch

function _fmtSize(bytes) {
  if (!bytes) return "";
  const mb = bytes / 1048576;
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;
}

async function checkForUpdate() {
  try {
    const u = await api("update/check");
    if (!u || !u.ok || !u.update_available) return;
    _updateInfo = u;
    const pill = $("#updatePill");
    pill.textContent = `⬆ Update to v${u.latest}`;
    pill.classList.remove("hidden");
    // One click downloads in the background, then turns into a Restart button.
    pill.onclick = beginBackgroundUpdate;
  } catch (_) { /* offline — no banner */ }
}
function openUpdateModal() {
  if (!_updateInfo) return;
  $("#updateTitle").textContent = `Update available — v${_updateInfo.latest}`;
  const size = _fmtSize(_updateInfo.asset_size);
  const sub = _updateInfo.mode === "delta"
    ? `You're on v${_updateInfo.current}. Your install's runtime hasn't changed, so this ` +
      `only downloads the small app update${size ? ` (${size})` : ""} and reuses the rest of ` +
      `your current install (left untouched) — then you can launch it.`
    : `You're on v${_updateInfo.current}. This downloads${size ? ` (${size})` : ""} and unpacks ` +
      `v${_updateInfo.latest} into a new folder (your current install is left untouched), then ` +
      `you can launch it.`;
  $("#updateSub").textContent = sub;
  $("#updateNotes").value = (_updateInfo.notes || "Release notes unavailable.").trim();
  const btn = $("#updateDownloadBtn");
  if (_updateReady) {
    // Already downloaded — show the Restart button, not a fresh download prompt.
    $("#updateProgress").classList.add("hidden");
    $("#updateLaunchBtn").classList.remove("hidden");
    btn.disabled = true; btn.textContent = "Downloaded ✓";
  } else if (_updatePoll) {
    // A download is running in the background — show its progress.
    $("#updateProgress").classList.remove("hidden");
    $("#updateLaunchBtn").classList.add("hidden");
    btn.disabled = true; btn.textContent = "Downloading…";
  } else {
    $("#updateProgress").classList.add("hidden");
    $("#updateLaunchBtn").classList.add("hidden");
    btn.disabled = false; btn.textContent = "Download & install";
  }
  $("#updateModal").classList.remove("hidden");
}
// Closing the modal must NOT stop the download — it keeps running in the
// background and the status-bar pill tracks it, turning into a Restart button
// when it's ready. So we leave _updatePoll alone here.
$("#updateClose").onclick = () => { $("#updateModal").classList.add("hidden"); };
$("#updateModal").onclick = (e) => { if (e.target.id === "updateModal") $("#updateClose").onclick(); };

function _setPill(text, handler) {
  const pill = $("#updatePill");
  pill.textContent = text;
  pill.classList.remove("hidden");
  pill.onclick = handler;
}

// Show the background download in the status bar's task strip.
function _updateStatusBar(pct, stage) {
  Tasks.set("update", { label: stage === "copying"
      ? `Reusing current install for v${_updateInfo.latest}`
      : `Downloading update v${_updateInfo.latest}`, pct });
}
function _clearUpdateStatusBar() {
  Tasks.done("update");
}

function startUpdatePolling() {
  if (_updatePoll) clearInterval(_updatePoll);
  _updatePoll = setInterval(async () => {
    let s; try { s = await api("update/status"); } catch (_) { return; }
    const pct = s.pct || 0;
    $("#updateFill").style.width = pct + "%";       // modal bar (if open)
    $("#updatePct").textContent = pct + "%";
    if (s.done) {
      clearInterval(_updatePoll); _updatePoll = null;
      _clearUpdateStatusBar();
      _updateReady = true;
      const btn = $("#updateDownloadBtn");
      btn.textContent = "Downloaded ✓"; btn.disabled = true;
      if (s.exe) $("#updateLaunchBtn").classList.remove("hidden");
      _setPill(`⟳ Restart to finish v${_updateInfo.latest}`, launchUpdate);
      toast(`v${_updateInfo.latest} is ready — click Restart when you're ready.`, "success");
    } else if (s.error) {
      clearInterval(_updatePoll); _updatePoll = null;
      _clearUpdateStatusBar();
      const btn = $("#updateDownloadBtn");
      btn.disabled = false; btn.textContent = "Retry download";
      $("#updateProgress").classList.add("hidden");
      // Keep the pill as a one-click RETRY of the background download, rather than
      // dropping back to the manual "Download & install" modal — a single failed
      // auto-download (e.g. a transient GitHub hiccup) shouldn't undo auto-update.
      _setPill(`⟳ Retry update to v${_updateInfo.latest}`, beginBackgroundUpdate);
      toast("Update download failed (" + s.error + ") — click the pill to retry.", "error");
    } else {
      // Still downloading — show it on the status bar AND keep the always-visible
      // pill in sync so the user can close the modal and keep working.
      _updateStatusBar(pct, s.stage);
      const pillText = s.stage === "copying"
        ? `⟳ Preparing v${_updateInfo.latest}…`
        : `⬇ Downloading v${_updateInfo.latest}… ${pct}%`;
      _setPill(pillText, openUpdateModal);
    }
  }, 500);
}

// Kick off (or resume) the download in the background — no modal step. Used by
// the manual "Check for updates" button and the status-bar pill, so the user
// just gets a "Restart to finish" button once it's downloaded.
async function _ensureUpdateAssetUrl() {
  if (!_updateInfo || _updateInfo.asset_url) return !!(_updateInfo && _updateInfo.asset_url);
  try {
    const fresh = await api("update/check");
    if (fresh && fresh.ok && fresh.update_available) _updateInfo = fresh;
  } catch (_) {}
  return !!(_updateInfo && _updateInfo.asset_url);
}

async function beginBackgroundUpdate() {
  if (!_updateInfo) return;
  if (_updateReady) { launchUpdate(); return; }      // already downloaded → restart now
  if (_updatePoll) { openUpdateModal(); return; }    // already downloading → show progress
  if (!(await _ensureUpdateAssetUrl())) {             // no build attached → open releases page
    window.open(_updateInfo.html_url || "https://github.com/4s0ck3t/Hangar/releases", "_blank");
    return;
  }
  const started = await post("update/download", {
    url: _updateInfo.asset_url, name: _updateInfo.asset_name, version: _updateInfo.latest,
    mode: _updateInfo.mode,
  });
  if (!started || started.ok === false) {
    toast((started && started.error) || "Update download failed.", "error");
    _setPill(`⟳ Retry update to v${_updateInfo.latest}`, beginBackgroundUpdate);
    return;
  }
  startUpdatePolling();
  _setPill(`⬇ Downloading v${_updateInfo.latest}… 0%`, openUpdateModal);
  const sizeNote = _updateInfo.mode === "delta" ? ` (small update, ${_fmtSize(_updateInfo.asset_size)})` : "";
  toast(`Downloading v${_updateInfo.latest} in the background${sizeNote}…`, "success");
}

async function startUpdateDownload() {
  if (!_updateInfo) return;
  if (!(await _ensureUpdateAssetUrl())) { window.open(_updateInfo.html_url || "https://github.com/4s0ck3t/Hangar/releases", "_blank"); return; }
  const btn = $("#updateDownloadBtn");
  btn.disabled = true; btn.textContent = "Downloading…";
  $("#updateProgress").classList.remove("hidden");
  const started = await post("update/download", {
    url: _updateInfo.asset_url, name: _updateInfo.asset_name, version: _updateInfo.latest,
    mode: _updateInfo.mode,
  });
  if (!started || started.ok === false) {
    btn.disabled = false; btn.textContent = "Retry download";
    $("#updateProgress").classList.add("hidden");
    toast((started && started.error) || "Update download failed.", "error");
    return;
  }
  startUpdatePolling();
}
$("#updateDownloadBtn").onclick = startUpdateDownload;

async function launchUpdate() {
  const r = await post("update/launch");
  if (r.ok) {
    toast("Restarting into the new version...", "success");
    setTimeout(() => { try { window.close(); } catch (_) {} }, 120);
  } else toast((r && r.error) || "Couldn't launch - open Hangar files and run it.", "error");
}
// Manual "Check for updates" — explicit feedback for every outcome so it's
// never a mystery whether a check ran (unlike the silent boot-time check).
async function manualCheckUpdate() {
  const btn = $("#checkUpdateBtn");
  const prev = btn.textContent;
  btn.disabled = true; btn.textContent = "Checking…";
  let u;
  // Manual checks may refresh GitHub, but the server enforces a short cooldown
  // so repeated clicks do not burn through GitHub's unauthenticated API limit.
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 30000);
  try {
    u = await api("update/check?force=1&manual=1", { signal: controller.signal });
  } catch (e) {
    u = null;
  } finally {
    clearTimeout(timer);
    btn.disabled = false; btn.textContent = prev;
  }
  if (!u || !u.ok) {
    toast((u && u.error) || (timedOut
      ? "GitHub took too long to answer. Try again in a moment."
      : "Couldn't reach GitHub to check for updates."), "error");
    return;
  }
  if (u.update_available) {
    _updateInfo = u;
    _updateReady = false;
    _setPill(`⬆ Update to v${u.latest}`, openUpdateModal);
    toast(`Update v${u.latest} is available.`, "success");
    openUpdateModal();
  } else {
    const note = u.cached && u.retry_after
      ? ` Cached to avoid GitHub rate limits; fresh check available in ${Math.ceil(u.retry_after / 60)} min.`
      : "";
    toast(`You're on the latest version (v${u.current}).${note}`, "success");
  }
}
$("#checkUpdateBtn").onclick = manualCheckUpdate;
const _viewBackBtn = $("#viewBackBtn");
if (_viewBackBtn) _viewBackBtn.onclick = () => goView(-1);
const _viewForwardBtn = $("#viewForwardBtn");
if (_viewForwardBtn) _viewForwardBtn.onclick = () => goView(1);
function updateDupBtn() {
  const b = $("#dupBtn");
  if (b) b.classList.toggle("active", state.filter.duplicates);
}
function updateDupPackBtn() {
  const b = $("#dupPackBtn");
  if (b) b.classList.toggle("active", state.filter.duplicatePacks);
}
function updateOrganiseBtn() {
  const b = $("#organiseBtn");
  if (b) b.classList.toggle("active", state.filter.organiseDisk);
}
$("#dupBtn").onclick = async () => {
  const on = !state.filter.duplicates;
  resetFilter();                 // duplicates is a standalone view
  state.filter.duplicates = on;
  state.search = ""; const s = $("#search"); if (s) s.value = "";
  updateDupBtn();
  if (on) await ensureDupIndex();   // hash new/changed files before querying
  refresh();
};
const _dupPackBtn = $("#dupPackBtn");
if (_dupPackBtn) _dupPackBtn.onclick = () => {
  const on = !state.filter.duplicatePacks;
  resetFilter();                 // duplicate packs is a standalone cleanup view
  state.filter.duplicatePacks = on;
  state.search = ""; const s = $("#search"); if (s) s.value = "";
  updateDupPackBtn();
  refresh();
};
const _organiseBtn = $("#organiseBtn");
if (_organiseBtn) _organiseBtn.onclick = () => {
  const on = !state.filter.organiseDisk;
  resetFilter();
  state.filter.organiseDisk = on;
  state.search = ""; const s = $("#search"); if (s) s.value = "";
  updateOrganiseBtn();
  refresh();
};

// Content-duplicate detection happens server-side (files whose sizes collide
// get content-hashed, results cached in the DB). Kick the pass and wait for it,
// narrating progress in the header — instant once the library has been hashed.
async function ensureDupIndex() {
  renderGridSkeleton();
  let s;
  try { s = await api("duplicates/scan", { method: "POST" }); } catch (_) { return; }
  while (s && s.running && state.filter.duplicates) {
    $("#activeFilter").textContent = s.total
      ? `⧉ Comparing file contents… ${s.done}/${s.total}`
      : "⧉ Comparing file contents…";
    await new Promise((r) => setTimeout(r, 400));
    try { s = await api("duplicates/status"); } catch (_) { return; }
  }
}
function updateNoAuthorBtn() {
  const b = $("#noAuthorBtn");
  if (b) b.classList.toggle("active", state.filter.noAuthor);
}
const _noAuthorBtn = $("#noAuthorBtn");
if (_noAuthorBtn) _noAuthorBtn.onclick = () => {
  const on = !state.filter.noAuthor;
  resetFilter();                 // "no author" is a standalone view
  state.filter.noAuthor = on;
  state.search = ""; const s = $("#search"); if (s) s.value = "";
  updateNoAuthorBtn();
  refresh();
};
function updateLinkedBtn() {
  const b = $("#linkedBtn");
  if (b) b.classList.toggle("active", state.filter.linked);
}
const _linkedBtn = $("#linkedBtn");
if (_linkedBtn) _linkedBtn.onclick = () => {
  const on = !state.filter.linked;
  resetFilter();                 // "linked" is a standalone view
  state.filter.linked = on;
  state.search = ""; const s = $("#search"); if (s) s.value = "";
  updateLinkedBtn();
  refresh();
};
function updateHealthBtn() {
  const b = $("#healthBtn");
  if (b) {
    b.classList.toggle("active", state.filter.corrupt);
    const c = appCounts || {};
    const parts = [
      `${c.blend_packed_texture_maps || 0} packed texture maps`,
      `${c.blend_packed_hdris || 0} packed HDRIs`,
      `${c.blend_external_texture_maps || 0} linked texture maps`,
      `${c.blend_external_hdris || 0} linked HDRIs`,
    ];
    b.title = `Check every .blend file's structure and refresh image health counts. ${parts.join(", ")}.`;
  }
  // "Repair all" / "Restore from folder" only make sense inside the
  // damaged-files view.
  const r = $("#repairAllBtn");
  if (r) r.classList.toggle("hidden", !state.filter.corrupt);
  const rs = $("#restoreSourceBtn");
  if (rs) rs.classList.toggle("hidden", !state.filter.corrupt);
  updateHealthSummaryBanner();
}

// Persistent banner above the damaged-files grid: live per-file progress while
// a Repair-all run is going (self-repolls, so re-entering the view mid-run
// picks it back up), and the last run's outcome — with every failure and its
// reason — afterwards. The server stores the summary, so it survives restarts;
// a fleeting toast is not the record of a multi-minute batch.
let _hsPolling = false;
function _hsRepoll() {
  if (_hsPolling) return;
  _hsPolling = true;
  setTimeout(() => { _hsPolling = false; updateHealthSummaryBanner(); }, 800);
}
function _repairSummaryHtml(last) {
  const when = last.finished_at
    ? new Date(last.finished_at * 1000).toLocaleString() : "";
  let html = `🛠 Last repair run${when ? ` <span class="hs-dim">(${esc(when)})</span>` : ""}: ` +
    `<b>${last.restored}</b> restored from .blend1, <b>${last.repaired}</b> rebuilt` +
    `<span class="${last.failed ? "hs-fail" : ""}">, <b>${last.failed}</b> beyond saving</span>.`;
  if (last.failed && last.failures && last.failures.length) {
    html += `<div class="hs-dim">These couldn't be fixed — restore them from their asset packs, or point 📂 Restore from folder… at a recovery copy:</div><ul>`;
    html += last.failures.map((f) =>
      `<li><b>${esc(baseName(f.path))}</b> <span class="hs-dim" title="${esc(f.path)}">${esc(f.error)}</span></li>`).join("");
    html += `</ul>`;
  }
  return html;
}
function _restoreSummaryHtml(last) {
  const when = last.finished_at
    ? new Date(last.finished_at * 1000).toLocaleString() : "";
  const parts = [];
  if (last.replaced) parts.push(`<b>${last.replaced}</b> damaged file${last.replaced === 1 ? "" : "s"} replaced`);
  if (last.recovered) parts.push(`<b>${last.recovered}</b> lost file${last.recovered === 1 ? "" : "s"} brought back`);
  if (last.upgraded) parts.push(`<b>${last.upgraded}</b> rebuilt file${last.upgraded === 1 ? "" : "s"} upgraded to full copies`);
  if (last.already_ok) parts.push(`${last.already_ok} already fine`);
  if (!parts.length) parts.push("nothing needed replacing");
  let html = `📂 Last restore from <b title="${esc(last.source || "")}">${esc(baseName(last.source || "") || last.source || "recovery folder")}</b>` +
    `${when ? ` <span class="hs-dim">(${esc(when)})</span>` : ""}: ${parts.join(", ")}` +
    `<span class="${last.failed ? "hs-fail" : ""}">${last.failed ? `, <b>${last.failed}</b> still broken` : ""}</span>.`;
  if (last.cleaned) html += ` <span class="hs-dim">Cleaned up ${last.cleaned} leftover .corrupt cop${last.cleaned === 1 ? "y" : "ies"}.</span>`;
  if (last.dup_sources) {
    html += `<div class="hs-dim">⚠ ${last.dup_sources} of the recovered files exist in more than one copy on the source` +
      ((last.dup_examples || []).length
        ? ` (e.g. ${last.dup_examples.slice(0, 3).map((d) => `${esc(d.name)} ×${d.count}`).join(", ")})`
        : "") + ` — the copy matching the library's folder layout was used.</div>`;
  }
  if (last.extra_sources) {
    const ex = (last.extra_examples || []).slice(0, 5).map(baseName).map(esc).join(", ");
    html += `<div class="hs-dim">📦 ${last.extra_sources} recovered .blend file${last.extra_sources === 1 ? "" : "s"} aren't in this library at all${ex ? ` (e.g. ${ex})` : ""} — worth a look so nothing rescued gets left behind.</div>`;
  }
  if (last.failed && last.failures && last.failures.length) {
    html += `<div class="hs-dim">No healthy copy was found for:</div><ul>`;
    html += last.failures.map((f) =>
      `<li><b>${esc(baseName(f.path))}</b> <span class="hs-dim" title="${esc(f.path)}">${esc(f.error)}</span></li>`).join("");
    html += `</ul>`;
  }
  return html;
}
async function updateHealthSummaryBanner() {
  const el = $("#healthSummary");
  if (!el) return;
  if (!state.filter.corrupt) { el.classList.add("hidden"); return; }
  let st = null, rst = null;
  try { st = await api("blend-health/repair-status"); } catch (_) { /* keep null */ }
  try { rst = await api("blend-health/restore-source/status"); } catch (_) { /* keep null */ }
  if (!state.filter.corrupt) { el.classList.add("hidden"); return; }  // view changed mid-fetch
  if (!st && !rst) { el.classList.add("hidden"); return; }
  if (rst && rst.running) {
    el.innerHTML = rst.phase === "indexing"
      ? `📂 Searching the recovery folder… <b>${rst.indexed.toLocaleString()}</b> .blend files found ` +
        `<span class="hs-dim">${esc(rst.current || "")}</span>`
      : `📂 Restoring from recovery folder… <b>${rst.done}</b>/${rst.total} ` +
        `<span class="hs-dim">${esc(baseName(rst.current || ""))} — replaced ${rst.replaced + rst.recovered + rst.upgraded}, ` +
        `still broken ${rst.failed}</span>`;
    el.classList.remove("hidden");
    _hsRepoll();
    return;
  }
  if (st && st.running) {
    el.innerHTML = `🛠 Fixing damaged files… <b>${st.done}</b>/${st.total} ` +
      `<span class="hs-dim">${esc(baseName(st.current || ""))} — restored ${st.restored}, ` +
      `rebuilt ${st.repaired}, beyond saving ${st.failed}</span>`;
    el.classList.remove("hidden");
    _hsRepoll();
    return;
  }
  // Neither running — show whichever run finished most recently.
  const rlast = st && (st.finished_at ? st : st.last);
  const slast = rst && (rst.finished_at ? rst : rst.last);
  const rOk = rlast && rlast.total, sOk = slast && slast.total;
  if (!rOk && !sOk) { el.classList.add("hidden"); return; }
  const pickRestore = sOk && (!rOk || (slast.finished_at || 0) >= (rlast.finished_at || 0));
  el.innerHTML = pickRestore ? _restoreSummaryHtml(slast) : _repairSummaryHtml(rlast);
  el.classList.remove("hidden");
}
// File health: verify every .blend's structure server-side (catches files an
// interrupted save truncated — the ones Blender rejects with "Missing DNA
// block"), then show the damaged ones as a standalone view.
const _healthBtn = $("#healthBtn");
if (_healthBtn) _healthBtn.onclick = async () => {
  const on = !state.filter.corrupt;
  resetFilter();                 // damaged-files is a standalone view
  state.filter.corrupt = on;
  state.search = ""; const s = $("#search"); if (s) s.value = "";
  updateHealthBtn();
  if (!on) { refresh(); return; }
  renderGridSkeleton();
  let st;
  try { st = await api("blend-health/scan", { method: "POST" }); } catch (_) { refresh(); return; }
  // Keep polling even if the user clicks away mid-scan — the check keeps
  // running server-side, and the status-bar pill is where they track it.
  try {
    while (st && st.running) {
      Tasks.set("health", { label: "🩺 Checking .blend files",
                            done: st.done, total: st.total });
      if (state.filter.corrupt) {
        $("#activeFilter").textContent =
          `🩺 Checking .blend files… ${st.done}/${st.total}`;
      }
      await new Promise((r) => setTimeout(r, 400));
      try { st = await api("blend-health/status"); } catch (_) { break; }
    }
  } finally {
    Tasks.done("health");
  }
  const bad = (st && st.corrupt) || [];
  const restorable = bad.filter((c) => c.has_backup).length;
  toast(bad.length
    ? `🩺 ${bad.length} damaged .blend file${bad.length > 1 ? "s" : ""} found — ${restorable} restorable from .blend1 backups. Open one for details, or hit 🛠 Repair all.`
    : "🩺 All .blend files passed the structure check.");
  refresh();
};

// One pass over every damaged .blend: .blend1 restore first (a complete
// previous save beats a rebuild), truncation repair second, each result
// verified before it replaces anything. Sequential — Blender validates every
// rebuilt file, so a big damaged set takes a while; progress shows per file.
const _repairAllBtn = $("#repairAllBtn");
if (_repairAllBtn) _repairAllBtn.onclick = async () => {
  if (!confirm(
    "Attempt to fix every damaged .blend?\n\n" +
    "Files with a healthy .blend1 backup are restored from it; the rest are " +
    "rebuilt and verified in Blender. Every damaged original is kept next to " +
    "its fixed file as .blend.corrupt — nothing is deleted.")) return;
  _repairAllBtn.disabled = true;
  let st;
  try { st = await api("blend-health/repair-all", { method: "POST" }); }
  catch (_) { _repairAllBtn.disabled = false; return; }
  updateHealthSummaryBanner();   // show live progress in the banner immediately
  try {
    while (st && st.running) {
      Tasks.set("repair", { label: "🛠 Fixing damaged files",
                            done: st.done, total: st.total || 0 });
      if (state.filter.corrupt) {
        $("#activeFilter").textContent = st.total
          ? `🛠 Fixing damaged files… ${st.done}/${st.total}`
          : "🛠 Fixing damaged files…";
      }
      await new Promise((r) => setTimeout(r, 600));
      try { st = await api("blend-health/repair-status"); } catch (_) { break; }
    }
  } finally {
    Tasks.done("repair");
  }
  _repairAllBtn.disabled = false;
  if (!st || !st.total) { toast("Nothing flagged as damaged — run 🩺 File health first."); refresh(); return; }
  const parts = [];
  if (st.restored) parts.push(`${st.restored} restored from .blend1`);
  if (st.repaired) parts.push(`${st.repaired} rebuilt`);
  if (st.failed) parts.push(`${st.failed} beyond saving (re-download those)`);
  toast(`🛠 Done — ${parts.join(", ")}.`, st.failed ? undefined : "success");
  refresh();
};

// Restore from a recovery folder: point Hangar at a NAS copy / rescued drive,
// it matches recovered .blends to the library's damaged, lost and rebuilt
// files by name (folder layout breaks ties), verifies every candidate's
// structure, and swaps verified copies in. Ends with a reconciliation report:
// duplicated recoveries, recovered files the library never had, and any
// leftover .corrupt strays it cleaned up.
const _restoreSourceBtn = $("#restoreSourceBtn");
if (_restoreSourceBtn) _restoreSourceBtn.onclick = async () => {
  const source = await chooseFolder();
  if (!source) return;
  if (!confirm(
    `Search for healthy copies in:\n${source}\n\n` +
    "Every damaged, lost or rebuilt .blend in the library is looked up there " +
    "by name. A copy only replaces a library file after its structure " +
    "verifies — a damaged recovery never overwrites anything. Leftover " +
    ".corrupt copies of files that get a verified replacement are removed.")) return;
  _restoreSourceBtn.disabled = true;
  let st;
  try { st = await post("blend-health/restore-source", { source }); }
  catch (_) { _restoreSourceBtn.disabled = false; return; }
  if (st && st.error) { toast(st.error, "error"); _restoreSourceBtn.disabled = false; return; }
  updateHealthSummaryBanner();   // live progress in the banner immediately
  const stopRestore = async () => {
    try { await post("blend-health/restore-source/cancel"); } catch (_) { /* poll notices */ }
  };
  try {
    while (st && st.running) {
      const text = st.phase === "indexing"
        ? `📂 Searching recovery folder… ${(st.indexed || 0).toLocaleString()} files found`
        : `📂 Restoring… ${st.done}/${st.total}`;
      const spec = st.phase === "indexing"
        ? { label: "📂 Searching recovery folder",
            detail: `${(st.indexed || 0).toLocaleString()} files found` }
        : { label: "📂 Restoring from recovery folder",
            done: st.done, total: st.total };
      spec.onStop = stopRestore;
      Tasks.set("restore", spec);
      if (state.filter.corrupt) $("#activeFilter").textContent = text;
      await new Promise((r) => setTimeout(r, 600));
      try { st = await api("blend-health/restore-source/status"); } catch (_) { break; }
    }
  } finally {
    Tasks.done("restore");
  }
  _restoreSourceBtn.disabled = false;
  if (st && st.cancelled) {
    const fixed = (st.replaced || 0) + (st.recovered || 0) + (st.upgraded || 0);
    toast(`📂 Stopped — ${fixed ? `${fixed} file${fixed === 1 ? "" : "s"} restored first` : "nothing replaced yet"}.`);
    refresh(); return;
  }
  if (!st || !st.total) {
    toast("Nothing in the library needs restoring — run 🩺 File health first if that seems wrong.");
    refresh(); return;
  }
  const fixed = (st.replaced || 0) + (st.recovered || 0) + (st.upgraded || 0);
  const parts2 = [];
  if (fixed) parts2.push(`${fixed} file${fixed === 1 ? "" : "s"} restored from the recovery folder`);
  if (st.already_ok) parts2.push(`${st.already_ok} already fine`);
  if (st.failed) parts2.push(`${st.failed} still broken (no healthy copy found)`);
  toast(`📂 Done — ${parts2.join(", ") || "nothing needed replacing"}.`,
        st.failed ? undefined : "success");
  refresh();
};

// Persistent receipt for the last texture fix — the completion toast flashes
// past, so the full result (what landed where, what wasn't found) stays
// readable in the view until the next run.
function _texfixSummaryHtml(last) {
  const when = last.finished_at
    ? new Date(last.finished_at * 1000).toLocaleString() : "";
  const parts = [];
  if (last.fixed) parts.push(`<b>${last.fixed}</b> texture file${last.fixed === 1 ? "" : "s"} restored`);
  if (last.relinked) parts.push(`<b>${last.relinked}</b> texture link${last.relinked === 1 ? "" : "s"} updated`);
  if (last.blends_fixed) parts.push(`<b>${last.blends_fixed}</b> .blend${last.blends_fixed === 1 ? "" : "s"} fully fixed`);
  if (last.already_ok) parts.push(`${last.already_ok} already in place`);
  if (!parts.length) parts.push("nothing needed fixing");
  let html = `🧩 Last texture fix from <b title="${esc(last.source || "")}">` +
    `${esc(baseName(last.source || "") || last.source || "folder")}</b>` +
    `${when ? ` <span class="hs-dim">(${esc(when)})</span>` : ""}: ${parts.join(", ")}` +
    `<span class="${last.unresolved ? "hs-fail" : ""}">${last.unresolved ? `, <b>${last.unresolved}</b> not found in that folder` : ""}</span>.`;
  const cap = 30;
  if ((last.placed || []).length) {
    html += `<div class="hs-dim">Restored:</div><ul>`;
    html += last.placed.slice(0, cap).map((p) =>
      `<li><b title="${esc(p.target)}">${esc(baseName(p.target))}</b> ` +
      `<span class="hs-dim" title="${esc(p.blend)}">→ ${esc(baseName(p.blend))}</span></li>`).join("");
    if (last.placed.length > cap) html += `<li class="hs-dim">…and ${last.placed.length - cap} more</li>`;
    html += `</ul>`;
  }
  if ((last.relinked_files || []).length) {
    html += `<div class="hs-dim">Relinked in .blend:</div><ul>`;
    html += last.relinked_files.slice(0, cap).map((p) =>
      `<li><b title="${esc(p.to)}">${esc(baseName(p.to))}</b> ` +
      `<span class="hs-dim" title="${esc(p.from)}">replaced old path for ${esc(baseName(p.blend))}</span></li>`).join("");
    if (last.relinked_files.length > cap) html += `<li class="hs-dim">...and ${last.relinked_files.length - cap} more</li>`;
    html += `</ul>`;
  }
  if ((last.notfound || []).length) {
    html += `<div class="hs-dim">Still missing — not in that folder (try another backup):</div><ul>`;
    html += last.notfound.slice(0, cap).map((m) =>
      `<li><b title="${esc(m.ref)}">${esc(baseName(m.ref))}</b> ` +
      `<span class="hs-dim" title="${esc(m.blend)}">needed by ${esc(baseName(m.blend))}</span></li>`).join("");
    if (last.notfound.length > cap) html += `<li class="hs-dim">…and ${last.notfound.length - cap} more</li>`;
    html += `</ul>`;
  }
  return html;
}

async function updateTexfixBanner() {
  const el = $("#texfixSummary");
  if (!el) return;
  if (!state.filter.missing_blend_textures) { el.classList.add("hidden"); return; }
  let st = null;
  try { st = await api("blend-health/texfix/status"); } catch (_) { /* keep null */ }
  if (!state.filter.missing_blend_textures) { el.classList.add("hidden"); return; }
  const last = st && st.last;
  if (!last || st.running) { el.classList.add("hidden"); return; }
  el.innerHTML = _texfixSummaryHtml(last);
  el.classList.remove("hidden");
}

// Fix missing .blend textures from a folder: scan it for the absent image
// files by name, copy them beside the .blend or into its textures folder, then
// relink the .blend to those portable local copies.
const _texfixBtn = $("#texfixBtn");
if (_texfixBtn) _texfixBtn.onclick = async () => {
  const source = await chooseFolder();
  if (!source) return;
  if (!confirm(
    `Search for the missing texture files in:\n${source}\n\n` +
    "HDR/EXR files are copied beside the .blend. Other image textures are " +
    "copied into its textures folder. Hangar then relinks the .blend to " +
    "those local copies.")) return;
  _texfixBtn.disabled = true;
  let st;
  try { st = await post("blend-health/texfix", { source }); }
  catch (_) { _texfixBtn.disabled = false; return; }
  if (st && st.error) { toast(st.error, "error"); _texfixBtn.disabled = false; return; }
  const stopTexfix = async () => {
    try { await post("blend-health/texfix/cancel"); } catch (_) { /* poll notices */ }
  };
  try {
    while (st && st.running) {
      Tasks.set("texfix", st.phase === "indexing"
        ? { label: "📂 Scanning folder for textures",
            detail: `${(st.indexed || 0).toLocaleString()} files found`,
            onStop: stopTexfix }
        : { label: "🧩 Fixing missing textures", done: st.done, total: st.total,
            onStop: stopTexfix });
      await new Promise((r) => setTimeout(r, 600));
      try { st = await api("blend-health/texfix/status"); } catch (_) { break; }
    }
  } finally {
    Tasks.done("texfix");
  }
  _texfixBtn.disabled = false;
  if (!st) return;
  if (st.cancelled) {
    toast(`🧩 Stopped — ${st.fixed ? `${st.fixed} texture${st.fixed === 1 ? "" : "s"} restored first` : "nothing copied yet"}.`);
    refresh(); loadState(); return;
  }
  const parts = [];
  if (st.fixed) parts.push(`${st.fixed} texture file${st.fixed === 1 ? "" : "s"} restored`);
  if (st.relinked) parts.push(`${st.relinked} texture link${st.relinked === 1 ? "" : "s"} updated`);
  if (st.blends_fixed) parts.push(`${st.blends_fixed} .blend${st.blends_fixed === 1 ? "" : "s"} fully fixed`);
  if (st.unresolved) parts.push(`${st.unresolved} not found in that folder`);
  toast(`🧩 Done — ${parts.join(", ") || "nothing needed fixing"}. Full list shown in the view.`,
        st.unresolved ? undefined : "success");
  refresh(); loadState();   // refresh() also repaints the banner receipt
};

$("#updateLaunchBtn").onclick = async () => {
  const btn = $("#updateLaunchBtn");
  btn.disabled = true; btn.textContent = "Restarting…";
  await launchUpdate();
  btn.disabled = false; btn.textContent = "Restart into new version";
};

$("#diagBtn").onclick = openDiagnostics;
$("#dataDirBtn").onclick = async () => {
  const r = await post("open-data-dir");
  if (r && r.error) toast(r.error, "error");
};
$("#diagClose").onclick = () => $("#diagModal").classList.add("hidden");
$("#diagModal").onclick = (e) => { if (e.target.id === "diagModal") $("#diagModal").classList.add("hidden"); };
{
  const fa = $("#fillAuthorsBtn");
  if (fa) fa.onclick = async () => {
    fa.disabled = true; const prev = fa.textContent; fa.textContent = "Setting authors…";
    let r; try { r = await post("assets/backfill-authors", {}); } catch (_) { r = null; }
    fa.disabled = false; fa.textContent = prev;
    if (!r || !r.ok) { toast((r && r.error) || "Couldn't set authors.", "error"); return; }
    toast(`Set Author on ${r.count} file${r.count === 1 ? "" : "s"} from their source folder.`, "success");
    refresh();
    // Refresh an open drawer so its Details section shows the new Author now.
    if (drawerAssetId != null) openDrawer(drawerAssetId, drawerIdx);
    if (r.count === 0) toast("No files were updated — Authors may already be set, or paths aren't under a library root. Tell Nyx your library path if so.", "error");
  };
  const ar = $("#autoRenderBlend");
  if (ar) {
    ar.checked = localStorage.getItem("hangarAutoRenderBlend") === "1";
    ar.onchange = () => {
      localStorage.setItem("hangarAutoRenderBlend", ar.checked ? "1" : "0");
      toast(ar.checked
        ? "New .blend opens will render a sharp preview."
        : "Keeping each .blend's own embedded preview.", "success");
    };
  }
}
$("#diagCopy").onclick = async () => {
  const ta = $("#diagText");
  ta.select();
  try {
    await navigator.clipboard.writeText(ta.value);
    toast("Diagnostics copied — paste it to support.", "success");
  } catch (_) {
    try { document.execCommand("copy"); toast("Diagnostics copied.", "success"); }
    catch (e) { toast("Select the text and copy manually.", "error"); }
  }
};

$("#addCollectionBtn").onclick = async () => {
  const name = prompt("New collection name:"); if (!name) return;
  await post("collections", { name }); loadState();
};
// Create a category. When `prefKind` is one of the asset types we skip the
// "which type?" prompt and file it straight under that type (used by the inline
// "+ New category" button inside a grouped type view).
// Drag-reorder a category in the sidebar: drop `dragId` immediately before
// `targetCat`. Only allowed within the same kind group, since the list is
// rendered grouped by asset type.
async function reorderCategory(dragId, targetCat) {
  if (!dragId || dragId === targetCat.id) return;
  const drag = allCategories.find((c) => c.id === dragId);
  if (!drag) return;
  if ((drag.kind || "") !== (targetCat.kind || "")) {
    toast("Categories can only be reordered within the same asset type.", "error");
    return;
  }
  const ids = allCategories.map((c) => c.id).filter((id) => id !== dragId);
  const at = ids.indexOf(targetCat.id);
  if (at < 0) return;
  ids.splice(at, 0, dragId);
  const r = await post("categories/reorder", { order: ids });
  if (r && r.ok) await loadState();
}

// Curated icon set for the category dialog; the custom field accepts any emoji.
const CATEGORY_ICONS = [
  "🤖","🛸","🚀","🪐","👾","🛰️","🏠","🏛️","🏰","⛩️",
  "🌲","🌿","🪨","🌊","🔥","🌋","🏔️","🌌","☀️","🌙",
  "🚗","✈️","🚢","⚙️","🔧","🛠️","🧱","🪵","💎","🔩",
  "🛋️","🪑","🛏️","🚪","🪟","🖼️","💡","🕯️","📦","🎨",
  "🗿","🐉","🦴","👤","⚔️","🛡️","🔫","🎮","🔮","🎭",
];

// Modal dialog for creating a category: name, clickable icon grid (+ custom),
// asset-type scope, and optional auto-match keywords. Resolves to the form
// values, or null on cancel.
function categoryDialog(prefKind) {
  return new Promise((resolve) => {
    const kinds = [["", "Shared (any type)"], ["model", "Model"],
      ["hdri", "HDRI"], ["texture", "Texture"], ["material", "Material"]];
    const wrap = document.createElement("div");
    wrap.className = "cat-dialog";
    wrap.innerHTML = `
      <div class="cat-dlg-box">
        <div class="cat-dlg-head">New category</div>
        <div class="cat-dlg-body">
          <div>
            <label class="cat-dlg-label">Name</label>
            <input class="cat-dlg-input" id="cdName" placeholder="e.g. Robots">
          </div>
          <div>
            <label class="cat-dlg-label">Icon</label>
            <div class="cat-icon-grid" id="cdIcons">
              ${CATEGORY_ICONS.map((ic) => `<button type="button" class="cat-icon-opt" data-ic="${ic}">${ic}</button>`).join("")}
            </div>
            <input class="cat-dlg-input" id="cdIconCustom" placeholder="…or paste any emoji" maxlength="4" style="margin-top:6px">
          </div>
          <div>
            <label class="cat-dlg-label">Asset type</label>
            <select class="cat-dlg-select" id="cdKind">
              ${kinds.map(([v, l]) => `<option value="${v}" ${v === (prefKind || "") ? "selected" : ""}>${l}</option>`).join("")}
            </select>
          </div>
          <div>
            <label class="cat-dlg-label">Auto-match keywords (optional, comma-separated)</label>
            <input class="cat-dlg-input" id="cdKeywords" placeholder="robot, droid, mech">
          </div>
        </div>
        <div class="cat-dlg-foot">
          <button class="cat-dlg-btn" id="cdCancel">Cancel</button>
          <button class="cat-dlg-btn primary" id="cdSave">Create</button>
        </div>
      </div>`;
    document.body.appendChild(wrap);

    let icon = "";
    const custom = wrap.querySelector("#cdIconCustom");
    wrap.querySelectorAll(".cat-icon-opt").forEach((b) => {
      b.onclick = () => {
        wrap.querySelectorAll(".cat-icon-opt").forEach((x) => x.classList.remove("sel"));
        b.classList.add("sel"); icon = b.dataset.ic; custom.value = "";
      };
    });
    custom.oninput = () => {
      wrap.querySelectorAll(".cat-icon-opt").forEach((x) => x.classList.remove("sel"));
      icon = custom.value.trim();
    };

    const onKey = (e) => { if (e.key === "Escape") close(null); };
    const close = (val) => { wrap.remove(); document.removeEventListener("keydown", onKey); resolve(val); };
    document.addEventListener("keydown", onKey);
    wrap.addEventListener("mousedown", (e) => { if (e.target === wrap) close(null); });
    wrap.querySelector("#cdCancel").onclick = () => close(null);
    const save = () => {
      const name = wrap.querySelector("#cdName").value.trim();
      if (!name) { wrap.querySelector("#cdName").focus(); return; }
      close({ name, icon, kind: wrap.querySelector("#cdKind").value,
        keywords: wrap.querySelector("#cdKeywords").value });
    };
    wrap.querySelector("#cdSave").onclick = save;
    wrap.querySelector("#cdName").addEventListener("keydown", (e) => { if (e.key === "Enter") save(); });
    setTimeout(() => wrap.querySelector("#cdName").focus(), 30);
  });
}

async function promptNewCategory(prefKind) {
  const pk = ["model", "hdri", "texture", "material"].includes(prefKind) ? prefKind : "";
  const res = await categoryDialog(pk);
  if (!res) return false;
  await post("categories", res);
  if (res.keywords.trim()) await post("categories/auto", {});
  loadState();
  return true;
}

$("#addCategoryBtn").onclick = () => promptNewCategory();

$("#autoClassifyBtn").onclick = async () => {
  toast("Auto-classifying…");
  const r = await post("categories/auto", {});
  if (r.ok) {
    toast(r.links_added
      ? `Filed ${r.assets_matched} asset${r.assets_matched === 1 ? "" : "s"} (${r.links_added} new tags)`
      : "Everything already categorised", "success");
    loadState(); refresh();
  } else {
    toast("Auto-classify failed.", "error");
  }
};

let searchTimer;
$("#search").oninput = (e) => {
  clearTimeout(searchTimer);
  updateSearchClearBtn();
  searchTimer = setTimeout(() => {
    state.search = e.target.value.trim();
    updateSearchClearBtn();
    refresh();
  }, 220);
  updateSuggest(e.target.value.trim());
};

// ---- search autocomplete ---------------------------------------------------
// A dropdown of matching asset names under the search box, fed by the same
// /api/assets search the grid uses. Arrow keys walk it, Enter picks, Esc closes.
const suggestEl = $("#searchSuggest");
let _sugSeq = 0, _sugItems = [], _sugSel = -1;

function closeSuggest() {
  _sugItems = []; _sugSel = -1;
  suggestEl.classList.add("hidden");
  suggestEl.replaceChildren();
  $("#search").setAttribute("aria-expanded", "false");
  $("#search").removeAttribute("aria-activedescendant");
}

function updateSearchClearBtn() {
  const btn = $("#searchClearBtn");
  if (btn) btn.classList.toggle("hidden", !($("#search").value || state.search));
}

function pickSuggest(name) {
  const s = $("#search");
  s.value = name;
  closeSuggest();
  clearTimeout(searchTimer);
  state.search = name;
  updateSearchClearBtn();
  refresh();
}

function setSuggestSel(i) {
  _sugSel = i;
  [...suggestEl.children].forEach((el, j) => {
    el.classList.toggle("is-active", j === i);
    el.setAttribute("aria-selected", j === i ? "true" : "false");
  });
  const s = $("#search");
  if (i >= 0) {
    s.setAttribute("aria-activedescendant", "suggest-" + i);
    suggestEl.children[i].scrollIntoView({ block: "nearest" });
  } else s.removeAttribute("aria-activedescendant");
}

function highlightMatch(name, q) {
  const i = name.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return esc(name);
  return esc(name.slice(0, i)) + "<b>" + esc(name.slice(i, i + q.length)) + "</b>"
    + esc(name.slice(i + q.length));
}

async function updateSuggest(q) {
  const seq = ++_sugSeq;
  if (!q || q.length < 2) { closeSuggest(); return; }
  const p = new URLSearchParams({ search: q, limit: "30", sort: "name" });
  const data = await api("assets?" + p.toString());
  if (seq !== _sugSeq) return;                          // superseded by a newer keystroke
  if (document.activeElement !== $("#search")) return;  // box was left while fetching
  // Distinct names only — many files share a name across packs.
  const seen = new Set(); const items = [];
  for (const a of data.assets || []) {
    const k = a.name.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    items.push(a);
    if (items.length >= 8) break;
  }
  // Echoing back exactly what's typed adds nothing.
  if (!items.length
      || (items.length === 1 && items[0].name.toLowerCase() === q.toLowerCase())) {
    closeSuggest(); return;
  }
  _sugItems = items; _sugSel = -1;
  const frag = document.createDocumentFragment();
  items.forEach((a, i) => {
    const el = document.createElement("div");
    el.className = "suggest-item";
    el.id = "suggest-" + i;
    el.setAttribute("role", "option");
    const ext = (a.ext || "").replace(".", "").toUpperCase();
    el.innerHTML = `<span class="suggest-name">${highlightMatch(a.name, q)}</span>`
      + `<span class="suggest-ext">${esc(ext)}</span>`;
    // mousedown, not click — click lands after the input's blur closed the list.
    el.onmousedown = (e) => { e.preventDefault(); pickSuggest(a.name); };
    el.onmousemove = () => { if (_sugSel !== i) setSuggestSel(i); };
    frag.appendChild(el);
  });
  suggestEl.replaceChildren(frag);
  suggestEl.classList.remove("hidden");
  $("#search").setAttribute("aria-expanded", "true");
}

$("#search").addEventListener("keydown", (e) => {
  const open = !suggestEl.classList.contains("hidden");
  if (e.key === "Enter") {
    e.preventDefault();
    if (open && _sugSel >= 0) { pickSuggest(_sugItems[_sugSel].name); return; }
    // No pick → search what's typed right away instead of waiting the debounce.
    clearTimeout(searchTimer);
    closeSuggest();
    state.search = e.target.value.trim();
    refresh();
    return;
  }
  if (!open) return;
  if (e.key === "ArrowDown") {
    e.preventDefault(); setSuggestSel((_sugSel + 1) % _sugItems.length);
  } else if (e.key === "ArrowUp") {
    e.preventDefault(); setSuggestSel((_sugSel - 1 + _sugItems.length) % _sugItems.length);
  } else if (e.key === "Escape") {
    e.stopPropagation(); closeSuggest();   // first Esc closes the list, second blurs
  }
});
$("#search").addEventListener("blur", closeSuggest);
$("#searchClearBtn").onclick = () => {
  clearTimeout(searchTimer);
  closeSuggest();
  state.search = "";
  const s = $("#search");
  if (s) {
    s.value = "";
    s.focus();
  }
  updateSearchClearBtn();
  refresh();
};

// ---- keyboard navigation on grid tiles --------------------------------------
// Arrows move focus between cards; works in the flat (virtualized) grid and the
// grouped-section views alike by picking the geometrically nearest card, so no
// per-layout column math. Enter/Space on a card opens it (bound in buildCard).
$("#grid").addEventListener("keydown", (e) => {
  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
  if (isDrawerOpen()) return;   // drawer arrows page assets (document handler)
  const cur = e.target.closest && e.target.closest(".card");
  if (!cur) return;
  e.preventDefault();
  const cards = [...$("#grid").querySelectorAll(".card")];
  const i = cards.indexOf(cur);
  if (i < 0) return;
  let next = null;
  if (e.key === "ArrowLeft") next = cards[i - 1];
  else if (e.key === "ArrowRight") next = cards[i + 1];
  else {
    // Up/Down: the card in the nearest row that direction whose horizontal
    // centre is closest to the current card's.
    const r = cur.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const dir = e.key === "ArrowDown" ? 1 : -1;
    let bestDy = Infinity, bestDx = Infinity;
    for (const c of cards) {
      if (c === cur) continue;
      const cr = c.getBoundingClientRect();
      const dy = (cr.top - r.top) * dir;
      if (dy <= 1) continue;   // same row or the wrong direction
      const dx = Math.abs(cr.left + cr.width / 2 - cx);
      if (dy < bestDy - 1 || (Math.abs(dy - bestDy) <= 1 && dx < bestDx)) {
        next = c; bestDy = dy; bestDx = dx;
      }
    }
  }
  if (next) {
    next.focus();
    next.scrollIntoView({ block: "nearest" });
  }
});
$("#sort").onchange = (e) => { state.sort = e.target.value; refresh(); };
$("#drawerClose").onclick = closeDrawer;
$("#scrim").onclick = closeDrawer;
$("#clearFilterBtn").onclick = () => { resetFilter(); state.search = ""; $("#search").value = ""; refresh(); };
// Suppress the host browser's (Edge WebView2 / Chrome --app) default right-click
// menu so the app feels native — no "Reload / Save as / Print / Inspect". Our own
// context menus (e.g. the card "Move to category" menu) call preventDefault in
// their own handlers and still show. Text fields keep their copy/paste menu.
document.addEventListener("contextmenu", (e) => {
  if (isTyping(e.target)) return;       // allow native copy/paste in inputs/textareas
  if (window.getSelection && String(window.getSelection())) return;  // selected text → allow copy
  e.preventDefault();
});

document.addEventListener("keydown", (e) => {
  // "/" jumps to the search box (unless you're already typing in a field).
  if (e.key === "/" && !isTyping(e.target) && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    $("#search").focus();
    $("#search").select();
    return;
  }
  if (e.key === "Escape") {
    if (isDrawerOpen()) closeDrawer();
    else if (selection.size > 0) clearSelection();
    else if (document.activeElement === $("#search")) $("#search").blur();
    return;
  }
  // Arrow keys page through assets while the drawer is open.
  if (isDrawerOpen() && !isTyping(e.target)) {
    if (e.key === "ArrowLeft" && drawerIdx > 0) {
      e.preventDefault();
      openDrawer(currentAssets[drawerIdx - 1].id, drawerIdx - 1);
    } else if (e.key === "ArrowRight" && drawerIdx >= 0
               && drawerIdx < currentAssets.length - 1) {
      e.preventDefault();
      openDrawer(currentAssets[drawerIdx + 1].id, drawerIdx + 1);
    }
  }
});

// ---- boot -----------------------------------------------------------------
(async function boot() {
  const st = await loadState();
  await refresh();
  const s = await api("scan/status");
  if (s.running) startScanPolling();
  else if (s.warm && s.warm.running) startScanPolling(true);
  // Warn once if HDRIs are indexed but no backend can decode them.
  if (st && st.counts.by_kind.hdri &&
      st.hdri_backends && st.hdri_backends[0] === "none") {
    toast("HDR/EXR previews unavailable — install opencv-python-headless", "error");
  }
  checkForUpdate();  // surfaces the update pill if a newer release exists
})();
