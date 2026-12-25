(() => {
 const config = window.KODAMESH_CONFIG || {};
 const API_BASE_URL = String(config.API_BASE_URL || "").replace(/\/$/, "");
 const $ = id => document.getElementById(id);

 const libraryLayout = $("library-layout");
 const librarySearch = $("library-search");
 const libraryList = $("library-list");
 let lastJobMeta = null;

 async function extractPackIcon1024(file, loadedZip = null) {
  if (!file || !window.JSZip) return null;
  try {
   const zip = loadedZip || await window.JSZip.loadAsync(file);
   let targetEntry = null;
   zip.forEach((relPath, entry) => {
    if (entry.dir || targetEntry) return;
    const norm = relPath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
    if (norm === "pack.png" || norm.endsWith("/pack.png")) {
     targetEntry = entry;
    }
   });
   if (!targetEntry) return null;
   const blob = await targetEntry.async("blob");
   const objectUrl = URL.createObjectURL(blob);
   try {
    const img = await new Promise((resolve, reject) => {
     const image = new Image();
     image.onload = () => resolve(image);
     image.onerror = reject;
     image.src = objectUrl;
    });
    const canvas = document.createElement("canvas");
    canvas.width = 1024;
    canvas.height = 1024;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(img, 0, 0, 1024, 1024);
    return canvas.toDataURL("image/png");
   } finally {
    URL.revokeObjectURL(objectUrl);
   }
  } catch (_) {
   return null;
  }
 }

 function formatUploadedTime(date = new Date()) {
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
 }

 function formatLibraryDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString([], { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
 }

 // "API Usage" circle on the landing page
 async function refreshApiUsage() {
  const el = document.getElementById("api-usage-total");
  if (!el || !API_BASE_URL) return;
  try {
   const res = await fetch(`${API_BASE_URL}/api/usage`);
   const data = await res.json();
   const n = Number(data.total);
   if (!res.ok || !Number.isFinite(n)) return;
   const short = (value, unit) => `${Math.floor(value * 100) / 100}${unit}+`;
   el.textContent = n >= 1e6 ? short(n / 1e6, "M") : n >= 1e3 ? short(n / 1e3, "K") : String(n);
  } catch (_) {}
 }
 refreshApiUsage();
 setInterval(refreshApiUsage, 15000);

 let libraryRequestId = 0;
 let librarySearchTimer = null;

 async function savePortToLibrary(metaObj) {
  if (!metaObj || !metaObj.jobId || !API_BASE_URL) return;
  try {
   const res = await fetch(`${API_BASE_URL}/api/library`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
     jobId: metaObj.jobId,
     sizeText: metaObj.sizeText || "0 KB",
     iconDataUrl: metaObj.iconDataUrl || null
    })
   });
   if (!res.ok) return;
   if (currentPage === "library") renderLibrary();
  } catch (_) {}
 }

 function setLibraryMessage(text) {
  if (!libraryList) return;
  libraryList.replaceChildren();
  const box = document.createElement("div");
  box.className = "library-empty";
  box.textContent = text;
  libraryList.appendChild(box);
 }

 async function copyLibraryJson(item, btn) {
  const defaultLabel = "Copy JSON";
  try {
   btn.disabled = true;
   btn.textContent = "Loading...";
   const res = await fetch(`${API_BASE_URL}/api/library/${encodeURIComponent(item.id)}/json`);
   const data = await res.json().catch(() => ({}));
   if (!res.ok || !data.jsonText) throw new Error("not found");
   btn.disabled = false;
   await copyText(data.jsonText, btn, defaultLabel);
  } catch (_) {
   btn.disabled = false;
   btn.textContent = "Failed";
   setTimeout(() => { btn.textContent = defaultLabel; }, 1400);
  }
 }

 async function renderLibrary() {
  if (!libraryList) return;
  const query = String(librarySearch?.value || "").trim();
  const requestId = ++libraryRequestId;

  if (!API_BASE_URL || API_BASE_URL.includes("YOUR-BACKEND")) {
   return setLibraryMessage("The API address has not been configured in js/config.js.");
  }

  let items = [];
  try {
   const res = await fetch(`${API_BASE_URL}/api/library?q=${encodeURIComponent(query)}&limit=60`);
   const data = await res.json().catch(() => ({}));
   if (!res.ok) throw new Error(data.error || "Request failed");
   items = Array.isArray(data.items) ? data.items : [];
  } catch (_) {
   if (requestId !== libraryRequestId) return;
   return setLibraryMessage("Could not load the library. Try again in a moment.");
  }
  if (requestId !== libraryRequestId) return;

  libraryList.replaceChildren();
  if (!items.length) {
   return setLibraryMessage(query ? "No matching packs in history." : "No ported packs saved yet.");
  }
  for (const item of items) {
   const row = document.createElement("div");
   row.className = "library-card";
   const left = document.createElement("div");
   left.className = "library-card-left";
   if (item.iconDataUrl) {
    const thumb = document.createElement("img");
    thumb.className = "library-thumb";
    thumb.src = item.iconDataUrl;
    thumb.alt = `${item.fileName} pack.png`;
    left.appendChild(thumb);
   }
   const metaGroup = document.createElement("div");
   metaGroup.className = "library-meta-group";
   const title = document.createElement("div");
   title.className = "library-pack-name";
   title.textContent = item.fileName;
   const sub = document.createElement("div");
   sub.className = "library-pack-sub";
   sub.textContent = `${item.sizeText} · Uploaded ${formatLibraryDate(item.createdAt)}`;
   metaGroup.append(title, sub);
   left.appendChild(metaGroup);
   const copyBtn = document.createElement("button");
   copyBtn.type = "button";
   copyBtn.className = "library-copy-btn";
   copyBtn.textContent = "Copy JSON";
   copyBtn.addEventListener("click", () => copyLibraryJson(item, copyBtn));
   row.append(left, copyBtn);
   libraryList.appendChild(row);
  }
 }

 const RECOLOR_ITEMS = [
  "apple_golden.png",
  "bow_pulling_0.png",
  "bow_pulling_1.png",
  "bow_pulling_2.png",
  "bow_standby.png",
  "diamond.png",
  "diamond_sword.png",
  "diamond_pickaxe.png",
  "diamond_axe.png",
  "emerald.png",
  "ender_pearl.png",
  "gold_sword.png",
  "gold_pickaxe.png",
  "gold_axe.png",
  "iron_ingot.png",
  "iron_sword.png",
  "iron_pickaxe.png",
  "iron_axe.png",
  "wood_pickaxe.png",
  "wood_sword.png",
  "wood_axe.png",
  "shears.png",
  "potion_bottle_empty.png",
  "fireball.png",
  "Skys"
 ];

 const navButtons = Array.from(document.querySelectorAll(".nav-button[data-page]"));
 const landingLayout = $("landing-layout");
 const homeLayout = $("home-layout");
 const recolorLayout = $("recolor-layout");
 const overlayLayout = $("overlay-layout");
 const studioLayout = $("studio-layout");

 const studioNavToggle = $("studio-nav-toggle");
 const studioDropdown = $("studio-dropdown");
 const studioDropdownItems = Array.from(document.querySelectorAll("[data-studio-mode]"));


 const modal = $("results-modal");
 const closeResults = $("close-results");
 const mainOutput = $("main-output");
 const copyMain = $("copy-main");
 const skyModal = $("sky-modal");
 const skyOptions = $("sky-options");

 const studioResultModal = $("studio-result-modal");
 const closeStudioResult = $("close-studio-result");
 const studioModalSubtitle = $("studio-modal-subtitle");
 const studioTextureIdInput = $("studio-texture-id-input");
 const studioMeshIdCard = $("studio-mesh-id-card");
 const studioMeshIdInput = $("studio-mesh-id-input");
 const copyStudioTextureId = $("copy-studio-texture-id");
 const copyStudioMeshId = $("copy-studio-mesh-id");

 const input = $("file-input");
 const zone = $("dropzone");
 const browse = $("browse-button");
 const card = $("file-card");
 const name = $("file-name");
 const meta = $("file-meta");
 const remove = $("remove-file");
 const port = $("port-button");
 const notice = $("notice");
 const terminal = $("terminal-panel");
 const terminalOutput = $("terminal-output");
 const terminalState = $("terminal-state");
 const progressLabel = $("progress-label");
 const progressStatus = $("progress-status");
 const progressTrack = $("progress-track");
 const progressFill = $("progress-fill");

 const rInput = $("recolor-file-input");
 const rZone = $("recolor-dropzone");
 const rBrowse = $("recolor-browse-button");
 const rCard = $("recolor-file-card");
 const rName = $("recolor-file-name");
 const rMeta = $("recolor-file-meta");
 const rRemove = $("recolor-remove-file");
 const rModeToggle = $("recolor-mode-toggle");
 const rModeLabel = $("recolor-mode-label");
 const rModeChevron = $("recolor-mode-chevron");
 const rModeMenu = $("recolor-mode-menu");
 const rModeOptions = Array.from(document.querySelectorAll(".recolor-mode-option"));
 const rColorPicker = $("recolor-color-picker");
 const rHexText = $("recolor-hex-text");
 const rSwatch = $("recolor-swatch");
 const rSettingsToggle = $("recolor-settings-toggle");
 const rSettingsChevron = $("recolor-settings-chevron");
 const rItemsPanel = $("recolor-items-panel");
 const rItemsGrid = $("recolor-items-grid");
 const rSelectAll = $("recolor-select-all");
 const rClearAll = $("recolor-clear-all");
 const rSelectedCount = $("recolor-selected-count");
 const rRunButton = $("recolor-run-button");
 const rNotice = $("recolor-notice");
 const rTerminal = $("recolor-terminal-panel");
 const rTerminalOutput = $("recolor-terminal-output");
 const rTerminalState = $("recolor-terminal-state");
 const rProgressLabel = $("recolor-progress-label");
 const rProgressStatus = $("recolor-progress-status");
 const rProgressTrack = $("recolor-progress-track");
 const rProgressFill = $("recolor-progress-fill");

 const oInput = $("overlay-file-input");
 const oZone = $("overlay-dropzone");
 const oBrowse = $("overlay-browse-button");
 const oCard = $("overlay-file-card");
 const oName = $("overlay-file-name");
 const oMeta = $("overlay-file-meta");
 const oRemove = $("overlay-remove-file");
 const oModeToggle = $("overlay-mode-toggle");
 const oModeLabel = $("overlay-mode-label");
 const oModeChevron = $("overlay-mode-chevron");
 const oModeMenu = $("overlay-mode-menu");
 const oModeOptions = Array.from(document.querySelectorAll("[data-overlay-mode]"));
 const oRunButton = $("overlay-run-button");
 const oNotice = $("overlay-notice");
 const oTerminal = $("overlay-terminal-panel");
 const oTerminalOutput = $("overlay-terminal-output");
 const oTerminalState = $("overlay-terminal-state");
 const oProgressLabel = $("overlay-progress-label");
 const oProgressStatus = $("overlay-progress-status");
 const oProgressTrack = $("overlay-progress-track");
 const oProgressFill = $("overlay-progress-fill");

 // Global settings gear (fixed corner, visible in every interface) + "Change wool to clay" switch
 const OVERLAY_WOOL_TO_CLAY_STORAGE_KEY = "kodamesh_overlay_wool_to_clay";
 let overlayWoolToClay = (() => {
  try {
   return localStorage.getItem(OVERLAY_WOOL_TO_CLAY_STORAGE_KEY) === "true";
  } catch (_) {
   return false;
  }
 })();

 const oBlocksSettingsBtn = $("global-settings-btn");
 const oBlocksPopover = $("global-settings-popover");
 const oWoolToClayToggle = $("overlay-wool-to-clay-toggle");
 if (oWoolToClayToggle) oWoolToClayToggle.checked = overlayWoolToClay;

 // "Change texture swords" switch
 const CHANGE_SWORDS_STORAGE_KEY = "kodamesh_change_texture_swords";
 let changeTextureSwords = (() => {
  try {
   return localStorage.getItem(CHANGE_SWORDS_STORAGE_KEY) === "true";
  } catch (_) {
   return false;
  }
 })();
 const changeSwordsToggle = $("change-texture-swords-toggle");
 if (changeSwordsToggle) changeSwordsToggle.checked = changeTextureSwords;
 changeSwordsToggle?.addEventListener("change", () => {
  changeTextureSwords = Boolean(changeSwordsToggle.checked);
  try {
   localStorage.setItem(CHANGE_SWORDS_STORAGE_KEY, String(changeTextureSwords));
  } catch (_) {}
 });

 // Studio elements
 const sEyebrow = $("studio-eyebrow");
 const sHeading = $("studio-heading");
 const sSubtitle = $("studio-subtitle");
 const sImportBtn = $("studio-import-btn");
 const sPngInput = $("studio-png-input");
 const sDownloadBtn = $("studio-download-btn");
 const sUndoBtn = $("studio-undo-btn");
 const sRedoBtn = $("studio-redo-btn");
 const sClearBtn = $("studio-clear-btn");
 const sGridSizeSelect = $("studio-grid-size");
 const sPixelSizeRange = $("studio-pixel-size");
 const sPixelSizeVal = $("studio-pixel-size-val");
 const sZoomRange = $("studio-zoom-range");
 const sZoomVal = $("studio-zoom-val");
 const sToolButtons = Array.from(document.querySelectorAll("[data-studio-tool]"));
 const sColorPicker = $("studio-color-picker");
 const sColorPreview = $("studio-color-preview");
 const sHexInput = $("studio-hex-input");
 const sPalette = $("studio-palette");
 const sCoords = $("studio-coords");
 const sResBadge = $("studio-res-badge");
 const sViewport = $("studio-viewport");
 const sCanvasStage = $("studio-canvas-stage");
 const sCanvas = $("studio-canvas");
 const sUploadBtn = $("studio-upload-btn");
 const sUploadLabel = $("studio-upload-label");
 const sNotice = $("studio-notice");
 const sTerminal = $("studio-terminal-panel");
 const sTerminalOutput = $("studio-terminal-output");
 const sTerminalState = $("studio-terminal-state");
 const sProgressLabel = $("studio-progress-label");
 const sProgressStatus = $("studio-progress-status");
 const sProgressTrack = $("studio-progress-track");
 const sProgressFill = $("studio-progress-fill");

 // Dedicated cell grid overlay canvas inside #studio-canvas-stage
 const sGridCanvas = (() => {
  if (!sCanvasStage || !sCanvas) return null;
  const c = document.createElement("canvas");
  c.id = "studio-grid-overlay";
  c.setAttribute("aria-hidden", "true");
  c.style.position = "absolute";
  c.style.inset = "0";
  c.style.pointerEvents = "none";
  c.style.display = "block";
  sCanvasStage.appendChild(c);
  return c;
 })();

 let currentPage = "landing";
 let studioMode = "mesh"; // "mesh" | "texture"
 let selectedFile = null;
 let recolorFile = null;
 let overlayFile = null;
 let recolorMode = "tint";
 let overlayMode = "sky";
 let recolorHex = "#ffffff";
 const selectedRecolorItems = new Set(RECOLOR_ITEMS);

 let activeJob = false;
 let buildRun = false; // true while a Build Pack upload is running
 let buildUi = null;   // Build Pack's own terminal
 let routeReady = false;
 let modalOpen = false;
 let studioModalOpen = false;
 let shown = 0;
 let target = 0;
 let animTimer = null;
 let seenLogs = 0;
 let seenPreviews = 0;
 let resultsShown = false;

 const sleep = ms => new Promise(r => setTimeout(r, ms));
 const api = p => API_BASE_URL + p;

 const PACK_ITEM_FILES = [
  "stone_sword.png",
  "apple_golden.png", "bow_pulling_0.png", "bow_pulling_1.png", "bow_pulling_2.png",
  "bow_standby.png", "diamond.png", "diamond_sword.png", "diamond_pickaxe.png",
  "diamond_axe.png", "emerald.png", "ender_pearl.png", "gold_sword.png",
  "gold_pickaxe.png", "gold_axe.png", "iron_ingot.png", "iron_sword.png",
  "iron_pickaxe.png", "iron_axe.png", "wood_pickaxe.png", "wood_sword.png",
  "wood_axe.png", "shears.png", "potion_bottle_empty.png", "fireball.png"
 ];
 const PACK_WOOL_FILES = [
  "wool_colored_green.png", "wool_colored_blue.png", "wool_colored_orange.png",
  "wool_colored_gray.png", "wool_colored_cyan.png", "wool_colored_yellow.png",
  "wool_colored_purple.png", "wool_colored_red.png"
 ];
 const PACK_CLAY_FILES = [
  "hardened_clay_stained_green.png", "hardened_clay_stained_blue.png", "hardened_clay_stained_orange.png",
  "hardened_clay_stained_gray.png", "hardened_clay_stained_cyan.png", "hardened_clay_stained_yellow.png",
  "hardened_clay_stained_purple.png", "hardened_clay_stained_red.png"
 ];
 const PACK_SKY_FILES = [
  "cloud1.png", "cloud2.png", "starfield01.png", "starfield02.png",
  "starfield03.png", "starfield04.png", "skybox.png", "skybox1.png",
  "skybox2.png", "skybox3.png", "starfield.png"
 ];
 const WANTED_PACK_PATHS = new Set([
  ...PACK_ITEM_FILES.map(name => "assets/minecraft/textures/items/" + name),
  ...PACK_WOOL_FILES.map(name => "assets/minecraft/textures/blocks/" + name),
  ...PACK_CLAY_FILES.map(name => "assets/minecraft/textures/blocks/" + name),
  ...PACK_SKY_FILES.map(name => "assets/minecraft/mcpatcher/sky/world0/" + name),
  "assets/minecraft/textures/gui/icons.png"
 ]);
 const SLIM_MIN_BYTES = 3 * 1048576;

 const BAR_START = 2;
 const BAR_READ_END = 4;
 const BAR_PREPARE_END = 8;
 const BAR_UPLOAD_END = 14;

 function isWantedPackPath(entryPath) {
  const normalized = entryPath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  const start = normalized.indexOf("assets/minecraft/");
  if (start < 0 || (start > 0 && normalized[start - 1] !== "/")) return false;
  return WANTED_PACK_PATHS.has(normalized.slice(start));
 }

 async function loadPackZip(file) {
  if (!window.JSZip) return null;
  try {
   return await window.JSZip.loadAsync(file);
  } catch (_) {
   return null;
  }
 }

 async function buildSlimPack(zip, file, onPercent) {
  if (!zip || file.size < SLIM_MIN_BYTES) return file;
  try {
   const slim = new window.JSZip();
   let kept = 0;
   zip.forEach((entryPath, entry) => {
    if (entry.dir || !isWantedPackPath(entryPath)) return;
    slim.file(entryPath, entry.async("uint8array"));
    kept++;
   });
   if (kept === 0) return file;
   const blob = await slim.generateAsync(
    { type: "blob", compression: "STORE" },
    meta => { if (onPercent) onPercent(meta.percent); }
   );
   if (blob.size >= file.size * 0.9) return file;
   return new File([blob], file.name, { type: "application/zip" });
  } catch (_) {
   return file;
  }
 }

 let currentPackZip = null;
 const localSkyPreviewUrls = new Map();

 function releaseLocalSkyPreviews() {
  localSkyPreviewUrls.forEach(url => URL.revokeObjectURL(url));
  localSkyPreviewUrls.clear();
 }

 async function localSkyPreview(skyName) {
  if (!currentPackZip) return null;
  if (localSkyPreviewUrls.has(skyName)) return localSkyPreviewUrls.get(skyName);

  const wantedSuffix = "assets/minecraft/mcpatcher/sky/world0/" + skyName.toLowerCase();
  let match = null;
  currentPackZip.forEach((entryPath, entry) => {
   if (match || entry.dir) return;
   if (entryPath.replace(/\\/g, "/").toLowerCase().endsWith(wantedSuffix)) match = entry;
  });
  if (!match) return null;

  try {
   const bytes = await match.async("uint8array");
   const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
   localSkyPreviewUrls.set(skyName, url);
   return url;
  } catch (_) {
   return null;
  }
 }

 async function skyPreviewSource(jobId, option, index) {
  return option.preview
   || await localSkyPreview(option.name)
   || api("/api/jobs/" + encodeURIComponent(jobId) + "/sky-preview/" + index);
 }

 function postForm(url, form, onProgress) {
  return new Promise((resolve, reject) => {
   const xhr = new XMLHttpRequest();
   xhr.open("POST", url);
   xhr.upload.onprogress = event => {
    if (event.lengthComputable && onProgress) onProgress(event.loaded / event.total);
   };
   xhr.onload = () => resolve({
    ok: xhr.status >= 200 && xhr.status < 300,
    status: xhr.status,
    text: async () => xhr.responseText
   });
   xhr.onerror = () => reject(new TypeError("Network request failed"));
   xhr.ontimeout = () => reject(new TypeError("Network request timed out"));
   xhr.send(form);
  });
 }

 const formatSize = n => n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(2)} MB`;

 function updateButton() {
  const apiReady = Boolean(API_BASE_URL) && !API_BASE_URL.includes("YOUR-BACKEND");
  const locked = activeJob || modalOpen || studioModalOpen || !apiReady;
  if (port) {
   port.disabled = !selectedFile || locked;
  }
  if (rRunButton) {
   rRunButton.disabled = !recolorFile || locked;
  }
  if (oRunButton) {
   oRunButton.disabled = !overlayFile || locked;
  }
  if (sUploadBtn) {
   sUploadBtn.disabled = locked;
  }
  if (sUndoBtn) {
   sUndoBtn.disabled = activeJob || undoStack.length === 0;
  }
  if (sRedoBtn) {
   sRedoBtn.disabled = activeJob || redoStack.length === 0;
  }
 }

 function activeUi() {
  if (buildRun && buildUi) return buildUi;
  if (currentPage === "studio") {
   return {
    noticeEl: sNotice,
    terminalEl: sTerminal,
    terminalOutputEl: sTerminalOutput,
    terminalStateEl: sTerminalState,
    progressLabelEl: sProgressLabel,
    progressStatusEl: sProgressStatus,
    progressTrackEl: sProgressTrack,
    progressFillEl: sProgressFill
   };
  }
  if (currentPage === "overlay") {
   return {
    noticeEl: oNotice,
    terminalEl: oTerminal,
    terminalOutputEl: oTerminalOutput,
    terminalStateEl: oTerminalState,
    progressLabelEl: oProgressLabel,
    progressStatusEl: oProgressStatus,
    progressTrackEl: oProgressTrack,
    progressFillEl: oProgressFill
   };
  }
  if (currentPage === "recolor") {
   return {
    noticeEl: rNotice,
    terminalEl: rTerminal,
    terminalOutputEl: rTerminalOutput,
    terminalStateEl: rTerminalState,
    progressLabelEl: rProgressLabel,
    progressStatusEl: rProgressStatus,
    progressTrackEl: rProgressTrack,
    progressFillEl: rProgressFill
   };
  }
  return {
   noticeEl: notice,
   terminalEl: terminal,
   terminalOutputEl: terminalOutput,
   terminalStateEl: terminalState,
   progressLabelEl: progressLabel,
   progressStatusEl: progressStatus,
   progressTrackEl: progressTrack,
   progressFillEl: progressFill
  };
 }

 function closeStudioMenu() {
  if (studioDropdown) studioDropdown.classList.add("hidden");
  if (studioNavToggle) studioNavToggle.setAttribute("aria-expanded", "false");
 }

 function closeOverlayBlocksPopover() {
  if (oBlocksPopover) oBlocksPopover.classList.add("hidden");
  if (oBlocksSettingsBtn) {
   oBlocksSettingsBtn.setAttribute("aria-expanded", "false");
   oBlocksSettingsBtn.classList.remove("open");
  }
 }

 function syncOverlayBlocksSettingsUi() {
  // The gear lives in a fixed corner and is shown in every interface; nothing to toggle.
 }

 function applyStudioModeUi(mode) {
  setBuildMode(false);
  buildMenu.classList.toggle("hidden", mode === "texture");
  studioMode = mode === "texture" ? "texture" : "mesh";
  for (const item of studioDropdownItems) {
   item.classList.toggle("active", item.dataset.studioMode === studioMode);
  }
  if (studioMode === "mesh") {
   if (sEyebrow) sEyebrow.textContent = "Studio / Mesh Creator";
   if (sHeading) sHeading.textContent = "Mesh Creator";
   if (sSubtitle) sSubtitle.textContent = "Paint transparent pixel art (16x to 512x) and upload Mesh + Texture to Roblox";
   if (sUploadLabel) sUploadLabel.textContent = "Upload Mesh";
  } else {
   if (sEyebrow) sEyebrow.textContent = "Studio / Texture Creator";
   if (sHeading) sHeading.textContent = "Texture Creator";
   if (sSubtitle) sSubtitle.textContent = "Paint transparent pixel art (16x to 512x) and upload Texture to Roblox";
   if (sUploadLabel) sUploadLabel.textContent = "Upload Texture";
  }
 }

 function switchPage(page, mode = null) {
  currentPage = page === "landing" ? "landing" : page === "recolor" ? "recolor" : page === "overlay" ? "overlay" : page === "library" ? "library" : page === "studio" ? "studio" : "home";
  for (const btn of navButtons) {
   btn.classList.toggle("active", btn.dataset.page === currentPage);
  }
  if (studioNavToggle) {
   studioNavToggle.classList.toggle("active", ["studio", "recolor", "overlay"].includes(currentPage));
  }
  if (landingLayout) landingLayout.classList.toggle("hidden", currentPage !== "landing");
  document.body.classList.toggle("on-landing", currentPage === "landing");
  window.scrollTo({ top: 0 });
  if (homeLayout) homeLayout.classList.toggle("hidden", currentPage !== "home");
  if (recolorLayout) recolorLayout.classList.toggle("hidden", currentPage !== "recolor");
  if (overlayLayout) overlayLayout.classList.toggle("hidden", currentPage !== "overlay");
  if (studioLayout) studioLayout.classList.toggle("hidden", currentPage !== "studio");
  if (libraryLayout) libraryLayout.classList.toggle("hidden", currentPage !== "library");

  if (currentPage === "studio") {
   if (mode) applyStudioModeUi(mode);
   else applyStudioModeUi(studioMode);
   requestAnimationFrame(() => {
    syncStudioCanvasSize();
    renderStudioCanvas();
   });
  }
  if (currentPage === "library") renderLibrary();
  closeStudioMenu();
  closeOverlayBlocksPopover();
  updateButton();
  syncRoute();
 }

 function noticeText(t, error = false) {
  const { noticeEl } = activeUi();
  if (!noticeEl) return;
  noticeEl.textContent = t;
  noticeEl.classList.remove("hidden", "error");
  if (error) noticeEl.classList.add("error");
 }

 function clearNotice() {
  const { noticeEl } = activeUi();
  if (!noticeEl) return;
  noticeEl.textContent = "";
  noticeEl.classList.add("hidden");
  noticeEl.classList.remove("error");
 }

 function log(t, type = "normal") {
  const { terminalOutputEl } = activeUi();
  if (!terminalOutputEl) return;
  const d = document.createElement("div");
  d.className = "terminal-line " + type;
  d.textContent = t;
  terminalOutputEl.appendChild(d);
  terminalOutputEl.scrollTop = terminalOutputEl.scrollHeight;
 }

 function logPreview(skyName, src) {
  const { terminalOutputEl } = activeUi();
  if (!terminalOutputEl || !src) return;
  const wrap = document.createElement("div");
  wrap.className = "terminal-line";
  wrap.style.marginTop = "6px";

  const caption = document.createElement("div");
  caption.textContent = `> Sky preview: ${skyName}`;

  const img = document.createElement("img");
  img.src = src;
  img.alt = `${skyName} preview`;
  img.style.display = "block";
  img.style.maxWidth = "220px";
  img.style.maxHeight = "140px";
  img.style.marginTop = "4px";
  img.style.borderRadius = "8px";
  img.style.border = "1px solid #cbd5e1";

  wrap.append(caption, img);
  terminalOutputEl.appendChild(wrap);
  terminalOutputEl.scrollTop = terminalOutputEl.scrollHeight;
 }

 function applyPercentDom(p) {
  const clamped = Math.max(0, Math.min(100, Math.round(Number(p) || 0)));
  shown = clamped;
  const { progressLabelEl, progressFillEl, progressTrackEl } = activeUi();
  if (progressLabelEl) progressLabelEl.textContent = clamped + "%";
  if (progressFillEl) {
   progressFillEl.style.width = clamped + "%";
   progressFillEl.style.transition = "width 120ms ease-out";
  }
  if (progressTrackEl) progressTrackEl.setAttribute("aria-valuenow", String(clamped));
 }

 function stopAnimTimer() {
  if (animTimer) {
   clearTimeout(animTimer);
   animTimer = null;
  }
 }

 function stepDelay(gap) {
  if (gap > 40) return 6;
  if (gap > 20) return 10;
  if (gap > 8) return 16;
  return 28;
 }

 function stepAnimate() {
  animTimer = null;
  if (shown >= target) return;
  applyPercentDom(shown + 1);
  if (shown < target) animTimer = setTimeout(stepAnimate, stepDelay(target - shown));
 }

 function setTarget(p, s) {
  const next = Math.max(target, Math.max(0, Math.min(100, Math.round(Number(p) || 0))));
  target = next;
  const { progressStatusEl } = activeUi();
  if (s && progressStatusEl) {
   const label = String(s);
   if (!label.includes(" • ")) progressStatusEl.textContent = label;
  }
  if (!animTimer && shown < target) {
   animTimer = setTimeout(stepAnimate, 20);
  }
 }

 function forceCompleteProgress(doneText = "Completed") {
  stopAnimTimer();
  target = 100;
  applyPercentDom(100);
  const { progressStatusEl, terminalStateEl } = activeUi();
  if (progressStatusEl) progressStatusEl.textContent = doneText;
  if (terminalStateEl) terminalStateEl.textContent = "COMPLETE";
 }

 function finishProgress(maxWaitMs = 900, doneText = "PortPack completed") {
  target = 100;
  const { progressStatusEl, terminalStateEl } = activeUi();
  if (progressStatusEl) progressStatusEl.textContent = doneText;
  if (terminalStateEl) terminalStateEl.textContent = "COMPLETE";
  if (shown >= 100) return Promise.resolve();
  if (!animTimer) animTimer = setTimeout(stepAnimate, 0);
  return new Promise(resolve => {
   const startedAt = Date.now();
   const check = () => {
    if (shown >= 100) return resolve();
    if (Date.now() - startedAt > maxWaitMs) {
     stopAnimTimer();
     applyPercentDom(100);
     return resolve();
    }
    setTimeout(check, 25);
   };
   check();
  });
 }

 async function isZip(file) {
  if (!file || !file.name.toLowerCase().endsWith(".zip")) return false;
  const b = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  return b.length === 4 && b[0] === 80 && b[1] === 75 && ((b[2] === 3 && b[3] === 4) || (b[2] === 5 && b[3] === 6) || (b[2] === 7 && b[3] === 8));
 }

 async function setFileForMode(file, targetMode) {
  clearNotice();
  if (!file) return;
  if (file.size > 100 * 1048576) return noticeText("This file is larger than the 100 MB limit.", true);
  if (!(await isZip(file))) return noticeText("Please choose a valid .zip archive.", true);

  if (targetMode === "overlay") {
   overlayFile = file;
   if (oName) oName.textContent = file.name;
   if (oMeta) oMeta.textContent = formatSize(file.size) + " · ZIP file selected";
   if (oCard) oCard.classList.remove("hidden");
   if (oZone) oZone.classList.add("hidden");
  } else if (targetMode === "recolor") {
   recolorFile = file;
   if (rName) rName.textContent = file.name;
   if (rMeta) rMeta.textContent = formatSize(file.size) + " · ZIP file selected";
   if (rCard) rCard.classList.remove("hidden");
   if (rZone) rZone.classList.add("hidden");
  } else {
   selectedFile = file;
   if (name) name.textContent = file.name;
   if (meta) meta.textContent = formatSize(file.size) + " · ZIP file selected";
   if (card) card.classList.remove("hidden");
   if (zone) zone.classList.add("hidden");
  }
  updateButton();
 }

 function resetStudioTerminalAndNotice() {
  stopAnimTimer();
  shown = 0;
  target = 0;
  if (sTerminal) sTerminal.classList.add("hidden");
  if (sTerminalOutput) sTerminalOutput.replaceChildren();
  if (sTerminalState) sTerminalState.textContent = "INITIALIZING";
  if (sProgressLabel) sProgressLabel.textContent = "1%";
  if (sProgressStatus) sProgressStatus.textContent = "Preparing upload";
  if (sProgressFill) sProgressFill.style.width = "0%";
  if (sProgressTrack) sProgressTrack.setAttribute("aria-valuenow", "0");
  if (sNotice) {
   sNotice.textContent = "";
   sNotice.classList.add("hidden");
   sNotice.classList.remove("error");
  }
 }

 function reset(targetMode = currentPage) {
  stopAnimTimer();
  resultsShown = false;
  shown = 0;
  target = 0;
  seenLogs = 0;
  seenPreviews = 0;

  if (targetMode === "overlay") {
   overlayFile = null;
   if (oInput) oInput.value = "";
   if (oCard) oCard.classList.add("hidden");
   if (oZone) oZone.classList.remove("hidden");
   if (oTerminal) oTerminal.classList.add("hidden");
   if (oTerminalOutput) oTerminalOutput.replaceChildren();
   if (oTerminalState) oTerminalState.textContent = "INITIALIZING";
   if (oProgressLabel) oProgressLabel.textContent = "1%";
   if (oProgressStatus) oProgressStatus.textContent = "Preparing upload";
   if (oProgressFill) oProgressFill.style.width = "0%";
   if (oProgressTrack) oProgressTrack.setAttribute("aria-valuenow", "0");
  } else if (targetMode === "recolor") {
   recolorFile = null;
   if (rInput) rInput.value = "";
   if (rCard) rCard.classList.add("hidden");
   if (rZone) rZone.classList.remove("hidden");
   if (rTerminal) rTerminal.classList.add("hidden");
   if (rTerminalOutput) rTerminalOutput.replaceChildren();
   if (rTerminalState) rTerminalState.textContent = "INITIALIZING";
   if (rProgressLabel) rProgressLabel.textContent = "1%";
   if (rProgressStatus) rProgressStatus.textContent = "Preparing upload";
   if (rProgressFill) rProgressFill.style.width = "0%";
   if (rProgressTrack) rProgressTrack.setAttribute("aria-valuenow", "0");
  } else if (targetMode === "studio") {
   resetStudioTerminalAndNotice();
  } else {
   selectedFile = null;
   if (input) input.value = "";
   if (card) card.classList.add("hidden");
   if (zone) zone.classList.remove("hidden");
   if (terminal) terminal.classList.add("hidden");
   if (terminalOutput) terminalOutput.replaceChildren();
   if (terminalState) terminalState.textContent = "INITIALIZING";
   if (progressLabel) progressLabel.textContent = "1%";
   if (progressStatus) progressStatus.textContent = "Preparing upload";
   if (progressFill) progressFill.style.width = "0%";
   if (progressTrack) progressTrack.setAttribute("aria-valuenow", "0");
  }

  if (mainOutput) mainOutput.value = "";
  if (modal) {
   modal.classList.add("hidden");
   modal.style.display = "";
   modal.style.opacity = "";
   modal.style.visibility = "";
   modal.style.pointerEvents = "";
   modal.style.zIndex = "";
  }
  modalOpen = false;
  clearNotice();
  updateButton();
 }

 function closeStudioResultModal() {
  if (studioResultModal) {
   studioResultModal.classList.add("hidden");
  }
  if (studioTextureIdInput) studioTextureIdInput.value = "";
  if (studioMeshIdInput) studioMeshIdInput.value = "";
  studioMeshIdCard?.classList.add("hidden");
  studioModalOpen = false;
  resetStudioTerminalAndNotice();
  updateButton();
 }

 function openStudioResultModal({ textureId, meshId, mode }) {
  if (studioModalSubtitle) {
   studioModalSubtitle.textContent = mode === "mesh"
    ? "Mesh + Texture uploaded to Roblox"
    : "Texture uploaded to Roblox";
  }
  if (studioTextureIdInput) {
   studioTextureIdInput.value = String(textureId || "");
  }
  if (mode === "mesh") {
   studioMeshIdCard?.classList.remove("hidden");
   if (studioMeshIdInput) studioMeshIdInput.value = String(meshId || "");
  } else {
   studioMeshIdCard?.classList.add("hidden");
   if (studioMeshIdInput) studioMeshIdInput.value = "";
  }
  if (studioResultModal) {
   studioResultModal.classList.remove("hidden");
  }
  studioModalOpen = true;
  updateButton();
 }

 async function read(response) {
  const text = await response.text();
  let d = {};
  try {
   d = text ? JSON.parse(text) : {};
  } catch (_) {
   d = {};
  }
  if (!response.ok) {
   const e = new Error(d.error || text || ("HTTP " + response.status));
   e.status = response.status;
   throw e;
  }
  return d;
 }

 function renderLogs(logs) {
  if (!Array.isArray(logs)) return false;
  let finishedLogSeen = false;
  for (const t of logs.slice(seenLogs)) {
   if (typeof t === "string") {
    log(t, t.startsWith("! ") ? "warning" : "normal");
    if (t.includes("KodaMesh finished successfully")) finishedLogSeen = true;
   }
  }
  seenLogs = logs.length;
  return finishedLogSeen;
 }

 function renderPreviews(previews) {
  if (!Array.isArray(previews)) return;
  for (const item of previews.slice(seenPreviews)) {
   if (item && (item.src || item.dataUrl || item.url)) {
    logPreview(item.name || "sky.png", item.src || item.dataUrl || item.url);
   }
  }
  seenPreviews = previews.length;
 }

 function formatJsonValue(v) {
  if (typeof v === "string") return v.trim();
  if (v && typeof v === "object") return JSON.stringify(v, null, 2);
  return "";
 }

 function extractMainOutput(payload) {
  const res = payload?.result && typeof payload.result === "object" ? payload.result : (payload || {});
  const rawMain = res.overlayJson ?? res.compressedJson ?? res.mainJson ?? res.main ?? res.jsonMain ?? res.json ?? payload?.compressedJson ?? "";
  return formatJsonValue(rawMain);
 }

 function openResultsModal(payload) {
  if (resultsShown) return;
  resultsShown = true;
  forceCompleteProgress("PortPack completed");

  const mainText = extractMainOutput(payload);

  // Build Pack shows its result on its own page and is not saved to the library.
  if (buildRun) {
   buildResult.value = mainText || "{}";
   buildResultBox.classList.remove("hidden");
   lastJobMeta = null;
   return;
  }

  if (mainOutput) {
   mainOutput.value = mainText || "{}";
  }
  if (copyMain) {
   copyMain.disabled = !mainText;
  }

  if (mainText && lastJobMeta) {
   savePortToLibrary(lastJobMeta);
   lastJobMeta = null;
  }

  if (!mainText) {
   log("! Warning: Output JSON came back empty from server.", "warning");
   noticeText("Completed, but output JSON was empty. Check server logs.", true);
  }

  if (modal) {
   modal.hidden = false;
   modal.classList.remove("hidden");
   modal.style.display = "grid";
   modal.style.opacity = "1";
   modal.style.visibility = "visible";
   modal.style.pointerEvents = "auto";
   modal.style.zIndex = "9999";
   modalOpen = true;
  }
  updateButton();
 }

 async function chooseSky(jobId, options) {
  if (!Array.isArray(options) || !options.length) throw new Error("No sky options were returned by the server.");
  for (const [index, option] of options.entries()) {
   skyPreviewSource(jobId, option, index).then(src => {
    logPreview(option.name || `sky_${index + 1}.png`, src);
   });
  }
  if (skyOptions) skyOptions.replaceChildren();
  if (skyModal) skyModal.classList.remove("hidden");

  return new Promise((resolve, reject) => {
   let choosing = false;
   for (const [index, option] of options.entries()) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "sky-option";

    const preview = document.createElement("img");
    preview.alt = option.name + " preview";
    preview.loading = "eager";
    const serverPreviewUrl = api("/api/jobs/" + encodeURIComponent(jobId) + "/sky-preview/" + index);
    skyPreviewSource(jobId, option, index).then(src => { preview.src = src; });
    preview.addEventListener("error", () => {
     if (preview.src !== serverPreviewUrl && !preview.dataset.triedServer) {
      preview.dataset.triedServer = "1";
      preview.src = serverPreviewUrl;
      return;
     }
     preview.classList.add("preview-error");
     preview.alt = "Preview unavailable: " + option.name;
    });

    const title = document.createElement("span");
    title.className = "sky-option-name";
    title.textContent = option.name;

    const action = document.createElement("span");
    action.className = "sky-option-action";
    action.textContent = "SELECT THIS SKY";

    button.append(preview, title, action);
    button.addEventListener("click", async () => {
     if (choosing) return;
     choosing = true;
     button.disabled = true;
     try {
      for (let attempt = 1; ; attempt++) {
       try {
        await read(await fetch(api("/api/jobs/" + encodeURIComponent(jobId) + "/sky-selection"), {
         method: "POST",
         headers: { "Content-Type": "application/json" },
         body: JSON.stringify({ skyName: option.name })
        }));
        break;
       } catch (requestError) {
        if (!(requestError instanceof TypeError) || attempt >= 3) throw requestError;
        await sleep(800);
       }
      }
      if (skyModal) skyModal.classList.add("hidden");
      resolve(option.name);
     } catch (error) {
      choosing = false;
      button.disabled = false;
      reject(error);
     }
    });

    if (skyOptions) skyOptions.appendChild(button);
   }
  });
 }

 async function poll(id) {
  let notFoundRetries = 0;
  let networkRetries = 0;
  while (true) {
   let d;
   try {
    d = await read(await fetch(api("/api/jobs/" + encodeURIComponent(id))));
    notFoundRetries = 0;
    networkRetries = 0;
   } catch (err) {
    if (err.status === 404 && notFoundRetries < 8) {
     notFoundRetries++;
     await sleep(900);
     continue;
    }
    if (err instanceof TypeError && networkRetries < 6) {
     networkRetries++;
     await sleep(1200);
     continue;
    }
    throw err;
   }
   renderLogs(d.logs);
   renderPreviews(d.skyPreviews || d.previews);

   if (d.status === "awaiting_sky_selection") {
    await chooseSky(id, d.skyOptions || []);
    continue;
   }

   if (d.status === "completed") {
    renderLogs(d.logs);
    renderPreviews(d.skyPreviews || d.previews);
    await finishProgress();
    return d;
   }

   if (d.status === "failed") {
    throw new Error(d.error || "PortPack failed.");
   }

   const serverPercent = d.progress?.percent || 0;
   setTarget(BAR_UPLOAD_END + serverPercent * (100 - BAR_UPLOAD_END) / 100, d.progress?.status || d.status);
   await sleep(250);
  }
 }

 async function executeJob(file, extraFields = {}) {
  if (!file || activeJob) return;
  if (!API_BASE_URL || API_BASE_URL.includes("YOUR-BACKEND")) {
   return noticeText("The API address has not been configured in js/config.js.", true);
  }

  activeJob = true;
  resultsShown = false;
  seenLogs = 0;
  seenPreviews = 0;
  lastJobMeta = {
   fileName: file.name,
   sizeText: formatSize(file.size),
   uploadedAt: formatUploadedTime(),
   iconDataUrl: null
  };
  updateButton();

  if (remove) remove.disabled = true;
  if (rRemove) rRemove.disabled = true;
  if (oRemove) oRemove.disabled = true;

  const { terminalEl, terminalOutputEl, terminalStateEl } = activeUi();
  if (terminalEl) terminalEl.classList.remove("hidden");
  if (terminalOutputEl) terminalOutputEl.replaceChildren();
  if (terminalStateEl) terminalStateEl.textContent = "UPLOADING";

  stopAnimTimer();
  shown = 0;
  target = 0;
  applyPercentDom(BAR_START);
  setTarget(BAR_START, "Reading resource pack");

  try {
   const packZip = await loadPackZip(file);
   releaseLocalSkyPreviews();
   currentPackZip = packZip;
   setTarget(BAR_READ_END, "Preparing upload");

   const iconPromise = extractPackIcon1024(file, packZip).catch(() => null);

   const uploadFile = await buildSlimPack(packZip, file, percent => {
    setTarget(BAR_READ_END + percent * (BAR_PREPARE_END - BAR_READ_END) / 100, "Preparing upload");
   });
   if (uploadFile !== file) {
    log("> Sending " + formatSize(uploadFile.size) + " instead of " + formatSize(file.size));
   }

   setTarget(BAR_PREPARE_END, "Uploading resource pack");
   const form = new FormData();
   form.append("pack", uploadFile, file.name);
   form.append("changeSwords", String(changeTextureSwords && !extraFields.noSwordSwap));
   for (const [k, v] of Object.entries(extraFields)) {
    if (v !== undefined && v !== null) {
     form.append(k, typeof v === "string" ? v : JSON.stringify(v));
    }
   }
   const startData = await read(await postForm(api("/api/portpack"), form, fraction => {
    setTarget(BAR_PREPARE_END + fraction * (BAR_UPLOAD_END - BAR_PREPARE_END), "Uploading resource pack");
   }));
   if (lastJobMeta) lastJobMeta.jobId = startData.jobId;
   const completedPayload = await poll(startData.jobId);
   if (lastJobMeta) lastJobMeta.iconDataUrl = await iconPromise;
   openResultsModal(completedPayload);
  } catch (e) {
   stopAnimTimer();
   if (skyModal) skyModal.classList.add("hidden");
   const { terminalStateEl: stateNow } = activeUi();
   if (stateNow) stateNow.textContent = "FAILED";
   const msg = e.status
    ? "HTTP " + e.status + ": " + e.message
    : e instanceof TypeError
     ? "Could not reach the PortPack server. Check API_BASE_URL, server status and CORS settings."
     : (e.message || "An unexpected error occurred.");
   log("! " + msg, "warning");
   noticeText(msg, true);
  } finally {
   currentPackZip = null;
   activeJob = false;
   if (remove) remove.disabled = false;
   if (rRemove) rRemove.disabled = false;
   if (oRemove) oRemove.disabled = false;
   updateButton();
  }
 }

 // ============================================================
 // STUDIO PIXEL ART EDITOR (16x .. 512x)
 // ============================================================
 const STUDIO_VALID_SIZES = [16, 32, 64, 128, 256, 512];
 const STUDIO_PALETTE = [
  "#0f172a", "#ffffff", "#ef4444", "#f97316", "#eab308", "#22c55e",
  "#06b6d4", "#2378cb", "#6366f1", "#a855f7", "#ec4899", "#78716c",
  "#1e293b", "#e2e8f0", "#991b1b", "#9a3412", "#854d0e", "#166534",
  "#155e75", "#1b62a8", "#3730a3", "#6b21a8", "#9d174d", "#44403c"
 ];

 let gridSize = 16;
 let pixelGrid = new Uint8Array(16 * 16 * 4);
 let studioTool = "pencil";
 let studioColor = "#0f172a";
 let brushSize = 1;
 let zoomPercent = 100;
 let currentDisplayPx = 384;
 let isDrawing = false;
 let lastPaintedCell = null;
 const undoStack = [];
 const redoStack = [];
 const MAX_HISTORY = 40;

 function normalizeHex6(val) {
  const raw = String(val || "").trim();
  const match = raw.match(/^#?([0-9a-fA-F]{6})$/);
  return match ? `#${match[1].toLowerCase()}` : null;
 }

 function hexToRgba(hex) {
  const clean = normalizeHex6(hex) || "#0f172a";
  return [
   parseInt(clean.slice(1, 3), 16),
   parseInt(clean.slice(3, 5), 16),
   parseInt(clean.slice(5, 7), 16),
   255
  ];
 }

 function rgbaToHex(r, g, b) {
  const toHex = n => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
 }

 function setStudioColor(hexVal, syncHexInput = true) {
  const normalized = normalizeHex6(hexVal);
  if (!normalized) return;
  studioColor = normalized;
  if (sColorPicker) sColorPicker.value = normalized;
  if (sColorPreview) sColorPreview.style.background = normalized;
  if (syncHexInput && sHexInput) sHexInput.value = normalized;
 }

 function pushUndoSnapshot() {
  undoStack.push({ size: gridSize, data: new Uint8Array(pixelGrid) });
  if (undoStack.length > MAX_HISTORY) undoStack.shift();
  redoStack.length = 0;
  updateButton();
 }

 function undoStudio() {
  if (!undoStack.length) return;
  redoStack.push({ size: gridSize, data: new Uint8Array(pixelGrid) });
  const prev = undoStack.pop();
  gridSize = prev.size;
  pixelGrid = prev.data;
  if (sGridSizeSelect) sGridSizeSelect.value = String(gridSize);
  syncStudioCanvasSize();
  renderStudioCanvas();
  updateButton();
 }

 function redoStudio() {
  if (!redoStack.length) return;
  undoStack.push({ size: gridSize, data: new Uint8Array(pixelGrid) });
  const next = redoStack.pop();
  gridSize = next.size;
  pixelGrid = next.data;
  if (sGridSizeSelect) sGridSizeSelect.value = String(gridSize);
  syncStudioCanvasSize();
  renderStudioCanvas();
  updateButton();
 }

 function setStudioGridSize(newSize) {
  const parsed = Number(newSize);
  if (!STUDIO_VALID_SIZES.includes(parsed)) return;
  pushUndoSnapshot();
  const oldSize = gridSize;
  const oldGrid = pixelGrid;
  gridSize = parsed;
  pixelGrid = new Uint8Array(gridSize * gridSize * 4);

  const copyLimit = Math.min(oldSize, gridSize);
  for (let y = 0; y < copyLimit; y++) {
   for (let x = 0; x < copyLimit; x++) {
    const srcIdx = (y * oldSize + x) * 4;
    const dstIdx = (y * gridSize + x) * 4;
    pixelGrid[dstIdx] = oldGrid[srcIdx];
    pixelGrid[dstIdx + 1] = oldGrid[srcIdx + 1];
    pixelGrid[dstIdx + 2] = oldGrid[srcIdx + 2];
    pixelGrid[dstIdx + 3] = oldGrid[srcIdx + 3];
   }
  }
  syncStudioCanvasSize();
  renderStudioCanvas();
 }

 function applyZoom(newZoom) {
  zoomPercent = Math.max(100, Math.min(400, Number(newZoom) || 100));
  if (sZoomRange) sZoomRange.value = String(zoomPercent);
  if (sZoomVal) sZoomVal.textContent = `${zoomPercent}%`;
  syncStudioCanvasSize();
 }

 function computeExactBaseSquarePx() {
  const viewportRect = sViewport?.getBoundingClientRect();
  const availW = viewportRect && viewportRect.width > 40
   ? viewportRect.width - 36
   : (window.innerWidth <= 620 ? window.innerWidth - 52 : 440);
  const availH = window.innerWidth <= 620 ? 340 : 480;
  const rawMax = Math.max(240, Math.min(460, Math.floor(Math.min(availW, availH))));
  const step = Math.max(1, Math.floor(rawMax / gridSize));
  return Math.max(gridSize, step * gridSize);
 }

 function renderGridOverlay(displayPx) {
  if (!sGridCanvas) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  sGridCanvas.style.width = `${displayPx}px`;
  sGridCanvas.style.height = `${displayPx}px`;
  sGridCanvas.width = Math.round(displayPx * dpr);
  sGridCanvas.height = Math.round(displayPx * dpr);

  const gctx = sGridCanvas.getContext("2d");
  if (!gctx) return;
  gctx.clearRect(0, 0, sGridCanvas.width, sGridCanvas.height);

  const cellPx = displayPx / gridSize;
  if (cellPx < 3) return;

  const totalPx = sGridCanvas.width;
  const majorStep = gridSize === 16 ? 4 : gridSize === 32 ? 8 : gridSize === 64 ? 8 : gridSize === 128 ? 16 : 32;

  gctx.save();
  if (cellPx >= 5) {
   gctx.strokeStyle = cellPx >= 10 ? "rgba(15, 23, 42, 0.18)" : "rgba(15, 23, 42, 0.12)";
   gctx.lineWidth = Math.max(1, Math.round(dpr));
   gctx.beginPath();
   for (let i = 1; i < gridSize; i++) {
    if (i % majorStep === 0) continue;
    const pos = Math.round((i / gridSize) * totalPx) + 0.5;
    gctx.moveTo(pos, 0);
    gctx.lineTo(pos, totalPx);
    gctx.moveTo(0, pos);
    gctx.lineTo(totalPx, pos);
   }
   gctx.stroke();
  }

  gctx.strokeStyle = "rgba(35, 120, 203, 0.36)";
  gctx.lineWidth = Math.max(1, Math.round(dpr));
  gctx.beginPath();
  for (let i = majorStep; i < gridSize; i += majorStep) {
   const pos = Math.round((i / gridSize) * totalPx) + 0.5;
   gctx.moveTo(pos, 0);
   gctx.lineTo(pos, totalPx);
   gctx.moveTo(0, pos);
   gctx.lineTo(totalPx, pos);
  }
  gctx.stroke();
  gctx.restore();
 }

 function syncStudioCanvasSize() {
  if (!sCanvas) return;
  sCanvas.width = gridSize;
  sCanvas.height = gridSize;

  const basePx = computeExactBaseSquarePx();
  const scaledPx = Math.round(basePx * (zoomPercent / 100));
  currentDisplayPx = scaledPx;

  if (sCanvasStage) {
   sCanvasStage.style.width = `${scaledPx}px`;
   sCanvasStage.style.height = `${scaledPx}px`;
   const cellPx = scaledPx / gridSize;
   const checkerCells = gridSize <= 64 ? 1 : gridSize === 128 ? 2 : gridSize === 256 ? 4 : 8;
   const tilePx = Math.max(8, Math.round(cellPx * checkerCells * 2));
   sCanvasStage.style.backgroundSize = `${tilePx}px ${tilePx}px`;
   sCanvasStage.style.backgroundPosition = `0 0, 0 ${tilePx / 2}px, ${tilePx / 2}px -${tilePx / 2}px, -${tilePx / 2}px 0`;
  }

  sCanvas.style.width = `${scaledPx}px`;
  sCanvas.style.height = `${scaledPx}px`;
  renderGridOverlay(scaledPx);

  const cellScreenPx = (scaledPx / gridSize).toFixed(2);
  if (sResBadge) {
   sResBadge.textContent = `${gridSize}x${gridSize} cells (${cellScreenPx}px/cell) · Transparent PNG`;
  }
 }

 function renderStudioCanvas() {
  if (!sCanvas) return;
  const ctx = sCanvas.getContext("2d");
  if (!ctx) return;
  const imgData = ctx.createImageData(gridSize, gridSize);
  imgData.data.set(pixelGrid);
  ctx.imageSmoothingEnabled = false;
  ctx.putImageData(imgData, 0, 0);
 }

 function getCellFromPointerEvent(e) {
  if (!sCanvas) return null;
  const rect = sCanvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const relX = (e.clientX - rect.left) / rect.width;
  const relY = (e.clientY - rect.top) / rect.height;
  if (relX < 0 || relY < 0 || relX >= 1 || relY >= 1) return null;
  const x = Math.max(0, Math.min(gridSize - 1, Math.floor(relX * gridSize)));
  const y = Math.max(0, Math.min(gridSize - 1, Math.floor(relY * gridSize)));
  return { x, y };
 }

 function setPixelRgba(x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= gridSize || y >= gridSize) return;
  const idx = (y * gridSize + x) * 4;
  pixelGrid[idx] = r;
  pixelGrid[idx + 1] = g;
  pixelGrid[idx + 2] = b;
  pixelGrid[idx + 3] = a;
 }

 function getPixelRgba(x, y) {
  const idx = (y * gridSize + x) * 4;
  return [pixelGrid[idx], pixelGrid[idx + 1], pixelGrid[idx + 2], pixelGrid[idx + 3]];
 }

 function paintBrushAt(cx, cy, mode) {
  const half = Math.floor(brushSize / 2);
  const [r, g, b, a] = mode === "eraser" ? [0, 0, 0, 0] : [...hexToRgba(studioColor)];
  for (let dy = 0; dy < brushSize; dy++) {
   for (let dx = 0; dx < brushSize; dx++) {
    setPixelRgba(cx - half + dx, cy - half + dy, r, g, b, a);
   }
  }
  renderStudioCanvas();
 }

 function floodFillAt(startX, startY) {
  const [tr, tg, tb, ta] = getPixelRgba(startX, startY);
  const [nr, ng, nb, na] = hexToRgba(studioColor);
  if (tr === nr && tg === ng && tb === nb && ta === na) return;

  const visited = new Uint8Array(gridSize * gridSize);
  const queue = [[startX, startY]];
  visited[startY * gridSize + startX] = 1;

  while (queue.length > 0) {
   const [x, y] = queue.shift();
   const [cr, cg, cb, ca] = getPixelRgba(x, y);
   if (cr !== tr || cg !== tg || cb !== tb || ca !== ta) continue;

   setPixelRgba(x, y, nr, ng, nb, na);

   const neighbors = [
    [x + 1, y],
    [x - 1, y],
    [x, y + 1],
    [x, y - 1]
   ];
   for (const [nx, ny] of neighbors) {
    if (nx < 0 || ny < 0 || nx >= gridSize || ny >= gridSize) continue;
    const nIdx = ny * gridSize + nx;
    if (visited[nIdx]) continue;
    visited[nIdx] = 1;
    queue.push([nx, ny]);
   }
  }
  renderStudioCanvas();
 }

 function handleStudioPointerDown(e) {
  if (activeJob || studioModalOpen) return;
  const cell = getCellFromPointerEvent(e);
  if (!cell) return;

  if (studioTool === "eyedropper") {
   const [r, g, b, a] = getPixelRgba(cell.x, cell.y);
   if (a > 0) {
    setStudioColor(rgbaToHex(r, g, b));
    setStudioTool("pencil");
   } else {
    noticeText("Selected pixel is transparent.", false);
   }
   return;
  }

  if (studioTool === "zoom") {
   const nextZoom = zoomPercent >= 400 ? 100 : zoomPercent + 50;
   applyZoom(nextZoom);
   return;
  }

  clearNotice();
  pushUndoSnapshot();

  if (studioTool === "bucket") {
   floodFillAt(cell.x, cell.y);
   return;
  }

  isDrawing = true;
  lastPaintedCell = `${cell.x},${cell.y}`;
  paintBrushAt(cell.x, cell.y, studioTool);
 }

 function handleStudioPointerMove(e) {
  const cell = getCellFromPointerEvent(e);
  if (cell) {
   if (sCoords) sCoords.textContent = `X: ${cell.x} · Y: ${cell.y}`;
  }
  if (!isDrawing || !cell) return;
  const key = `${cell.x},${cell.y}`;
  if (key === lastPaintedCell) return;
  lastPaintedCell = key;
  paintBrushAt(cell.x, cell.y, studioTool);
 }

 function handleStudioPointerUp() {
  isDrawing = false;
  lastPaintedCell = null;
 }

 function setStudioTool(tool) {
  studioTool = tool;
  for (const btn of sToolButtons) {
   btn.classList.toggle("active", btn.dataset.studioTool === studioTool);
  }
 }

 async function importPngToStudio(file) {
  if (!file) return;
  clearNotice();
  const isPng = file.type === "image/png" || file.name.toLowerCase().endsWith(".png");
  if (!isPng) {
   return noticeText("Only .png images are allowed in Studio import.", true);
  }

  const url = URL.createObjectURL(file);
  try {
   const img = await new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("Could not read PNG file."));
    image.src = url;
   });

   const w = img.naturalWidth || img.width;
   const h = img.naturalHeight || img.height;
   const validSquare = w === h && STUDIO_VALID_SIZES.includes(w);
   if (!validSquare) {
    return noticeText(
     `Invalid PNG resolution (${w}x${h}). Allowed resolutions: 16x16, 32x32, 64x64, 128x128, 256x256, 512x512.`,
     true
    );
   }

   pushUndoSnapshot();
   gridSize = w;
   if (sGridSizeSelect) sGridSizeSelect.value = String(gridSize);
   syncStudioCanvasSize();

   const off = document.createElement("canvas");
   off.width = gridSize;
   off.height = gridSize;
   const octx = off.getContext("2d");
   octx.clearRect(0, 0, gridSize, gridSize);
   octx.imageSmoothingEnabled = false;
   octx.drawImage(img, 0, 0, gridSize, gridSize);
   const data = octx.getImageData(0, 0, gridSize, gridSize).data;
   pixelGrid = new Uint8Array(data);
   renderStudioCanvas();
   noticeText(`Imported ${gridSize}x${gridSize} PNG successfully.`, false);
  } catch (err) {
   noticeText(err?.message || "Failed to import PNG.", true);
  } finally {
   URL.revokeObjectURL(url);
   if (sPngInput) sPngInput.value = "";
  }
 }

 function exportStudioPngBlob() {
  return new Promise((resolve, reject) => {
   const off = document.createElement("canvas");
   off.width = gridSize;
   off.height = gridSize;
   const ctx = off.getContext("2d");
   if (!ctx) return reject(new Error("Canvas context unavailable"));
   const imgData = ctx.createImageData(gridSize, gridSize);
   imgData.data.set(pixelGrid);
   ctx.putImageData(imgData, 0, 0);
   off.toBlob(blob => {
    if (!blob) return reject(new Error("Could not export PNG"));
    resolve(blob);
   }, "image/png");
  });
 }

 async function downloadStudioPng() {
  try {
   const blob = await exportStudioPngBlob();
   const url = URL.createObjectURL(blob);
   const a = document.createElement("a");
   a.href = url;
   a.download = `kodamesh-${studioMode}-${gridSize}x${gridSize}.png`;
   document.body.appendChild(a);
   a.click();
   document.body.removeChild(a);
   URL.revokeObjectURL(url);
  } catch (err) {
   noticeText(err?.message || "Failed to download PNG.", true);
  }
 }

 async function uploadStudioAsset() {
  if (activeJob) return;
  if (!API_BASE_URL || API_BASE_URL.includes("YOUR-BACKEND")) {
   return noticeText("The API address has not been configured in js/config.js.", true);
  }

  clearNotice();
  activeJob = true;
  updateButton();

  if (sTerminal) sTerminal.classList.remove("hidden");
  if (sTerminalOutput) sTerminalOutput.replaceChildren();
  if (sTerminalState) sTerminalState.textContent = "UPLOADING";

  stopAnimTimer();
  shown = 0;
  target = 0;
  applyPercentDom(5);
  setTarget(15, studioMode === "mesh" ? "Preparing transparent PNG & Mesh..." : "Preparing transparent PNG...");
  log(`> Studio mode: ${studioMode === "mesh" ? "Mesh Creator" : "Texture Creator"} (${gridSize}x${gridSize})`);

  try {
   const pngBlob = await exportStudioPngBlob();
   const form = new FormData();
   form.append("mode", studioMode);
   form.append("gridSize", String(gridSize));
   form.append("texture", pngBlob, `studio_${gridSize}x${gridSize}.png`);

   setTarget(35, "Uploading to Roblox...");
   const data = await read(await postForm(api("/api/studio/upload"), form, frac => {
    setTarget(15 + frac * 25, "Uploading PNG to server...");
   }));

   setTarget(85, "Finalizing Roblox asset IDs...");
   if (data.meshId) {
    log(`> TextureID: ${data.textureId}`);
    log(`> MeshContentID: ${data.meshId}`);
   } else {
    log(`> TextureID: ${data.textureId}`);
   }

   await finishProgress(500, "Studio upload completed");
   openStudioResultModal({
    textureId: data.textureId,
    meshId: data.meshId || "",
    mode: studioMode
   });
  } catch (err) {
   stopAnimTimer();
   if (sTerminalState) sTerminalState.textContent = "FAILED";
   const msg = err?.status
    ? `HTTP ${err.status}: ${err.message}`
    : (err?.message || "Studio upload failed.");
   log(`! ${msg}`, "warning");
   noticeText(msg, true);
  } finally {
   activeJob = false;
   updateButton();
  }
 }

 function initStudioPalette() {
  if (!sPalette) return;
  sPalette.replaceChildren();
  for (const hex of STUDIO_PALETTE) {
   const btn = document.createElement("button");
   btn.type = "button";
   btn.className = "studio-swatch-btn";
   btn.style.background = hex;
   btn.title = hex;
   btn.setAttribute("aria-label", `Select color ${hex}`);
   btn.addEventListener("click", () => {
    setStudioColor(hex);
    if (studioTool === "eraser" || studioTool === "zoom") {
     setStudioTool("pencil");
    }
   });
   sPalette.appendChild(btn);
  }
 }

 function renderRecolorItems() {
  if (!rItemsGrid) return;
  rItemsGrid.replaceChildren();
  for (const itemName of RECOLOR_ITEMS) {
   const label = document.createElement("label");
   label.className = "recolor-item-chip";
   const cb = document.createElement("input");
   cb.type = "checkbox";
   cb.checked = selectedRecolorItems.has(itemName);
   cb.addEventListener("change", () => {
    if (cb.checked) selectedRecolorItems.add(itemName);
    else selectedRecolorItems.delete(itemName);
    updateRecolorCount();
   });
   const span = document.createElement("span");
   span.textContent = itemName;
   label.append(cb, span);
   rItemsGrid.appendChild(label);
  }
  updateRecolorCount();
 }

 function updateRecolorCount() {
  if (rSelectedCount) {
   rSelectedCount.textContent = `(${selectedRecolorItems.size}/${RECOLOR_ITEMS.length})`;
  }
 }

 function setRecolorMode(mode) {
  recolorMode = mode === "accent_shift" ? "accent_shift" : "tint";
  if (rModeLabel) {
   rModeLabel.textContent = recolorMode === "accent_shift" ? "Accent shift" : "Tint";
  }
  for (const opt of rModeOptions) {
   opt.classList.toggle("selected", opt.dataset.mode === recolorMode);
  }
  if (rModeMenu) rModeMenu.classList.add("hidden");
  if (rModeToggle) rModeToggle.setAttribute("aria-expanded", "false");
  if (rModeChevron) rModeChevron.classList.remove("open");
 }

 function setOverlayMode(mode) {
  overlayMode = mode === "blocks" ? "blocks" : "sky";
  if (oModeLabel) {
   oModeLabel.textContent = overlayMode === "blocks" ? "Blocks" : "Sky";
  }
  for (const opt of oModeOptions) {
   opt.classList.toggle("selected", opt.dataset.overlayMode === overlayMode);
  }
  if (oModeMenu) oModeMenu.classList.add("hidden");
  if (oModeToggle) oModeToggle.setAttribute("aria-expanded", "false");
  if (oModeChevron) oModeChevron.classList.remove("open");
  syncOverlayBlocksSettingsUi();
 }

 function setRecolorColor(hexValue) {
  const clean = String(hexValue || "#ffffff").trim();
  const normalized = /^#[0-9a-fA-F]{6}$/.test(clean) ? clean.toLowerCase() : "#ffffff";
  recolorHex = normalized;
  if (rColorPicker) rColorPicker.value = normalized;
  if (rHexText) rHexText.textContent = normalized;
  if (rSwatch) rSwatch.style.background = normalized;
 }

 async function copyText(text, btn, defaultLabel) {
  if (!text) return;
  try {
   await navigator.clipboard.writeText(text);
  } catch (_) {
   const helper = document.createElement("textarea");
   helper.value = text;
   helper.style.position = "fixed";
   helper.style.opacity = "0";
   document.body.appendChild(helper);
   helper.select();
   document.execCommand("copy");
   document.body.removeChild(helper);
  }
  if (btn) {
   btn.textContent = "Copied";
   setTimeout(() => { btn.textContent = defaultLabel; }, 1400);
  }
 }

 librarySearch?.addEventListener("input", () => {
  clearTimeout(librarySearchTimer);
  librarySearchTimer = setTimeout(renderLibrary, 250);
 });

 for (const btn of navButtons) {
  btn.addEventListener("click", () => {
   if (btn.disabled || activeJob) return;
   switchPage(btn.dataset.page);
  });
 }

 studioNavToggle?.addEventListener("click", e => {
  e.stopPropagation();
  if (activeJob || !studioDropdown) return;
  const opening = studioDropdown.classList.contains("hidden");
  studioDropdown.classList.toggle("hidden", !opening);
  studioNavToggle.setAttribute("aria-expanded", String(opening));
 });

 for (const item of studioDropdownItems) {
  item.addEventListener("click", e => {
   e.stopPropagation();
   if (activeJob) return;
   closeStudioMenu();
   switchPage("studio", item.dataset.studioMode === "texture" ? "texture" : "mesh");
  });
 }

 browse?.addEventListener("click", e => { e.stopPropagation(); input?.click(); });
 zone?.addEventListener("click", () => input?.click());
 zone?.addEventListener("keydown", e => {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input?.click(); }
 });
 input?.addEventListener("change", e => setFileForMode(e.target.files?.[0], "home"));
 remove?.addEventListener("click", () => reset("home"));
 ["dragenter", "dragover"].forEach(t => zone?.addEventListener(t, e => { e.preventDefault(); zone.classList.add("dragover"); }));
 ["dragleave", "drop"].forEach(t => zone?.addEventListener(t, e => { e.preventDefault(); zone.classList.remove("dragover"); }));
 zone?.addEventListener("drop", e => setFileForMode(e.dataTransfer?.files?.[0], "home"));
 port?.addEventListener("click", () => executeJob(selectedFile));

 rBrowse?.addEventListener("click", e => { e.stopPropagation(); rInput?.click(); });
 rZone?.addEventListener("click", () => rInput?.click());
 rZone?.addEventListener("keydown", e => {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); rInput?.click(); }
 });
 rInput?.addEventListener("change", e => setFileForMode(e.target.files?.[0], "recolor"));
 rRemove?.addEventListener("click", () => reset("recolor"));
 ["dragenter", "dragover"].forEach(t => rZone?.addEventListener(t, e => { e.preventDefault(); rZone.classList.add("dragover"); }));
 ["dragleave", "drop"].forEach(t => rZone?.addEventListener(t, e => { e.preventDefault(); rZone.classList.remove("dragover"); }));
 rZone?.addEventListener("drop", e => setFileForMode(e.dataTransfer?.files?.[0], "recolor"));

 oBrowse?.addEventListener("click", e => { e.stopPropagation(); oInput?.click(); });
 oZone?.addEventListener("click", () => oInput?.click());
 oZone?.addEventListener("keydown", e => {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); oInput?.click(); }
 });
 oInput?.addEventListener("change", e => setFileForMode(e.target.files?.[0], "overlay"));
 oRemove?.addEventListener("click", () => reset("overlay"));
 ["dragenter", "dragover"].forEach(t => oZone?.addEventListener(t, e => { e.preventDefault(); oZone.classList.add("dragover"); }));
 ["dragleave", "drop"].forEach(t => oZone?.addEventListener(t, e => { e.preventDefault(); oZone.classList.remove("dragover"); }));
 oZone?.addEventListener("drop", e => setFileForMode(e.dataTransfer?.files?.[0], "overlay"));

 rModeToggle?.addEventListener("click", () => {
  if (!rModeMenu) return;
  const opening = rModeMenu.classList.contains("hidden");
  rModeMenu.classList.toggle("hidden", !opening);
  rModeToggle.setAttribute("aria-expanded", String(opening));
  rModeChevron?.classList.toggle("open", opening);
 });

 for (const opt of rModeOptions) {
  opt.addEventListener("click", () => setRecolorMode(opt.dataset.mode));
 }

 oModeToggle?.addEventListener("click", () => {
  if (!oModeMenu) return;
  const opening = oModeMenu.classList.contains("hidden");
  oModeMenu.classList.toggle("hidden", !opening);
  oModeToggle.setAttribute("aria-expanded", String(opening));
  oModeChevron?.classList.toggle("open", opening);
  closeOverlayBlocksPopover();
 });

 for (const opt of oModeOptions) {
  opt.addEventListener("click", () => setOverlayMode(opt.dataset.overlayMode));
 }

 oBlocksSettingsBtn?.addEventListener("click", e => {
  e.stopPropagation();
  if (!oBlocksPopover) return;
  const opening = oBlocksPopover.classList.contains("hidden");
  oBlocksPopover.classList.toggle("hidden", !opening);
  oBlocksSettingsBtn.setAttribute("aria-expanded", String(opening));
  oBlocksSettingsBtn.classList.toggle("open", opening);
  if (oModeMenu) {
   oModeMenu.classList.add("hidden");
   oModeToggle?.setAttribute("aria-expanded", "false");
   oModeChevron?.classList.remove("open");
  }
 });

 document.addEventListener("keydown", e => {
  if (e.key === "Escape") closeOverlayBlocksPopover();
 });

 oBlocksPopover?.addEventListener("click", e => e.stopPropagation());

 oWoolToClayToggle?.addEventListener("change", () => {
  overlayWoolToClay = Boolean(oWoolToClayToggle.checked);
  try {
   localStorage.setItem(OVERLAY_WOOL_TO_CLAY_STORAGE_KEY, String(overlayWoolToClay));
  } catch (_) {}
 });

 document.addEventListener("click", e => {
  if (studioDropdown && !studioDropdown.classList.contains("hidden")) {
   if (!studioDropdown.contains(e.target) && !studioNavToggle?.contains(e.target)) {
    closeStudioMenu();
   }
  }
  if (oBlocksPopover && !oBlocksPopover.classList.contains("hidden")) {
   if (!oBlocksPopover.contains(e.target) && !oBlocksSettingsBtn?.contains(e.target)) {
    closeOverlayBlocksPopover();
   }
  }
  if (rModeMenu && !rModeMenu.classList.contains("hidden")) {
   if (!rModeMenu.contains(e.target) && !rModeToggle?.contains(e.target)) {
    rModeMenu.classList.add("hidden");
    rModeToggle?.setAttribute("aria-expanded", "false");
    rModeChevron?.classList.remove("open");
   }
  }
  if (oModeMenu && !oModeMenu.classList.contains("hidden")) {
   if (!oModeMenu.contains(e.target) && !oModeToggle?.contains(e.target)) {
    oModeMenu.classList.add("hidden");
    oModeToggle?.setAttribute("aria-expanded", "false");
    oModeChevron?.classList.remove("open");
   }
  }
 });

 rColorPicker?.addEventListener("input", e => setRecolorColor(e.target.value));
 rColorPicker?.addEventListener("change", e => setRecolorColor(e.target.value));

 rSettingsToggle?.addEventListener("click", () => {
  if (!rItemsPanel) return;
  const opening = rItemsPanel.classList.contains("hidden");
  rItemsPanel.classList.toggle("hidden", !opening);
  rSettingsToggle.setAttribute("aria-expanded", String(opening));
  rSettingsChevron?.classList.toggle("open", opening);
 });

 rSelectAll?.addEventListener("click", () => {
  selectedRecolorItems.clear();
  for (const itemName of RECOLOR_ITEMS) selectedRecolorItems.add(itemName);
  renderRecolorItems();
 });

 rClearAll?.addEventListener("click", () => {
  selectedRecolorItems.clear();
  renderRecolorItems();
 });

 rRunButton?.addEventListener("click", () => {
  if (!recolorFile) return;
  executeJob(recolorFile, {
   recolorHex: recolorHex.replace(/^#/, ""),
   recolorMode,
   recolorItems: Array.from(selectedRecolorItems)
  });
 });

 oRunButton?.addEventListener("click", () => {
  if (!overlayFile) return;
  const extra = { overlayType: overlayMode };
  if (overlayMode === "blocks") {
   extra.overlayWoolToClay = overlayWoolToClay ? "true" : "false";
  }
  executeJob(overlayFile, extra);
 });

 // Studio events
 sImportBtn?.addEventListener("click", () => sPngInput?.click());
 sPngInput?.addEventListener("change", e => importPngToStudio(e.target.files?.[0]));
 sDownloadBtn?.addEventListener("click", downloadStudioPng);
 sUndoBtn?.addEventListener("click", undoStudio);
 sRedoBtn?.addEventListener("click", redoStudio);
 sClearBtn?.addEventListener("click", () => {
  pushUndoSnapshot();
  pixelGrid.fill(0);
  renderStudioCanvas();
 });

 sGridSizeSelect?.addEventListener("change", e => setStudioGridSize(e.target.value));
 sPixelSizeRange?.addEventListener("input", e => {
  brushSize = Math.max(1, Math.min(8, Number(e.target.value) || 1));
  if (sPixelSizeVal) sPixelSizeVal.textContent = String(brushSize);
 });
 sZoomRange?.addEventListener("input", e => applyZoom(e.target.value));

 for (const btn of sToolButtons) {
  btn.addEventListener("click", () => setStudioTool(btn.dataset.studioTool));
 }

 sColorPicker?.addEventListener("input", e => setStudioColor(e.target.value, true));
 sHexInput?.addEventListener("input", e => {
  const norm = normalizeHex6(e.target.value);
  if (norm) setStudioColor(norm, false);
 });
 sHexInput?.addEventListener("blur", () => {
  if (sHexInput) sHexInput.value = studioColor;
 });

 sCanvas?.addEventListener("pointerdown", handleStudioPointerDown);
 window.addEventListener("pointermove", handleStudioPointerMove);
 window.addEventListener("pointerup", handleStudioPointerUp);
 window.addEventListener("resize", () => {
  if (currentPage === "studio") syncStudioCanvasSize();
 });

 // ---------- Build Pack (draw the 24 BridgeDuels items) ----------
 const BUILD_KEY = "kodamesh_build_pack";
 const BUILD_ITEMS = PACK_ITEM_FILES.filter(n => n !== "stone_sword.png");
 let buildOn = false, buildIndex = 0, meshBackup = null;
 let buildSlots = {};
 try { buildSlots = JSON.parse(localStorage.getItem(BUILD_KEY)) || {}; } catch (_) {}

 const buildLabel = f => f.replace(".png", "").replace(/_/g, " ");
 const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  if (tag === "button") node.type = "button";
  return node;
 };

 const buildMenu = el("span", "build-menu");
 const buildArrow = el("button", "build-arrow", "▾");
 buildArrow.setAttribute("aria-label", "More Studio options");
 const buildSwitch = el("button", "build-switch hidden", "Build Pack");
 buildMenu.append(buildArrow, buildSwitch);
 const buildBar = el("div", "build-bar hidden");
 const buildFolder = el("button", "build-folder");
 const buildName = el("strong");
 const buildUpload = el("button", "build-upload", "Upload");
 const buildGrid = el("div", "build-grid hidden");
 buildBar.append(buildFolder, buildName, buildUpload);
 const buildTitleRow = el("div", "build-title-row");
 sHeading?.before(buildTitleRow);
 buildTitleRow.append(sHeading, buildMenu);

 // Items panel: third column, next to the canvas
 const buildEditor = studioLayout.querySelector(".studio-editor-grid");
 const buildSide = el("div", "build-side hidden");
 buildSide.append(buildBar, buildGrid);
 buildEditor.append(buildSide);

 // Separate terminal (a copy of the Studio one) and result box
 const buildTerminal = sTerminal.cloneNode(true);
 const copyOf = node => {
  const found = buildTerminal.querySelector(`#${node.id}`);
  found.id = node.id.replace("studio-", "build-");
  return found;
 };
 buildTerminal.id = "build-terminal-panel";
 buildUi = {
  noticeEl: sNotice,
  terminalEl: buildTerminal,
  terminalOutputEl: copyOf(sTerminalOutput),
  terminalStateEl: copyOf(sTerminalState),
  progressLabelEl: copyOf(sProgressLabel),
  progressStatusEl: copyOf(sProgressStatus),
  progressTrackEl: copyOf(sProgressTrack),
  progressFillEl: copyOf(sProgressFill)
 };
 const buildResultBox = el("div", "build-result hidden");
 const buildResult = el("textarea");
 buildResult.readOnly = true;
 const buildCopy = el("button", "build-switch", "Copy");
 buildCopy.addEventListener("click", () => navigator.clipboard?.writeText(buildResult.value));
 buildResultBox.append(buildResult, buildCopy);
 const buildOutput = el("div", "hidden");
 buildOutput.append(buildTerminal, buildResultBox);
 sTerminal.after(buildOutput);

 function gridToUrl() {
  const c = document.createElement("canvas");
  c.width = c.height = gridSize;
  const ctx = c.getContext("2d");
  const data = ctx.createImageData(gridSize, gridSize);
  data.data.set(pixelGrid);
  ctx.putImageData(data, 0, 0);
  return c.toDataURL("image/png");
 }

 const buildDone = () => BUILD_ITEMS.filter(n => buildSlots[n]).length;

 function refreshBuild() {
  const done = buildDone();
  const file = BUILD_ITEMS[buildIndex];
  buildFolder.textContent = `📁 ${done}/${BUILD_ITEMS.length}`;
  buildFolder.classList.toggle("complete", done === BUILD_ITEMS.length);
  buildName.textContent = `Drawing: ${buildLabel(file)}`;
  buildUpload.disabled = done !== BUILD_ITEMS.length;
  buildGrid.replaceChildren(...BUILD_ITEMS.map((name, i) => {
   const slot = el("button", "build-slot" + (buildSlots[name] ? " done" : "") + (i === buildIndex ? " current" : ""));
   const img = el("img");
   if (buildSlots[name]) img.src = buildSlots[name].url;
   img.alt = "";
   slot.append(img, el("span", "", buildLabel(name)));
   slot.addEventListener("click", () => { saveSlot(); loadSlot(i); });
   return slot;
  }));
 }

 // An item counts as drawn once it has at least one visible pixel.
 function saveSlot() {
  if (!buildOn) return;
  const file = BUILD_ITEMS[buildIndex];
  const painted = pixelGrid.some((v, i) => i % 4 === 3 && v > 0);
  const next = painted ? { size: gridSize, url: gridToUrl() } : null;
  if ((buildSlots[file]?.url || null) === (next?.url || null)) return;
  if (next) buildSlots[file] = next; else delete buildSlots[file];
  try { localStorage.setItem(BUILD_KEY, JSON.stringify(buildSlots)); } catch (_) {}
  refreshBuild();
 }

 function setCanvas(size, data) {
  gridSize = size;
  pixelGrid = data;
  undoStack.length = 0;
  redoStack.length = 0;
  if (sGridSizeSelect) sGridSizeSelect.value = String(size);
  syncStudioCanvasSize();
  renderStudioCanvas();
 }

 function loadSlot(i) {
  buildIndex = i;
  const saved = buildSlots[BUILD_ITEMS[i]];
  const size = saved?.size || 16;
  setCanvas(size, new Uint8Array(size * size * 4));
  refreshBuild();
  if (!saved) return;
  const img = new Image();
  img.onload = () => {
   if (!buildOn || buildIndex !== i) return;
   const c = document.createElement("canvas");
   c.width = c.height = size;
   const ctx = c.getContext("2d");
   ctx.drawImage(img, 0, 0);
   setCanvas(size, new Uint8Array(ctx.getImageData(0, 0, size, size).data));
  };
  img.src = saved.url;
 }

 function setBuildMode(on) {
  if (on === buildOn) return;
  if (on) {
   meshBackup = { size: gridSize, data: pixelGrid };
   buildOn = true;
  } else {
   saveSlot();
   buildOn = false;
   setCanvas(meshBackup.size, meshBackup.data);
  }
  buildSide.classList.toggle("hidden", !on);
  buildBar.classList.toggle("hidden", !on);
  buildGrid.classList.toggle("hidden", !on);
  buildEditor.classList.toggle("building", on);
  buildOutput.classList.toggle("hidden", !on);
  sTerminal.classList.add("hidden");
  sUploadBtn?.classList.toggle("hidden", on);
  buildSwitch.textContent = on ? "Mesh Creator" : "Build Pack";
  if (on) {
   if (sEyebrow) sEyebrow.textContent = "Studio / Build Pack";
   if (sHeading) sHeading.textContent = "Build Pack";
   if (sSubtitle) sSubtitle.textContent = "Draw or import all 24 items to upload your BridgeDuels texture pack";
   loadSlot(buildIndex);
  }
  syncRoute();
 }

 async function uploadBuiltPack() {
  // Wait for a just-imported or just-drawn image to be saved.
  saveSlot();
  if (buildDone() !== BUILD_ITEMS.length) return;
  if (activeJob) return noticeText("Wait for the current upload to finish.", true);
  const zip = new JSZip();
  for (const name of BUILD_ITEMS) {
   zip.file(`assets/minecraft/textures/items/${name}`, buildSlots[name].url.split(",")[1], { base64: true });
  }
  const file = new File([await zip.generateAsync({ type: "blob" })], "My Build Pack.zip", { type: "application/zip" });
  buildResultBox.classList.add("hidden");
  buildRun = true;
  try {
   await executeJob(file, { noSwordSwap: "true" });
  } finally {
   buildRun = false;
  }
 }

 buildArrow.addEventListener("click", () => buildSwitch.classList.toggle("hidden"));
 buildSwitch.addEventListener("click", () => {
  buildSwitch.classList.add("hidden");
  if (buildOn) applyStudioModeUi("mesh");
  else setBuildMode(true);
 });
 buildFolder.addEventListener("click", () => { saveSlot(); buildGrid.classList.toggle("hidden"); });
 buildUpload.addEventListener("click", uploadBuiltPack);
 setInterval(saveSlot, 500);

 sUploadBtn?.addEventListener("click", uploadStudioAsset);

 closeStudioResult?.addEventListener("click", closeStudioResultModal);
 studioResultModal?.addEventListener("click", e => {
  if (e.target === studioResultModal) closeStudioResultModal();
 });
 copyStudioTextureId?.addEventListener("click", () => {
  if (!studioTextureIdInput?.value) return;
  copyText(studioTextureIdInput.value, copyStudioTextureId, "Copy");
 });
 copyStudioMeshId?.addEventListener("click", () => {
  if (!studioMeshIdInput?.value) return;
  copyText(studioMeshIdInput.value, copyStudioMeshId, "Copy");
 });

 closeResults?.addEventListener("click", () => reset(currentPage));
 modal?.addEventListener("click", e => { if (e.target === modal) reset(currentPage); });
 document.addEventListener("keydown", e => {
  if (e.key === "Escape") {
   closeStudioMenu();
   closeOverlayBlocksPopover();
   if (studioModalOpen) closeStudioResultModal();
   else if (modalOpen) reset(currentPage);
  }
 });

 copyMain?.addEventListener("click", () => {
  if (!mainOutput?.value) return;
  copyText(mainOutput.value, copyMain, "Copy JSON");
 });

 // ---- Nueva navegación (Landing / Tools / Library / Ctrl K) ----
 function goLibrary(query = null) {
  if (activeJob) return;
  switchPage("library");
  if (librarySearch) {
   if (query !== null) { librarySearch.value = query; renderLibrary(); }
   librarySearch.focus();
  }
 }
 for (const el of document.querySelectorAll("[data-goto]")) {
  el.addEventListener("click", e => { e.preventDefault(); if (!activeJob) switchPage(el.dataset.goto); });
 }
 for (const item of document.querySelectorAll("[data-tool-page]")) {
  item.addEventListener("click", e => {
   e.stopPropagation();
   if (activeJob) return;
   switchPage(item.dataset.toolPage);
  });
 }
 $("hero-browse")?.addEventListener("click", () => goLibrary());
 $("nav-search")?.addEventListener("click", () => goLibrary());
 $("hero-search")?.addEventListener("keydown", e => {
  if (e.key === "Enter") goLibrary(e.target.value.trim());
 });
 document.addEventListener("keydown", e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
   e.preventDefault();
   goLibrary();
  }
 });
 window.KodaNav = { switchPage, goLibrary };

 initStudioPalette();
 setStudioColor("#0f172a");
 syncStudioCanvasSize();
 renderStudioCanvas();
 applyStudioModeUi("mesh");

 // ---------- Direcciones #/nombre ----------
 function currentRoute() {
  if (currentPage === "landing") return "";
  if (currentPage !== "studio") return currentPage;
  if (buildOn) return "build-pack";
  return studioMode === "texture" ? "texture-creator" : "mesh-creator";
 }

 function syncRoute() {
  if (!routeReady) return;
  const hash = currentRoute() ? `#/${currentRoute()}` : "";
  if (location.hash !== hash) history.pushState(null, "", hash || location.pathname + location.search);
 }

 function applyRoute() {
  const route = location.hash.replace(/^#\/?/, "").replace(/\/$/, "").toLowerCase();
  routeReady = false;
  if (["home", "overlay", "recolor", "library"].includes(route)) switchPage(route);
  else if (route === "texture-creator") switchPage("studio", "texture");
  else if (route === "mesh-creator" || route === "build-pack") {
   switchPage("studio", "mesh");
   if (route === "build-pack") setBuildMode(true);
  } else switchPage("landing");
  routeReady = true;
 }

 window.addEventListener("popstate", applyRoute);
 window.addEventListener("hashchange", applyRoute);
 if (location.hash) applyRoute();
 routeReady = true;

 renderRecolorItems();
 setRecolorMode("tint");
 setOverlayMode("sky");
 setRecolorColor("#ffffff");

 if (!API_BASE_URL || API_BASE_URL.includes("YOUR-BACKEND")) {
  noticeText("Site setup required: add your backend URL in js/config.js.", true);
 }
 updateButton();
})();

