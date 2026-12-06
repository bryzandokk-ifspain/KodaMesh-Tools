(() => {
 const config = window.KODAMESH_CONFIG || {};
 const API_BASE_URL = String(config.API_BASE_URL || "").replace(/\/$/, "");
 const $ = id => document.getElementById(id);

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
 const modal = $("results-modal");
 const closeResults = $("close-results");
 const mainOutput = $("main-output");
 const skyOutput = $("sky-output");
 const skyState = $("sky-state");
 const copyMain = $("copy-main");
 const copySky = $("copy-sky");
 const skyModal = $("sky-modal");
 const skyOptions = $("sky-options");

 let selectedFile = null;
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
  if (!port) return;
  port.disabled = !selectedFile || activeJob || modalOpen || !API_BASE_URL || API_BASE_URL.includes("YOUR-BACKEND");
 }

 function noticeText(t, error = false) {
  if (!notice) return;
  notice.textContent = t;
  notice.classList.remove("hidden", "error");
  if (error) notice.classList.add("error");
 }

 function clearNotice() {
  if (!notice) return;
  notice.textContent = "";
  notice.classList.add("hidden");
  notice.classList.remove("error");
 }

 function log(t, type = "normal") {
  if (!terminalOutput) return;
  const d = document.createElement("div");
  d.className = "terminal-line " + type;
  d.textContent = t;
  terminalOutput.appendChild(d);
  terminalOutput.scrollTop = terminalOutput.scrollHeight;
 }

 function applyPercentDom(p) {
  const clamped = Math.max(0, Math.min(100, Math.round(Number(p) || 0)));
  shown = clamped;
  if (progressLabel) progressLabel.textContent = clamped + "%";
  if (progressFill) {
   progressFill.style.width = clamped + "%";
   progressFill.style.transition = "width 120ms ease-out";
  }
  if (progressTrack) progressTrack.setAttribute("aria-valuenow", String(clamped));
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
  const next = shown + (gap > 25 ? 5 : gap > 10 ? 2 : 1);
  applyPercentDom(Math.min(target, next));
  if (shown < target) {
   const delay = gap > 25 ? 25 : gap > 10 ? 45 : 70;
   animTimer = setTimeout(stepAnimate, delay);
  }
 }

 function setTarget(p, s) {
  const next = Math.max(target, Math.max(0, Math.min(100, Math.round(Number(p) || 0))));
  target = next;
  if (s && progressStatus) {
   const label = String(s);
   if (!label.includes(" • ")) progressStatus.textContent = label;
  }
  if (!animTimer && shown < target) {
   animTimer = setTimeout(stepAnimate, 20);
  }
 }

 function forceCompleteProgress() {
  stopAnimTimer();
  target = 100;
  applyPercentDom(100);
  if (progressStatus) progressStatus.textContent = "PortPack completed";
  if (terminalState) terminalState.textContent = "COMPLETE";
 }

 async function isZip(file) {
  if (!file || !file.name.toLowerCase().endsWith(".zip")) return false;
  const b = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  return b.length === 4 && b[0] === 80 && b[1] === 75 && ((b[2] === 3 && b[3] === 4) || (b[2] === 5 && b[3] === 6) || (b[2] === 7 && b[3] === 8));
 }

 async function setFile(file) {
  clearNotice();
  if (!file) return;
  if (file.size > 100 * 1048576) return noticeText("This file is larger than the 100 MB limit.", true);
  if (!(await isZip(file))) return noticeText("Please choose a valid .zip archive.", true);
  selectedFile = file;
  if (name) name.textContent = file.name;
  if (meta) meta.textContent = formatSize(file.size) + " · ZIP file selected";
  if (card) card.classList.remove("hidden");
  if (zone) zone.classList.add("hidden");
  updateButton();
 }

 function reset() {
  stopAnimTimer();
  selectedFile = null;
  resultsShown = false;
  if (input) input.value = "";
  if (card) card.classList.add("hidden");
  if (zone) zone.classList.remove("hidden");
  if (terminal) terminal.classList.add("hidden");
  if (terminalOutput) terminalOutput.replaceChildren();
  if (terminalState) terminalState.textContent = "INITIALIZING";
  shown = 0;
  target = 0;
  applyPercentDom(0);
  if (progressLabel) progressLabel.textContent = "1%";
  if (progressStatus) progressStatus.textContent = "Preparing upload";
  seenLogs = 0;
  if (mainOutput) mainOutput.value = "";
  if (skyOutput) skyOutput.value = "";
  if (skyState) skyState.textContent = "READY";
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

 function extractOutputs(payload) {
  const res = payload?.result && typeof payload.result === "object" ? payload.result : (payload || {});
  const rawMain = res.compressedJson ?? res.mainJson ?? res.main ?? res.jsonMain ?? res.json ?? payload?.compressedJson ?? "";
  const rawSky = res.skyJsonString ?? res.skyJson ?? res.sky ?? res.jsonSky ?? payload?.skyJsonString ?? "";
  return {
   mainText: formatJsonValue(rawMain),
   skyText: formatJsonValue(rawSky)
  };
 }

 function openResultsModal(payload) {
  if (resultsShown) return;
  resultsShown = true;
  forceCompleteProgress();

  const { mainText, skyText } = extractOutputs(payload);

  if (mainOutput) {
   mainOutput.value = mainText || "{}";
  }
  if (copyMain) {
   copyMain.disabled = !mainText;
  }

  if (!skyText) {
   if (skyOutput) skyOutput.value = "No compatible six-face sky was found in this pack.";
   if (skyState) skyState.textContent = "NOT FOUND";
   if (copySky) copySky.disabled = true;
  } else {
   if (skyOutput) skyOutput.value = skyText;
   if (skyState) skyState.textContent = "READY";
   if (copySky) copySky.disabled = false;
  }

  if (!mainText) {
   log("! Warning: Main JSON came back empty from server.", "warning");
   noticeText("Completed, but Main JSON was empty. Check Render logs.", true);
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
    preview.src = api("/api/jobs/" + encodeURIComponent(jobId) + "/sky-preview/" + index);
    preview.addEventListener("error", () => {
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
      await read(await fetch(api("/api/jobs/" + encodeURIComponent(jobId) + "/sky-selection"), {
       method: "POST",
       headers: { "Content-Type": "application/json" },
       body: JSON.stringify({ skyName: option.name })
      }));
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
  while (true) {
   const d = await read(await fetch(api("/api/jobs/" + encodeURIComponent(id))));
   const sawFinishLog = renderLogs(d.logs);

   if (d.status === "awaiting_sky_selection") {
    await chooseSky(id, d.skyOptions || []);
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
   await sleep(500);
  }
 }

 async function run() {
  if (!selectedFile || activeJob) return;
  if (!API_BASE_URL || API_BASE_URL.includes("YOUR-BACKEND")) {
   return noticeText("The API address has not been configured in js/config.js.", true);
  }

  activeJob = true;
  resultsShown = false;
  updateButton();
  if (remove) remove.disabled = true;
  if (terminal) terminal.classList.remove("hidden");
  if (terminalOutput) terminalOutput.replaceChildren();
  if (terminalState) terminalState.textContent = "UPLOADING";
  stopAnimTimer();
  shown = 0;
  target = 0;
  applyPercentDom(1);
  setTarget(2, "Uploading resource pack");

  try {
   const form = new FormData();
   form.append("pack", selectedFile, selectedFile.name);
   const startData = await read(await fetch(api("/api/portpack"), { method: "POST", body: form }));
   const completedPayload = await poll(startData.jobId);
   openResultsModal(completedPayload);
  } catch (e) {
   stopAnimTimer();
   if (terminalState) terminalState.textContent = "FAILED";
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
   updateButton();
  }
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

 browse?.addEventListener("click", e => { e.stopPropagation(); input?.click(); });
 zone?.addEventListener("click", () => input?.click());
 zone?.addEventListener("keydown", e => {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input?.click(); }
 });
 input?.addEventListener("change", e => setFile(e.target.files?.[0]));
 remove?.addEventListener("click", reset);
 ["dragenter", "dragover"].forEach(t => zone?.addEventListener(t, e => { e.preventDefault(); zone.classList.add("dragover"); }));
 ["dragleave", "drop"].forEach(t => zone?.addEventListener(t, e => { e.preventDefault(); zone.classList.remove("dragover"); }));
 zone?.addEventListener("drop", e => setFile(e.dataTransfer?.files?.[0]));
 port?.addEventListener("click", run);
 closeResults?.addEventListener("click", reset);
 modal?.addEventListener("click", e => { if (e.target === modal) reset(); });
 document.addEventListener("keydown", e => { if (e.key === "Escape" && modalOpen) reset(); });

 copyMain?.addEventListener("click", () => {
  if (!mainOutput?.value) return;
  copyText(mainOutput.value, copyMain, "Copy Main JSON");
 });

 copySky?.addEventListener("click", () => {
  if (!skyOutput?.value || skyOutput.value.startsWith("No compatible")) return;
  copyText(skyOutput.value, copySky, "Copy Sky JSON");
 });

 if (!API_BASE_URL || API_BASE_URL.includes("YOUR-BACKEND")) {
  noticeText("Site setup required: add your backend URL in js/config.js.", true);
 }
 updateButton();
})();
