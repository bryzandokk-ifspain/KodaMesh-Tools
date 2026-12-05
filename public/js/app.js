(() => {
  const config = window.KODAMESH_CONFIG || {};
  const API_BASE_URL = String(config.API_BASE_URL || "").replace(/\/$/, "");
  const input = document.getElementById("file-input");
  const zone = document.getElementById("dropzone");
  const browse = document.getElementById("browse-button");
  const card = document.getElementById("file-card");
  const name = document.getElementById("file-name");
  const meta = document.getElementById("file-meta");
  const remove = document.getElementById("remove-file");
  const port = document.getElementById("port-button");
  const notice = document.getElementById("notice");
  const mainOutput = document.getElementById("main-output");
  const skyOutput = document.getElementById("sky-output");
  const resultState = document.getElementById("result-state");
  const mainState = document.getElementById("main-state");
  const skyState = document.getElementById("sky-state");
  const copyMain = document.getElementById("copy-main");
  const copySky = document.getElementById("copy-sky");
  let selectedFile = null;
  let activeJob = false;
  let turnstileToken = "";

  window.onTurnstileSuccess = token => { turnstileToken = token || ""; updatePortButton(); };
  window.onTurnstileExpired = () => { turnstileToken = ""; updatePortButton(); };
  window.onTurnstileError = () => { turnstileToken = ""; updatePortButton(); showNotice("Cloudflare verification could not load. Refresh the page and try again.", true); };

  const formatSize = bytes => bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(0)} KB` : `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  const apiUrl = path => `${API_BASE_URL}${path}`;
  function updatePortButton() { port.disabled = !selectedFile || activeJob || !turnstileToken || !API_BASE_URL || API_BASE_URL.includes("YOUR-BACKEND"); }
  function showNotice(message, isError = false) { notice.textContent = message; notice.classList.remove("hidden", "error"); if (isError) notice.classList.add("error"); }
  function clearNotice() { notice.textContent = ""; notice.classList.add("hidden"); notice.classList.remove("error"); }
  function setProgress(percent, status) {
    notice.classList.remove("hidden", "error"); notice.replaceChildren();
    const label = document.createElement("div"); label.textContent = `${Math.round(percent || 0)}% · ${status || "Processing"}`;
    const track = document.createElement("div"); track.className = "progress-track";
    const fill = document.createElement("div"); fill.className = "progress-fill"; fill.style.width = `${Math.max(0, Math.min(100, percent || 0))}%`;
    track.appendChild(fill); notice.append(label, track);
  }
  async function isZip(file) {
    if (!file || !file.name.toLowerCase().endsWith(".zip")) return false;
    const bytes = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    return bytes.length === 4 && bytes[0] === 0x50 && bytes[1] === 0x4b &&
      ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06) || (bytes[2] === 0x07 && bytes[3] === 0x08));
  }
  async function setFile(file) {
    clearNotice(); if (!file) return;
    if (file.size > 100 * 1024 * 1024) return showNotice("This file is larger than the 100 MB limit.", true);
    if (!(await isZip(file))) return showNotice("Please choose a valid .zip archive.", true);
    selectedFile = file; name.textContent = file.name; meta.textContent = `${formatSize(file.size)} · ZIP file selected`;
    card.classList.remove("hidden"); zone.classList.add("hidden"); updatePortButton();
  }
  function reset() {
    if (activeJob) return;
    selectedFile = null; input.value = ""; card.classList.add("hidden"); zone.classList.remove("hidden"); updatePortButton(); clearNotice();
  }
  async function readJson(response) {
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
    return data;
  }
  async function pollJob(jobId) {
    while (true) {
      const data = await readJson(await fetch(apiUrl(`/api/jobs/${encodeURIComponent(jobId)}`)));
      setProgress(data.progress?.percent || 0, data.progress?.status || data.status || "Processing");
      if (data.status === "completed") return data.result;
      if (data.status === "failed") throw new Error(data.error || "PortPack failed.");
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
  }
  async function runPortPack() {
    if (!selectedFile || activeJob) return;
    if (!turnstileToken) return showNotice("Complete the Cloudflare verification first.", true);
    if (!API_BASE_URL || API_BASE_URL.includes("YOUR-BACKEND")) return showNotice("The API address has not been configured in js/config.js.", true);
    activeJob = true; updatePortButton(); remove.disabled = true;
    resultState.textContent = "PROCESSING"; mainState.textContent = "RUNNING"; skyState.textContent = "RUNNING";
    mainOutput.value = ""; skyOutput.value = ""; copyMain.disabled = true; copySky.disabled = true;
    try {
      setProgress(1, "Uploading resource pack");
      const form = new FormData(); form.append("pack", selectedFile, selectedFile.name);
      const response = await fetch(apiUrl("/api/portpack"), { method: "POST", headers: { "x-turnstile-token": turnstileToken }, body: form });
      const data = await readJson(response);
      const result = await pollJob(data.jobId);
      mainOutput.value = result.compressedJson || ""; skyOutput.value = result.skyJsonString || "";
      mainState.textContent = "READY"; copyMain.disabled = !mainOutput.value;
      if (skyOutput.value) { skyState.textContent = "READY"; copySky.disabled = false; }
      else { skyState.textContent = "NOT FOUND"; skyOutput.value = "No compatible six-face sky was found in this pack."; }
      resultState.textContent = "COMPLETE";
      showNotice(`PortPack completed. ${result.itemCount || 0} item textures, ${result.woolCount || 0} wool textures and ${result.meshCount || 0} mesh models processed.`);
    } catch (error) {
      resultState.textContent = "FAILED"; mainState.textContent = "ERROR"; skyState.textContent = "—";
      const message = error instanceof TypeError ? "Could not reach the PortPack server. Check API_BASE_URL, server status and CORS settings." : (error.message || "An unexpected error occurred.");
      showNotice(message, true);
    } finally {
      activeJob = false; remove.disabled = false;
      if (window.turnstile) { turnstileToken = ""; try { window.turnstile.reset(); } catch {} }
      updatePortButton();
    }
  }
  browse.addEventListener("click", event => { event.stopPropagation(); input.click(); });
  zone.addEventListener("click", () => input.click());
  zone.addEventListener("keydown", event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); input.click(); } });
  input.addEventListener("change", event => setFile(event.target.files?.[0]));
  remove.addEventListener("click", reset);
  ["dragenter", "dragover"].forEach(type => zone.addEventListener(type, event => { event.preventDefault(); zone.classList.add("dragover"); }));
  ["dragleave", "drop"].forEach(type => zone.addEventListener(type, event => { event.preventDefault(); zone.classList.remove("dragover"); }));
  zone.addEventListener("drop", event => setFile(event.dataTransfer?.files?.[0]));
  port.addEventListener("click", runPortPack);
  copyMain.addEventListener("click", async () => { if (mainOutput.value) { await navigator.clipboard.writeText(mainOutput.value); showNotice("Compressed JSON copied."); } });
  copySky.addEventListener("click", async () => { if (skyOutput.value && !skyOutput.value.startsWith("No compatible")) { await navigator.clipboard.writeText(skyOutput.value); showNotice("Sky JSON copied."); } });
  if (!API_BASE_URL || API_BASE_URL.includes("YOUR-BACKEND")) showNotice("Site setup required: add your backend URL in js/config.js.", true);
  updatePortButton();
})();