// ================= UPLOAD WIZARD + CREATOR PACKS =================
(() => {
  const config = window.KODAMESH_CONFIG || {};
  const API_BASE_URL = String(config.API_BASE_URL || "").replace(/\/$/, "");
  const api = (p) => API_BASE_URL + p;
  const $ = (id) => document.getElementById(id);

  // Persistent anonymous owner ID so private packs stay visible only to their creator
  const OWNER_KEY = "kodamesh_owner_id";
  function getOwnerId() {
    try {
      let id = localStorage.getItem(OWNER_KEY);
      if (!id) {
        id = (crypto.randomUUID ? crypto.randomUUID() : "km-" + Date.now() + "-" + Math.random().toString(36).slice(2, 10));
        localStorage.setItem(OWNER_KEY, id);
      }
      return id;
    } catch (_) {
      return "anon";
    }
  }
  const OWNER_ID = getOwnerId();

  // ---------------- Elements ----------------
  const navUploadBtn = $("nav-upload-btn");
  const uploadModal = $("upload-pack-modal");
  const closeUploadModalBtn = $("close-upload-modal");
  const stepBtns = Array.from(document.querySelectorAll(".upload-step-btn[data-step]"));
  const stepPanels = Array.from(document.querySelectorAll(".upload-step-panel[data-step-panel]"));
  const upBackBtn = $("up-back-btn");
  const upNextBtn = $("up-next-btn");
  const upError = $("up-error");

  // Step 0: Upload
  const upDropzone = $("up-dropzone");
  const upFileInput = $("up-file-input");
  const upFileStatus = $("up-file-status");

  // Step 1: Info
  const upName = $("up-name");
  const upCreator = $("up-creator");
  const upSummary = $("up-summary");
  const upSummaryCount = $("up-summary-count");
  const upDescription = $("up-description");

  // Step 2: Details
  const upResolution = $("up-resolution");
  const upTagsInput = $("up-tags-input");
  const upTagsCount = $("up-tags-count");
  const upSelectedTags = $("up-selected-tags");
  const upTagSuggestions = $("up-tag-suggestions");

  // Step 3: Images (max 3)
  const upImagesDropzone = $("up-images-dropzone");
  const upImagesInput = $("up-images-input");
  const upImagesCount = $("up-images-count");
  const upImagesGrid = $("up-images-grid");

  // Step 4: Visibility
  const upVisCards = Array.from(document.querySelectorAll(".up-vis-card[data-visibility]"));

  // Library tabs
  const tabHistory = $("library-tab-history");
  const tabCreators = $("library-tab-creators");
  const libraryHeadingTitle = $("library-heading-title");
  const libraryList = $("library-list");
  const librarySearch = $("library-search");
  const creatorPacksGrid = $("creator-packs-grid");

  // Detail modal
  const cpModal = $("creator-pack-modal");
  const closeCpModalBtn = $("close-creator-pack-modal");
  const cpCover = $("cp-detail-cover");
  const cpGallery = $("cp-detail-gallery");
  const cpRes = $("cp-detail-res");
  const cpVis = $("cp-detail-vis");
  const cpTitle = $("cp-modal-title");
  const cpCreator = $("cp-detail-creator");
  const cpSummary = $("cp-detail-summary");
  const cpTags = $("cp-detail-tags");
  const cpDescription = $("cp-detail-description");
  const cpCopyBtn = $("cp-detail-copy-btn");

  // ---------------- State ----------------
  let currentStep = 0;
  let activeLibraryTab = "history"; // "history" | "creators"
  let parsedState = {
    fileName: "",
    rawText: "",
    objectCount: 0,
    valid: false
  };
  let tags = [];
  let images = []; // array of dataURLs (max 3, index 0 = cover thumbnail)
  let visibility = "private";
  let dragImageIdx = null;
  let activeDetailPack = null;
  let creatorSearchTimer = null;

  function showError(msg) {
    if (!upError) return;
    if (!msg) {
      upError.textContent = "";
      upError.classList.add("hidden");
      return;
    }
    upError.textContent = msg;
    upError.classList.remove("hidden");
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // ---------------- BridgeDuels zbase64 (Zstandard) Validator ----------------
  function base64ToUint8(b64) {
    const clean = String(b64 || "").replace(/\s+/g, "");
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function countObjectsInParsed(data) {
    if (Array.isArray(data)) return data.length;
    if (data && typeof data === "object") {
      if (Array.isArray(data.objects)) return data.objects.length;
      if (Array.isArray(data.items)) return data.items.length;
      if (Array.isArray(data.assets)) return data.assets.length;
      return Object.keys(data).length;
    }
    return 0;
  }

  async function validateBridgeDuelsFile(file) {
    if (!file) throw new Error("Choose a .txt, .md, or .json file.");
    const lower = file.name.toLowerCase();
    if (!lower.endsWith(".txt") && !lower.endsWith(".md") && !lower.endsWith(".json")) {
      throw new Error("Invalid format. Only .txt, .md, or .json files are allowed.");
    }
    if (file.size > 15 * 1024 * 1024) {
      throw new Error("File is too large (max 15 MB).");
    }

    const rawText = (await file.text()).trim();
    if (!rawText) throw new Error("The file is empty.");

    let obj;
    try {
      obj = JSON.parse(rawText);
    } catch (_) {
      throw new Error("The file does not contain valid JSON.");
    }

    // Must be BridgeDuels compressed buffer format: { m: null, t: "buffer", zbase64: "..." }
    if (obj && obj.t === "buffer" && typeof obj.zbase64 === "string" && obj.zbase64.length > 0) {
      const compressed = base64ToUint8(obj.zbase64);
      // Verify Zstandard magic header (28 b5 2f fd) or try fzstd directly
      if (!window.fzstd || typeof window.fzstd.decompress !== "function") {
        // Fallback: server will verify zstd if CDN failed
        return { fileName: file.name, rawText, objectCount: 0, note: "BridgeDuels buffer detected (server will verify)." };
      }
      let decompressedBytes;
      try {
        decompressedBytes = window.fzstd.decompress(compressed);
      } catch (err) {
        throw new Error("Could not decompress zbase64 payload. Make sure it is a valid BridgeDuels JSON.");
      }
      const decodedText = new TextDecoder("utf-8", { fatal: false }).decode(decompressedBytes);
      let inner;
      try {
        inner = JSON.parse(decodedText);
      } catch (_) {
        // Sometimes decoded payload starts with or contains JSON; still accept if non-empty
        const start = decodedText.indexOf("{");
        const arrStart = decodedText.indexOf("[");
        const idx = start === -1 ? arrStart : (arrStart === -1 ? start : Math.min(start, arrStart));
        if (idx >= 0) {
          try {
            inner = JSON.parse(decodedText.slice(idx));
          } catch (__) {
            inner = null;
          }
        }
      }
      const count = inner ? countObjectsInParsed(inner) : (decodedText.match(/"[^"]+"\s*:/g) || []).length;
      if (count <= 0) {
        throw new Error("No BridgeDuels objects were found after decompressing zbase64.");
      }
      return {
        fileName: file.name,
        rawText,
        objectCount: count,
        note: `Valid BridgeDuels pack · ${count} object(s) detected.`
      };
    }

    throw new Error('This file is not a BridgeDuels JSON (expected {"t":"buffer","zbase64":"..."}).');
  }

  async function handlePackFile(file) {
    showError("");
    if (upFileStatus) upFileStatus.classList.add("hidden");
    parsedState = { fileName: "", rawText: "", objectCount: 0, valid: false };
    try {
      const info = await validateBridgeDuelsFile(file);
      parsedState = {
        fileName: info.fileName,
        rawText: info.rawText,
        objectCount: info.objectCount,
        valid: true
      };
      if (upFileStatus) {
        upFileStatus.textContent = `${info.fileName} — ${info.note}`;
        upFileStatus.classList.remove("hidden");
      }
      if (upName && !upName.value.trim()) {
        upName.value = info.fileName.replace(/\.(txt|md|json)$/i, "").slice(0, 80);
      }
    } catch (err) {
      showError(err?.message || "Invalid file.");
    }
  }

  // ---------------- Tags (max 5) ----------------
  function renderTags() {
    if (upTagsCount) upTagsCount.textContent = `${tags.length}/5`;
    if (upSelectedTags) {
      upSelectedTags.replaceChildren();
      upSelectedTags.classList.toggle("hidden", tags.length === 0);
      for (const t of tags) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "up-tag-chip selected";
        chip.textContent = `${t} ×`;
        chip.addEventListener("click", () => {
          tags = tags.filter((x) => x !== t);
          renderTags();
        });
        upSelectedTags.appendChild(chip);
      }
    }
    if (upTagSuggestions) {
      upTagSuggestions.querySelectorAll("[data-tag]").forEach((btn) => {
        btn.classList.toggle("selected", tags.includes(btn.dataset.tag));
      });
    }
  }

  function addTag(raw) {
    const clean = String(raw || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 24);
    if (!clean || tags.includes(clean)) return;
    if (tags.length >= 5) {
      showError("Maximum 5 tags allowed.");
      return;
    }
    showError("");
    tags.push(clean);
    renderTags();
  }

  // ---------------- Images (max 3, drag-to-reorder) ----------------
  function readImageAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          // Resize to keep uploads fast & compact (max 1280px wide)
          const maxW = 1280;
          const scale = img.width > maxW ? maxW / img.width : 1;
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.round(img.width * scale));
          canvas.height = Math.max(1, Math.round(img.height * scale));
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL("image/jpeg", 0.85));
        };
        img.onerror = () => reject(new Error("Could not read image."));
        img.src = reader.result;
      };
      reader.onerror = () => reject(new Error("Could not load image file."));
      reader.readAsDataURL(file);
    });
  }

  async function addImageFiles(fileList) {
    showError("");
    const arr = Array.from(fileList || []).filter((f) => f.type.startsWith("image/"));
    if (!arr.length) return;
    for (const file of arr) {
      if (images.length >= 3) {
        showError("You can upload a maximum of 3 images.");
        break;
      }
      try {
        const url = await readImageAsDataUrl(file);
        images.push(url);
      } catch (err) {
        showError(err.message);
      }
    }
    renderImages();
  }

  function renderImages() {
    if (upImagesCount) upImagesCount.textContent = `(${images.length}/3)`;
    if (!upImagesGrid) return;
    upImagesGrid.replaceChildren();
    images.forEach((src, idx) => {
      const item = document.createElement("div");
      item.className = "up-img-item";
      item.draggable = true;

      const img = document.createElement("img");
      img.src = src;
      img.alt = `Pack image ${idx + 1}`;
      item.appendChild(img);

      if (idx === 0) {
        const badge = document.createElement("span");
        badge.className = "up-img-badge";
        badge.textContent = "Thumbnail";
        item.appendChild(badge);
      }

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "up-img-remove";
      removeBtn.textContent = "×";
      removeBtn.setAttribute("aria-label", "Remove image");
      removeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        images.splice(idx, 1);
        renderImages();
      });
      item.appendChild(removeBtn);

      item.addEventListener("dragstart", () => {
        dragImageIdx = idx;
        item.classList.add("dragging");
      });
      item.addEventListener("dragend", () => {
        dragImageIdx = null;
        item.classList.remove("dragging");
      });
      item.addEventListener("dragover", (e) => e.preventDefault());
      item.addEventListener("drop", (e) => {
        e.preventDefault();
        if (dragImageIdx === null || dragImageIdx === idx) return;
        const [moved] = images.splice(dragImageIdx, 1);
        images.splice(idx, 0, moved);
        renderImages();
      });

      upImagesGrid.appendChild(item);
    });
  }

  // ---------------- Wizard Navigation ----------------
  function setStep(step) {
    currentStep = Math.max(0, Math.min(4, step));
    showError("");
    stepPanels.forEach((panel) => {
      panel.classList.toggle("hidden", Number(panel.dataset.stepPanel) !== currentStep);
    });
    stepBtns.forEach((btn) => {
      const s = Number(btn.dataset.step);
      btn.classList.toggle("active", s === currentStep);
      btn.classList.toggle("done", s < currentStep);
    });
    if (upBackBtn) upBackBtn.classList.toggle("hidden", currentStep === 0);
    if (upNextBtn) {
      if (currentStep === 4) {
        upNextBtn.textContent = visibility === "public" ? "Publish pack" : "Save draft";
      } else {
        upNextBtn.textContent = "Next";
      }
    }
  }

  function openUploadModal() {
    if (!uploadModal) return;
    uploadModal.classList.remove("hidden");
    setStep(0);
  }

  function resetUploadModal() {
    parsedState = { fileName: "", rawText: "", objectCount: 0, valid: false };
    tags = [];
    images = [];
    visibility = "private";
    if (upFileInput) upFileInput.value = "";
    if (upFileStatus) { upFileStatus.textContent = ""; upFileStatus.classList.add("hidden"); }
    if (upName) upName.value = "";
    if (upCreator) upCreator.value = "";
    if (upSummary) upSummary.value = "";
    if (upSummaryCount) upSummaryCount.textContent = "0/280";
    if (upDescription) upDescription.value = "";
    if (upResolution) upResolution.value = "16x";
    if (upTagsInput) upTagsInput.value = "";
    upVisCards.forEach((c) => c.classList.toggle("selected", c.dataset.visibility === "private"));
    renderTags();
    renderImages();
    setStep(0);
  }

  function closeUploadModal() {
    if (uploadModal) uploadModal.classList.add("hidden");
  }

  function validateStep(step) {
    if (step === 0 && !parsedState.valid) {
      showError("Please upload a valid BridgeDuels .txt, .md, or .json file first.");
      return false;
    }
    if (step === 1) {
      if (!String(upName?.value || "").trim()) {
        showError("Please enter a pack name.");
        return false;
      }
      if (!String(upCreator?.value || "").trim()) {
        showError("Please enter your packer name.");
        return false;
      }
    }
    return true;
  }

  async function submitCreatorPack() {
    if (!validateStep(0) || !validateStep(1)) return;
    if (!API_BASE_URL || API_BASE_URL.includes("YOUR-BACKEND")) {
      showError("API_BASE_URL is not configured in js/config.js.");
      return;
    }

    if (upNextBtn) {
      upNextBtn.disabled = true;
      upNextBtn.textContent = "Saving...";
    }
    showError("");

    try {
      const payload = {
        ownerId: OWNER_ID,
        name: String(upName?.value || "").trim(),
        creator: String(upCreator?.value || "").trim(),
        summary: String(upSummary?.value || "").trim(),
        description: String(upDescription?.value || "").trim(),
        resolution: String(upResolution?.value || "16x"),
        tags,
        images,
        visibility,
        rawJson: parsedState.rawText,
        objectCount: parsedState.objectCount
      };
      const res = await fetch(api("/api/creator-packs"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not save pack.");

      resetUploadModal();
      closeUploadModal();

      // Switch to Library -> Creator Packs to show the newly uploaded pack
      if (window.KodaNav && typeof window.KodaNav.switchPage === "function") {
        window.KodaNav.switchPage("library");
      }
      switchLibraryTab("creators");
    } catch (err) {
      showError(err?.message || "Could not save pack.");
    } finally {
      if (upNextBtn) {
        upNextBtn.disabled = false;
        upNextBtn.textContent = visibility === "public" ? "Publish pack" : "Save draft";
      }
    }
  }

  // ---------------- Library: Creator Packs tab ----------------
  function switchLibraryTab(tab) {
    activeLibraryTab = tab === "creators" ? "creators" : "history";
    tabHistory?.classList.toggle("active", activeLibraryTab === "history");
    tabHistory?.setAttribute("aria-selected", String(activeLibraryTab === "history"));
    tabCreators?.classList.toggle("active", activeLibraryTab === "creators");
    tabCreators?.setAttribute("aria-selected", String(activeLibraryTab === "creators"));

    if (libraryHeadingTitle) {
      libraryHeadingTitle.textContent = activeLibraryTab === "creators" ? "CREATOR PACKS" : "PORT HISTORY";
    }
    libraryList?.classList.toggle("hidden", activeLibraryTab !== "history");
    creatorPacksGrid?.classList.toggle("hidden", activeLibraryTab !== "creators");

    if (activeLibraryTab === "creators") {
      renderCreatorPacks();
    }
  }

  async function renderCreatorPacks() {
    if (!creatorPacksGrid) return;
    if (!API_BASE_URL || API_BASE_URL.includes("YOUR-BACKEND")) {
      creatorPacksGrid.innerHTML = '<div class="library-empty">Configure API_BASE_URL in js/config.js to view Creator Packs.</div>';
      return;
    }

    const q = encodeURIComponent(String(librarySearch?.value || "").trim());
    const owner = encodeURIComponent(OWNER_ID);

    try {
      const res = await fetch(api(`/api/creator-packs?q=${q}&ownerId=${owner}&limit=60`));
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Request failed");
      const items = Array.isArray(data.items) ? data.items : [];
      creatorPacksGrid.replaceChildren();
      if (!items.length) {
        const empty = document.createElement("div");
        empty.className = "library-empty";
        empty.textContent = q ? "No matching creator packs found." : "No creator packs uploaded yet. Click Upload to share yours!";
        creatorPacksGrid.appendChild(empty);
        return;
      }

      for (const pack of items) {
        const card = document.createElement("button");
        card.type = "button";
        card.className = "cp-card";

        if (pack.coverImage) {
          const img = document.createElement("img");
          img.className = "cp-card-cover";
          img.src = pack.coverImage;
          img.alt = pack.name;
          card.appendChild(img);
        } else {
          const ph = document.createElement("div");
          ph.className = "cp-card-cover-placeholder";
          ph.textContent = pack.resolution || "16x";
          card.appendChild(ph);
        }

        const body = document.createElement("div");
        body.className = "cp-card-body";

        const top = document.createElement("div");
        top.className = "cp-card-top";
        top.innerHTML = `<span class="cp-card-res">${escapeHtml(pack.resolution || "16x")}</span>` +
          `<span class="cp-vis-badge ${pack.visibility === "private" ? "private" : "public"}">${pack.visibility === "private" ? "Private" : "Public"}</span>`;

        const title = document.createElement("h3");
        title.className = "cp-card-title";
        title.textContent = pack.name;

        const creator = document.createElement("div");
        creator.className = "cp-card-creator";
        creator.textContent = `by ${pack.creator}`;

        body.append(top, title, creator);

        if (pack.summary) {
          const sum = document.createElement("p");
          sum.className = "cp-card-summary";
          sum.textContent = pack.summary;
          body.appendChild(sum);
        }

        if (Array.isArray(pack.tags) && pack.tags.length) {
          const tagWrap = document.createElement("div");
          tagWrap.className = "cp-card-tags";
          pack.tags.slice(0, 5).forEach((t) => {
            const span = document.createElement("span");
            span.className = "cp-card-tag";
            span.textContent = t;
            tagWrap.appendChild(span);
          });
          body.appendChild(tagWrap);
        }

        card.appendChild(body);
        card.addEventListener("click", () => openCreatorPackDetail(pack.id));
        creatorPacksGrid.appendChild(card);
      }
    } catch (_) {
      creatorPacksGrid.innerHTML = '<div class="library-empty">Could not load Creator Packs. Try again later.</div>';
    }
  }

  async function openCreatorPackDetail(id) {
    if (!cpModal) return;
    try {
      const res = await fetch(api(`/api/creator-packs/${encodeURIComponent(id)}?ownerId=${encodeURIComponent(OWNER_ID)}`));
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.pack) throw new Error(data.error || "Pack not found.");
      const p = data.pack;
      activeDetailPack = p;

      if (cpRes) cpRes.textContent = p.resolution || "16x";
      if (cpVis) {
        cpVis.textContent = p.visibility === "private" ? "PRIVATE" : "PUBLIC";
        cpVis.className = `cp-vis-badge ${p.visibility === "private" ? "private" : "public"}`;
      }
      if (cpTitle) cpTitle.textContent = p.name;
      if (cpCreator) cpCreator.textContent = `by ${p.creator}`;
      if (cpSummary) cpSummary.textContent = p.summary || "";
      if (cpDescription) {
        cpDescription.textContent = p.description || "No description provided.";
        cpDescription.classList.toggle("hidden", !p.description);
      }
      if (cpTags) {
        cpTags.replaceChildren();
        (p.tags || []).forEach((t) => {
          const span = document.createElement("span");
          span.className = "cp-card-tag";
          span.textContent = t;
          cpTags.appendChild(span);
        });
      }

      const imgs = Array.isArray(p.images) ? p.images : [];
      if (cpCover) {
        if (imgs.length) {
          cpCover.src = imgs[0];
          cpCover.classList.remove("hidden");
        } else {
          cpCover.classList.add("hidden");
        }
      }
      if (cpGallery) {
        cpGallery.replaceChildren();
        if (imgs.length > 1) {
          imgs.forEach((src, i) => {
            const thumb = document.createElement("img");
            thumb.src = src;
            thumb.alt = `Preview ${i + 1}`;
            if (i === 0) thumb.classList.add("active");
            thumb.addEventListener("click", () => {
              if (cpCover) cpCover.src = src;
              cpGallery.querySelectorAll("img").forEach((el) => el.classList.remove("active"));
              thumb.classList.add("active");
            });
            cpGallery.appendChild(thumb);
          });
        }
      }

      if (cpCopyBtn) cpCopyBtn.textContent = "Copy JSON";
      cpModal.classList.remove("hidden");
    } catch (err) {
      alert(err?.message || "Could not open pack.");
    }
  }

  // ---------------- Event Bindings ----------------
  navUploadBtn?.addEventListener("click", openUploadModal);
  closeUploadModalBtn?.addEventListener("click", closeUploadModal);
  uploadModal?.addEventListener("click", (e) => {
    if (e.target === uploadModal) closeUploadModal();
  });

  stepBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetStep = Number(btn.dataset.step);
      if (targetStep <= currentStep || validateStep(currentStep)) {
        setStep(targetStep);
      }
    });
  });

  upBackBtn?.addEventListener("click", () => setStep(currentStep - 1));
  upNextBtn?.addEventListener("click", () => {
    if (currentStep < 4) {
      if (validateStep(currentStep)) setStep(currentStep + 1);
    } else {
      submitCreatorPack();
    }
  });

  // Step 0 file drop/select
  upDropzone?.addEventListener("click", () => upFileInput?.click());
  upDropzone?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); upFileInput?.click(); }
  });
  upFileInput?.addEventListener("change", (e) => handlePackFile(e.target.files?.[0]));
  ["dragenter", "dragover"].forEach((ev) => upDropzone?.addEventListener(ev, (e) => { e.preventDefault(); upDropzone.classList.add("dragover"); }));
  ["dragleave", "drop"].forEach((ev) => upDropzone?.addEventListener(ev, (e) => { e.preventDefault(); upDropzone.classList.remove("dragover"); }));
  upDropzone?.addEventListener("drop", (e) => handlePackFile(e.dataTransfer?.files?.[0]));

  // Step 1 summary counter
  upSummary?.addEventListener("input", () => {
    if (upSummaryCount) upSummaryCount.textContent = `${upSummary.value.length}/280`;
  });

  // Step 2 tags
  upTagsInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      addTag(upTagsInput.value);
      upTagsInput.value = "";
    }
  });
  upTagSuggestions?.querySelectorAll("[data-tag]").forEach((btn) => {
    btn.addEventListener("click", () => addTag(btn.dataset.tag));
  });

  // Step 3 images
  upImagesDropzone?.addEventListener("click", () => upImagesInput?.click());
  upImagesDropzone?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); upImagesInput?.click(); }
  });
  upImagesInput?.addEventListener("change", (e) => {
    addImageFiles(e.target.files);
    upImagesInput.value = "";
  });
  ["dragenter", "dragover"].forEach((ev) => upImagesDropzone?.addEventListener(ev, (e) => { e.preventDefault(); upImagesDropzone.classList.add("dragover"); }));
  ["dragleave", "drop"].forEach((ev) => upImagesDropzone?.addEventListener(ev, (e) => { e.preventDefault(); upImagesDropzone.classList.remove("dragover"); }));
  upImagesDropzone?.addEventListener("drop", (e) => addImageFiles(e.dataTransfer?.files));

  // Step 4 visibility
  upVisCards.forEach((card) => {
    card.addEventListener("click", () => {
      visibility = card.dataset.visibility === "public" ? "public" : "private";
      upVisCards.forEach((c) => c.classList.toggle("selected", c === card));
      if (currentStep === 4 && upNextBtn) {
        upNextBtn.textContent = visibility === "public" ? "Publish pack" : "Save draft";
      }
    });
  });

  // Library tabs & search
  tabHistory?.addEventListener("click", () => switchLibraryTab("history"));
  tabCreators?.addEventListener("click", () => switchLibraryTab("creators"));
  librarySearch?.addEventListener("input", () => {
    if (activeLibraryTab !== "creators") return;
    clearTimeout(creatorSearchTimer);
    creatorSearchTimer = setTimeout(renderCreatorPacks, 250);
  });

  // Detail modal
  closeCpModalBtn?.addEventListener("click", () => cpModal?.classList.add("hidden"));
  cpModal?.addEventListener("click", (e) => {
    if (e.target === cpModal) cpModal.classList.add("hidden");
  });
  cpCopyBtn?.addEventListener("click", async () => {
    if (!activeDetailPack?.rawJson) return;
    try {
      await navigator.clipboard.writeText(activeDetailPack.rawJson);
    } catch (_) {
      const ta = document.createElement("textarea");
      ta.value = activeDetailPack.rawJson;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    cpCopyBtn.textContent = "Copied!";
    setTimeout(() => { cpCopyBtn.textContent = "Copy JSON"; }, 1400);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (cpModal && !cpModal.classList.contains("hidden")) cpModal.classList.add("hidden");
      else if (uploadModal && !uploadModal.classList.contains("hidden")) closeUploadModal();
    }
  });
})();
