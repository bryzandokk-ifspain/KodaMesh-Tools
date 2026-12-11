(() => {
 const config = window.KODAMESH_CONFIG || {};
 const API_BASE_URL = String(config.API_BASE_URL || "").replace(/\/$/, "");
 const $ = id => document.getElementById(id);
 const LIBRARY_STORAGE_KEY = "kodamesh_port_history_v1";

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

 const NEEDED_SUFFIXES = [
  ...RECOLOR_ITEMS.filter(n => n !== "Skys").map(n => `assets/minecraft/textures/items/${n}`),
  "assets/minecraft/textures/blocks/wool_colored_green.png",
  "assets/minecraft/textures/blocks/wool_colored_blue.png",
  "assets/minecraft/textures/blocks/wool_colored_orange.png",
  "assets/minecraft/textures/blocks/wool_colored_gray.png",
  "assets/minecraft/textures/blocks/wool_colored_cyan.png",
  "assets/minecraft/textures/blocks/wool_colored_yellow.png",
  "assets/minecraft/textures/blocks/wool_colored_purple.png",
  "assets/minecraft/textures/blocks/wool_colored_red.png",
  "assets/minecraft/textures/gui/icons.png",
  "assets/minecraft/mcpatcher/sky/world0/cloud1.png",
  "assets/minecraft/mcpatcher/sky/world0/cloud2.png",
  "assets/minecraft/mcpatcher/sky/world0/starfield01.png",
  "assets/minecraft/mcpatcher/sky/world0/starfield02.png",
  "assets/minecraft/mcpatcher/sky/world0/starfield03.png",
  "assets/minecraft/mcpatcher/sky/world0/starfield04.png",
  "assets/minecraft/mcpatcher/sky/world0/skybox.png",
  "assets/minecraft/mcpatcher/sky/world0/skybox1.png",
  "assets/minecraft/mcpatcher/sky/world0/skybox2.png",
  "assets/minecraft/mcpatcher/sky/world0/skybox3.png",
  "assets/minecraft/mcpatcher/sky/world0/starfield.png"
 ];

 async function createSlimZip(file, overlayType = null) {
  if (!file || !window.JSZip) return file;
  if (file.size <= 35 * 1048576) return file;
  try {
   const srcZip = await window.JSZip.loadAsync(file);
   const outZip = new window.JSZip();
   const mode = String(overlayType || "").toLowerCase();

   const allowedList = mode === "sky"
    ? NEEDED_SUFFIXES.filter(p => p.includes("/mcpatcher/sky/world0/"))
    : mode === "blocks"
     ? NEEDED_SUFFIXES.filter(p => p.includes("/textures/blocks/wool_colored_"))
     : NEEDED_SUFFIXES;

   const copyTasks = [];
   srcZip.forEach((relPath, entry) => {
    if (entry.dir) return;
    const norm = relPath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
    const matchedSuffix = allowedList.find(s => norm === s || norm.endsWith("/" + s));
    if (matchedSuffix) {
     copyTasks.push(
      entry.async("uint8array").then(data => {
       outZip.file(matchedSuffix, data, { compression: "STORE" });
      })
     );
    }
   });

   await Promise.all(copyTasks);
   if (copyTasks.length === 0) return file;
   const blob = await outZip.generateAsync({ type: "blob", compression: "STORE" });
   return new File([blob], file.name, { type: "application/zip" });
  } catch (_) {
   return file;
  }
 }

 async function extractPackIcon1024(file) {
  if (!file || !window.JSZip) return null;
  try {
   const zip = await window.JSZip.loadAsync(file);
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

 function loadLibraryHistory() {
  try {
   const raw = localStorage.getItem(LIBRARY_STORAGE_KEY);
   const parsed = raw ? JSON.parse(raw) : [];
   return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
   return [];
  }
 }

 function saveLibraryHistory(items) {
  try {
   localStorage.setItem(LIBRARY_STORAGE_KEY, JSON.stringify(items.slice(0, 50)));
  } catch (_) {}
 }

 function formatUploadedTime(date = new Date()) {
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
 }

 const navButtons = Array.from(document.querySelectorAll(".nav-button[data-page]"));
 const homeLayout = $("home-layout");
 const recolorLayout = $("recolor-layout");
 const overlayLayout = $("overlay-layout");
 const libraryLayout = $("library-layout");
 const librarySearch = $("library-search");
 const libraryList = $("library-list");

 const modal = $("results-modal");
 const closeResults = $("close-results");
 const mainOutput = $("main-output");
 const copyMain = $("copy-main");
 const skyModal = $("sky-modal");
 const skyOptions = $("sky-options");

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

 let currentPage = "home";
 let selectedFile = null;
 let recolorFile = null;
 let overlayFile = null;
 let lastJobMeta = null;
 let recolorMode = "tint";
 let overlayMode = "sky";
 let recolorHex = "#ffffff";
 const selectedRecolorItems = new Set(RECOLOR_ITEMS);

 let activeJob = false;
 let modalOpen = false;
 let shown = 0;
 let target = 0;
 let animTimer = null;
 let seenLogs = 0;
 let resultsShown = false;

 const sleep = ms => new Promise(r => setTimeout(r, ms));
 const api = p => API_BASE_URL + p;
 const formatSize = n => n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(2)} MB`;

 function updateButton() {
  const apiReady = Boolean(API_BASE_URL) && !API_BASE_URL.includes("YOUR-BACKEND");
  if (port) port.disabled = !selectedFile || activeJob || modalOpen || !apiReady;
  if (rRunButton) rRunButton.disabled = !recolorFile || activeJob || modalOpen || !apiReady;
  if (oRunButton) oRunButton.disabled = !overlayFile || activeJob || modalOpen || !apiReady;
 }

 function activeUi() {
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

 function renderLibrary() {
  if (!libraryList) return;
  const query = String(librarySearch?.value || "").trim().toLowerCase();
  const history = loadLibraryHistory().filter(item =>
   !query || String(item.fileName || "").toLowerCase().includes(query)
  );

  libraryList.replaceChildren();
  if (!history.length) {
   const empty = document.createElement("div");
   empty.className = "library-empty";
   empty.textContent = query ? "No matching packs in history." : "No ported packs saved yet.";
   libraryList.appendChild(empty);
   return;
  }

  for (const item of history) {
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
   sub.textContent = `${item.sizeText} · Uploaded at ${item.uploadedAt}`;

   metaGroup.append(title, sub);
   left.appendChild(metaGroup);

   const copyBtn = document.createElement("button");
   copyBtn.type = "button";
   copyBtn.className = "library-copy-btn";
   copyBtn.textContent = "Copy JSON";
   copyBtn.addEventListener("click", () => copyText(item.jsonText, copyBtn, "Copy JSON"));

   row.append(left, copyBtn);
   libraryList.appendChild(row);
  }
 }

 function switchPage(page) {
  currentPage = page === "recolor" ? "recolor" : page === "overlay" ? "overlay" : page === "library" ? "library" : "home";
  for (const btn of navButtons) {
   btn.classList.toggle("active", btn.dataset.page === currentPage);
  }
  if (homeLayout) homeLayout.classList.toggle("hidden", currentPage !== "home");
  if (recolorLayout) recolorLayout.classList.toggle("hidden", currentPage !== "recolor");
  if (overlayLayout) overlayLayout.classList.toggle("hidden", currentPage !== "overlay");
  if (libraryLayout) libraryLayout.classList.toggle("hidden", currentPage !== "library");
  if (currentPage === "library") renderLibrary();
  updateButton();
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

 function applyPercentDom(p) {
  const clamped = Math.max(0, Math.min(100, Math.round(Number(p) || 0)));
  shown = clamped;
  const { progressLabelEl, progressFillEl, progressTrackEl } = activeUi();
  if (progressLabelEl) progressLabelEl.textContent = clamped + "%";
  if (progressFillEl) {
   progressFillEl.style.width = clamped + "%";
   progressFillEl.style.transition = "width 40ms linear";
  }
  if (progressTrackEl) progressTrackEl.setAttribute("aria-valuenow", String(clamped));
 }

 function stopAnimTimer() {
  if (animTimer) {
   clearTimeout(animTimer);
   animTimer = null;
  }
 }

 function stepAnimate() {
  animTimer = null;
  if (shown >= target) return;
  const gap = target - shown;
  const next = shown + Math.max(8, Math.ceil(gap / 2));
  applyPercentDom(Math.min(target, next));
  if (shown < target) {
   animTimer = setTimeout(stepAnimate, 12);
  }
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
   animTimer = setTimeout(stepAnimate, 8);
  }
 }

 function forceCompleteProgress() {
  stopAnimTimer();
  target = 100;
  applyPercentDom(100);
  const { progressStatusEl, terminalStateEl } = activeUi();
  if (progressStatusEl) progressStatusEl.textContent = "PortPack completed";
  if (terminalStateEl) terminalStateEl.textContent = "COMPLETE";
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

 function reset(targetMode = currentPage) {
  stopAnimTimer();
  resultsShown = false;
  shown = 0;
  target = 0;
  seenLogs = 0;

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
  } else if (targetMode === "home") {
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
  if (copyMain) copyMain.textContent = "Copy JSON";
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

 function savePortToLibrary(mainText, metaObj) {
  if (!mainText || !metaObj) return;
  const current = loadLibraryHistory();
  const entry = {
   id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
   fileName: metaObj.fileName || "pack.zip",
   sizeText: metaObj.sizeText || "0 KB",
   uploadedAt: metaObj.uploadedAt || formatUploadedTime(),
   iconDataUrl: metaObj.iconDataUrl || null,
   jsonText: mainText
  };
  saveLibraryHistory([entry, ...current]);
  renderLibrary();
 }

 function openResultsModal(payload) {
  if (resultsShown) return;
  resultsShown = true;
  forceCompleteProgress();

  const mainText = extractMainOutput(payload);

  if (mainOutput) mainOutput.value = mainText || "{}";
  if (copyMain) {
   copyMain.disabled = !mainText;
   copyMain.textContent = "Copy JSON";
  }

  if (mainText && lastJobMeta) {
   savePortToLibrary(mainText, lastJobMeta);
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

 async function chooseSky(jobId, options, previewsMap = null) {
  if (!Array.isArray(options) || !options.length) throw new Error("No sky options were returned by the server.");
  if (skyOptions) skyOptions.replaceChildren();
  if (skyModal) skyModal.classList.remove("hidden");

  return new Promise((resolve, reject) => {
   let choosing = false;
   for (const [index, rawOption] of options.entries()) {
    const option = typeof rawOption === "string"
     ? { name: rawOption, preview: previewsMap?.[rawOption] || null }
     : (rawOption || { name: "Sky", preview: null });
    const optionName = option.name || ("Sky " + (index + 1));

    const button = document.createElement("button");
    button.type = "button";
    button.className = "sky-option";

    const preview = document.createElement("img");
    preview.alt = optionName + " preview";
    preview.loading = "eager";
    const srcCandidate = option.preview || option.dataUrl || previewsMap?.[optionName] || api("/api/jobs/" + encodeURIComponent(jobId) + "/sky-preview/" + index);
    preview.src = srcCandidate;
    preview.addEventListener("error", () => {
     preview.classList.add("preview-error");
     preview.alt = "Preview unavailable: " + optionName;
    });

    const title = document.createElement("span");
    title.className = "sky-option-name";
    title.textContent = optionName;

    const action = document.createElement("span");
    action.className = "sky-option-action";
    action.textContent = "SELECT THIS SKY";

    button.append(preview, title, action);
    button.addEventListener("click", async () => {
     if (choosing) return;
     choosing = true;
     button.disabled = true;
     try {
      await read(await fetch(api("/api/jobs/" + encodeURIComponent(jobId) + "/sky-selection"), {
       method: "POST",
       headers: { "Content-Type": "application/json" },
       body: JSON.stringify({ skyName: optionName })
      }));
      if (skyModal) skyModal.classList.add("hidden");
      resolve(optionName);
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
  while (true) {
   let d;
   try {
    d = await read(await fetch(api("/api/jobs/" + encodeURIComponent(id))));
    notFoundRetries = 0;
   } catch (err) {
    if (err.status === 404 && notFoundRetries < 10) {
     notFoundRetries++;
     await sleep(100);
     continue;
    }
    throw err;
   }
   const sawFinishLog = renderLogs(d.logs);

   if (d.status === "awaiting_sky_selection") {
    await chooseSky(id, d.skyOptions || [], d.skyPreviews || d.previews || null);
    continue;
   }

   if (d.status === "completed") {
    renderLogs(d.logs);
    forceCompleteProgress();
    return d;
   }

   if (d.status === "failed") {
    throw new Error(d.error || "PortPack failed.");
   }

   const pct = sawFinishLog ? 100 : (d.progress?.percent || 0);
   setTarget(pct, d.progress?.status || d.status);
   await sleep(120);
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
  if (terminalStateEl) terminalStateEl.textContent = "RUNNING";

  stopAnimTimer();
  shown = 0;
  target = 0;
  applyPercentDom(22);
  setTarget(35, "Uploading 0/48");

  try {
   const [slimFile, iconDataUrl] = await Promise.all([
    createSlimZip(file, extraFields.overlayType || null),
    extractPackIcon1024(file)
   ]);
   if (lastJobMeta) lastJobMeta.iconDataUrl = iconDataUrl;

   const form = new FormData();
   form.append("pack", slimFile, slimFile.name);
   for (const [k, v] of Object.entries(extraFields)) {
    if (v !== undefined && v !== null) {
     form.append(k, typeof v === "string" ? v : JSON.stringify(v));
    }
   }
   const startData = await read(await fetch(api("/api/portpack"), { method: "POST", body: form }));
   const completedPayload = await poll(startData.jobId);
   openResultsModal(completedPayload);
  } catch (e) {
   stopAnimTimer();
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
   activeJob = false;
   if (remove) remove.disabled = false;
   if (rRemove) rRemove.disabled = false;
   if (oRemove) oRemove.disabled = false;
   updateButton();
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
  if (rModeLabel) rModeLabel.textContent = recolorMode === "accent_shift" ? "Accent shift" : "Tint";
  for (const opt of rModeOptions) opt.classList.toggle("selected", opt.dataset.mode === recolorMode);
  if (rModeMenu) rModeMenu.classList.add("hidden");
  if (rModeToggle) rModeToggle.setAttribute("aria-expanded", "false");
  if (rModeChevron) rModeChevron.classList.remove("open");
 }

 function setOverlayMode(mode) {
  overlayMode = mode === "blocks" ? "blocks" : "sky";
  if (oModeLabel) oModeLabel.textContent = overlayMode === "blocks" ? "Blocks" : "Sky";
  for (const opt of oModeOptions) opt.classList.toggle("selected", opt.dataset.overlayMode === overlayMode);
  if (oModeMenu) oModeMenu.classList.add("hidden");
  if (oModeToggle) oModeToggle.setAttribute("aria-expanded", "false");
  if (oModeChevron) oModeChevron.classList.remove("open");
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

 for (const btn of navButtons) {
  btn.addEventListener("click", () => {
   if (btn.disabled || activeJob) return;
   switchPage(btn.dataset.page);
  });
 }

 librarySearch?.addEventListener("input", renderLibrary);

 browse?.addEventListener("click", e => { e.stopPropagation(); input?.click(); });
 zone?.addEventListener("click", () => input?.click());
 zone?.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input?.click(); } });
 input?.addEventListener("change", e => setFileForMode(e.target.files?.[0], "home"));
 remove?.addEventListener("click", () => reset("home"));
 ["dragenter", "dragover"].forEach(t => zone?.addEventListener(t, e => { e.preventDefault(); zone.classList.add("dragover"); }));
 ["dragleave", "drop"].forEach(t => zone?.addEventListener(t, e => { e.preventDefault(); zone.classList.remove("dragover"); }));
 zone?.addEventListener("drop", e => setFileForMode(e.dataTransfer?.files?.[0], "home"));
 port?.addEventListener("click", () => executeJob(selectedFile));

 rBrowse?.addEventListener("click", e => { e.stopPropagation(); rInput?.click(); });
 rZone?.addEventListener("click", () => rInput?.click());
 rZone?.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); rInput?.click(); } });
 rInput?.addEventListener("change", e => setFileForMode(e.target.files?.[0], "recolor"));
 rRemove?.addEventListener("click", () => reset("recolor"));
 ["dragenter", "dragover"].forEach(t => rZone?.addEventListener(t, e => { e.preventDefault(); rZone.classList.add("dragover"); }));
 ["dragleave", "drop"].forEach(t => rZone?.addEventListener(t, e => { e.preventDefault(); rZone.classList.remove("dragover"); }));
 rZone?.addEventListener("drop", e => setFileForMode(e.dataTransfer?.files?.[0], "recolor"));

 oBrowse?.addEventListener("click", e => { e.stopPropagation(); oInput?.click(); });
 oZone?.addEventListener("click", () => oInput?.click());
 oZone?.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); oInput?.click(); } });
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

 for (const opt of rModeOptions) opt.addEventListener("click", () => setRecolorMode(opt.dataset.mode));

 oModeToggle?.addEventListener("click", () => {
  if (!oModeMenu) return;
  const opening = oModeMenu.classList.contains("hidden");
  oModeMenu.classList.toggle("hidden", !opening);
  oModeToggle.setAttribute("aria-expanded", String(opening));
  oModeChevron?.classList.toggle("open", opening);
 });

 for (const opt of oModeOptions) opt.addEventListener("click", () => setOverlayMode(opt.dataset.overlayMode));

 document.addEventListener("click", e => {
  if (rModeMenu && !rModeMenu.classList.contains("hidden") && !rModeMenu.contains(e.target) && !rModeToggle?.contains(e.target)) {
   rModeMenu.classList.add("hidden");
   rModeToggle?.setAttribute("aria-expanded", "false");
   rModeChevron?.classList.remove("open");
  }
  if (oModeMenu && !oModeMenu.classList.contains("hidden") && !oModeMenu.contains(e.target) && !oModeToggle?.contains(e.target)) {
   oModeMenu.classList.add("hidden");
   oModeToggle?.setAttribute("aria-expanded", "false");
   oModeChevron?.classList.remove("open");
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
  executeJob(overlayFile, {
   overlayType: overlayMode
  });
 });

 closeResults?.addEventListener("click", () => reset(currentPage));
 modal?.addEventListener("click", e => { if (e.target === modal) reset(currentPage); });
 document.addEventListener("keydown", e => { if (e.key === "Escape" && modalOpen) reset(currentPage); });

 copyMain?.addEventListener("click", () => {
  if (!mainOutput?.value) return;
  copyText(mainOutput.value, copyMain, "Copy JSON");
 });

 if (copyMain) copyMain.textContent = "Copy JSON";
 renderRecolorItems();
 setRecolorMode("tint");
 setOverlayMode("sky");
 setRecolorColor("#ffffff");

 if (!API_BASE_URL || API_BASE_URL.includes("YOUR-BACKEND")) {
  noticeText("Site setup required: add your backend URL in js/config.js.", true);
 }
 updateButton();
})();
