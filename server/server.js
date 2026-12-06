require('dotenv').config();
const express = require('express');
const multer = require('multer');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const crypto = require('node:crypto');
const { portPack } = require('./portpack-engine');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const MAX_UPLOAD = 100 * 1024 * 1024;
const JOB_TTL = 60 * 60 * 1000;
const SKY_SELECTION_TTL = 15 * 60 * 1000;
const jobs = new Map();
let runningJobs = 0;
const MAX_CONCURRENT_JOBS = Math.max(1, Math.min(3, Number(process.env.MAX_CONCURRENT_JOBS || 1)));
const allowedOrigins = String(process.env.CORS_ORIGIN || 'https://kodamesh.qd.je').split(',').map(v => v.trim()).filter(Boolean);

if (!process.env.ROBLOX_API_KEY || !process.env.ROBLOX_CREATOR_ID) {
  throw new Error('Missing ROBLOX_API_KEY or ROBLOX_CREATOR_ID in server environment.');
}

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error('Origin not allowed by CORS.'));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type'],
  maxAge: 86400
}));
app.use(helmet({
  contentSecurityPolicy: { directives: {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'"],
    styleSrc: ["'self'", "'unsafe-inline'"],
    imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
    fontSrc: ["'self'", 'data:'],
    connectSrc: ["'self'", 'https:'],
    objectSrc: ["'none'"], baseUri: ["'self'"], frameAncestors: ["'none'"]
  } }
}));

const createLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Conversion limit reached. Please try again later.' }
});
const jobPollLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 180,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many status checks. Please slow down and retry.' }
});
app.use(express.json({ limit: '8kb' }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD, files: 1, fields: 0 },
  fileFilter: (_req, file, cb) => {
    if (!String(file.originalname || '').toLowerCase().endsWith('.zip')) {
      return cb(new Error('Only .zip resource packs are accepted.'));
    }
    cb(null, true);
  }
});

function safeError(error) {
  const raw = String(error?.message || 'Unknown conversion error');
  if (/roblox|api.?key|authorization|token|secret|https?:\/\//i.test(raw)) {
    return 'PortPack could not complete this conversion. Please try again later.';
  }
  return raw.slice(0, 500);
}

app.get('/api/health', (_req, res) => res.json({ success: true, service: 'KodaMesh PortPack API' }));

app.post('/api/portpack', createLimiter, (req, res) => {
  upload.single('pack')(req, res, error => {
    if (error) {
      return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: error.message });
    }

    try {
      if (!req.file) return res.status(400).json({ error: 'Choose a ZIP resource pack first.' });
      if (runningJobs >= MAX_CONCURRENT_JOBS) {
        return res.status(429).json({ error: 'The conversion queue is busy. Try again later.' });
      }

      const signature = req.file.buffer.subarray(0, 4);
      if (signature.length < 4 || signature[0] !== 0x50 || signature[1] !== 0x4b) {
        return res.status(400).json({ error: 'The uploaded file is not a valid ZIP archive.' });
      }

      const jobId = crypto.randomUUID();
      const job = {
        id: jobId,
        status: 'queued',
        progress: { percent: 0, status: 'Waiting to start' },
        logs: ['> KodaMesh downloaded the file'],
        skyOptions: [],
        skyPreviews: new Map(),
        resolveSkySelection: null,
        rejectSkySelection: null,
        skySelectionTimer: null,
        result: null,
        error: null,
        createdAt: Date.now()
      };

      jobs.set(jobId, job);
      runningJobs++;
      res.status(202).json({ jobId, status: job.status });

      setImmediate(async () => {
        job.status = 'processing';
        try {
          const result = await portPack(
            req.file.buffer,
            req.file.originalname,
            progress => {
              job.progress = {
                percent: Math.max(0, Math.min(100, Number(progress?.percent) || 0)),
                status: String(progress?.status || 'Processing')
              };
              if (progress?.status) {
                const line = `> ${String(progress.status)}`;
                if (job.logs[job.logs.length - 1] !== line) job.logs.push(line);
              }
            },
            null,
            line => {
              if (typeof line === 'string' && job.logs[job.logs.length - 1] !== line) job.logs.push(line);
            },
            async (skyNames, skyFiles) => {
              const previewEntries = await Promise.all(skyNames.map(async skyName => [
                skyName,
                await skyFiles[skyName].buffer()
              ]));
              job.skyPreviews = new Map(previewEntries);
              job.skyOptions = skyNames.map(skyName => ({ name: skyName }));
              job.status = 'awaiting_sky_selection';
              job.progress = { percent: 88, status: 'Waiting for sky selection' };
              job.logs.push('> Select the sky you want to use');

              return new Promise((resolve, reject) => {
                job.resolveSkySelection = resolve;
                job.rejectSkySelection = reject;
                job.skySelectionTimer = setTimeout(() => {
                  job.rejectSkySelection?.(new Error('Sky selection timed out. Start a new conversion.'));
                  job.resolveSkySelection = null;
                  job.rejectSkySelection = null;
                }, SKY_SELECTION_TTL);
              });
            }
          );
          job.result = result;
          job.status = 'completed';
          job.progress = { percent: 100, status: 'PortPack completed' };
          if (job.logs[job.logs.length - 1] !== '> KodaMesh finished successfully!') {
            job.logs.push('> KodaMesh finished successfully!');
          }
        } catch (conversionError) {
          console.error(`[PORTPACK ${jobId}]`, conversionError);
          job.error = safeError(conversionError);
          job.status = 'failed';
        } finally {
          runningJobs = Math.max(0, runningJobs - 1);
          job.finishedAt = Date.now();
        }
      });
    } catch (requestError) {
      console.error('[PORTPACK REQUEST]', requestError);
      if (!res.headersSent) res.status(500).json({ error: 'Could not start the conversion.' });
    }
  });
});

app.get('/api/jobs/:jobId', jobPollLimiter, (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found or expired.' });
  const payload = { status: job.status, progress: job.progress, logs: job.logs };
  if (job.status === 'awaiting_sky_selection') payload.skyOptions = job.skyOptions;
  if (job.status === 'completed') payload.result = job.result;
  if (job.status === 'failed') payload.error = job.error;
  res.json(payload);
});

app.get('/api/jobs/:jobId/sky-preview/:skyIndex', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || job.status !== 'awaiting_sky_selection') {
    return res.status(404).json({ error: 'Sky preview not found.' });
  }

  const index = Number(req.params.skyIndex);
  if (!Number.isInteger(index) || index < 0 || index >= job.skyOptions.length) {
    return res.status(404).json({ error: 'Sky preview not found.' });
  }

  const skyName = job.skyOptions[index]?.name;
  const preview = job.skyPreviews.get(skyName);
  if (!preview || !Buffer.isBuffer(preview)) {
    return res.status(404).json({ error: 'Sky preview not found.' });
  }

  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Content-Length', String(preview.length));
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.send(preview);
});

app.post('/api/jobs/:jobId/sky-selection', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || job.status !== 'awaiting_sky_selection' || typeof job.resolveSkySelection !== 'function') {
    return res.status(409).json({ error: 'This job is not waiting for a sky selection.' });
  }

  if (req.body?.cancel === true) {
    clearTimeout(job.skySelectionTimer);
    job.rejectSkySelection?.(new Error('Sky selection was cancelled.'));
    job.resolveSkySelection = null;
    job.rejectSkySelection = null;
    return res.json({ success: true, cancelled: true });
  }

  const skyName = String(req.body?.skyName || '');
  if (!job.skyOptions.some(option => option.name === skyName)) {
    return res.status(400).json({ error: 'Choose one of the available skies.' });
  }

  clearTimeout(job.skySelectionTimer);
  const resolve = job.resolveSkySelection;
  job.resolveSkySelection = null;
  job.rejectSkySelection = null;
  job.status = 'processing';
  job.progress = { percent: 88, status: 'Processing selected sky' };
  job.logs.push(`> Selected sky: ${skyName}`);
  resolve(skyName);
  res.json({ success: true, selected: skyName });
});

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - (job.finishedAt || job.createdAt) > JOB_TTL) jobs.delete(id);
  }
}, 5 * 60 * 1000).unref();

app.use((error, _req, res, _next) => {
  console.error('[HTTP]', error.message);
  if (res.headersSent) return;
  res.status(500).json({ error: 'Internal server error.' });
});

app.listen(PORT, () => console.log(`[KodaMesh] PortPack API listening on port ${PORT}`));
```[cite: 4]

---

### 2. `app.js` corregido

```javascript
(() => {
 const config=window.KODAMESH_CONFIG||{},API_BASE_URL=String(config.API_BASE_URL||"").replace(/\/$/,""),$=id=>document.getElementById(id);
 const input=$("file-input"),zone=$("dropzone"),browse=$("browse-button"),card=$("file-card"),name=$("file-name"),meta=$("file-meta"),remove=$("remove-file"),port=$("port-button"),notice=$("notice"),terminal=$("terminal-panel"),terminalOutput=$("terminal-output"),terminalState=$("terminal-state"),progressLabel=$("progress-label"),progressStatus=$("progress-status"),progressTrack=$("progress-track"),progressFill=$("progress-fill"),modal=$("results-modal"),closeResults=$("close-results"),mainOutput=$("main-output"),skyOutput=$("sky-output"),skyState=$("sky-state"),copyMain=$("copy-main"),copySky=$("copy-sky"),skyModal=$("sky-modal"),skyOptions=$("sky-options");
 let selectedFile=null,activeJob=false,modalOpen=false,shown=0,target=0,runner=null,seenLogs=0;
 const sleep=ms=>new Promise(r=>setTimeout(r,ms)),api=p=>API_BASE_URL+p,formatSize=n=>n<1048576?`${(n/1024).toFixed(0)} KB`:`${(n/1048576).toFixed(2)} MB`;
 function updateButton(){port.disabled=!selectedFile||activeJob||modalOpen||!API_BASE_URL||API_BASE_URL.includes("YOUR-BACKEND")}
 function noticeText(t,error=false){notice.textContent=t;notice.classList.remove("hidden","error");if(error)notice.classList.add("error")}
 function clearNotice(){notice.textContent="";notice.classList.add("hidden");notice.classList.remove("error")}
 function log(t,type="normal"){const d=document.createElement("div");d.className="terminal-line "+type;d.textContent=t;terminalOutput.appendChild(d);terminalOutput.scrollTop=terminalOutput.scrollHeight}
 function renderPercent(v){const p=Math.max(0,Math.min(100,Math.round(Number(v)||0)));shown=p;progressLabel.textContent=p+"%";progressFill.style.width=p+"%";progressTrack.setAttribute("aria-valuenow",String(p))}
 function setTarget(p,s){target=Math.max(target,Math.min(100,Math.round(Number(p)||0)));const label=String(s||"Processing");if(!label.includes(" • "))progressStatus.textContent=label;if(!runner)runner=animate()}
 async function finishProgress(){target=100;progressStatus.textContent="PortPack completed";while(shown<100){if(!runner)runner=animate();await sleep(15)}if(runner)await runner;renderPercent(100)}
 async function animate(){while(shown<target){const gap=target-shown;shown++;progressLabel.textContent=shown+"%";progressFill.style.width=shown+"%";progressTrack.setAttribute("aria-valuenow",String(shown));await sleep(gap>35?12:gap>12?20:35)}runner=null;if(shown<target)runner=animate()}
 async function isZip(file){if(!file||!file.name.toLowerCase().endsWith(".zip"))return false;const b=new Uint8Array(await file.slice(0,4).arrayBuffer());return b.length===4&&b[0]===80&&b[1]===75&&((b[2]===3&&b[3]===4)||(b[2]===5&&b[3]===6)||(b[2]===7&&b[3]===8))}
 async function setFile(file){clearNotice();if(!file)return;if(file.size>100*1048576)return noticeText("This file is larger than the 100 MB limit.",true);if(!(await isZip(file)))return noticeText("Please choose a valid .zip archive.",true);selectedFile=file;name.textContent=file.name;meta.textContent=formatSize(file.size)+" · ZIP file selected";card.classList.remove("hidden");zone.classList.add("hidden");updateButton()}
 function reset(){selectedFile=null;input.value="";card.classList.add("hidden");zone.classList.remove("hidden");terminal.classList.add("hidden");terminalOutput.replaceChildren();terminalState.textContent="INITIALIZING";shown=0;target=0;runner=null;progressLabel.textContent="1%";progressStatus.textContent="Preparing upload";progressFill.style.width="0%";progressTrack.setAttribute("aria-valuenow","0");seenLogs=0;mainOutput.value="";skyOutput.value="";skyState.textContent="READY";modal.classList.add("hidden");modal.style.display="";modalOpen=false;clearNotice();updateButton()}
 async function read(response){const d=await response.json().catch(()=>({}));if(!response.ok){const e=new Error(d.error||"HTTP "+response.status);e.status=response.status;throw e}return d}
 function renderLogs(logs){if(!Array.isArray(logs))return;for(const t of logs.slice(seenLogs))if(typeof t==="string")log(t,t.startsWith("! ")?"warning":"normal");seenLogs=logs.length}
 function formatJsonValue(v){if(typeof v==="string")return v;if(v&&typeof v==="object")return JSON.stringify(v,null,2);return ""}
 function openResultsModal(result){const rawMain=result?.compressedJson??result?.mainJson??result?.main??"";const rawSky=result?.skyJsonString??result?.skyJson??result?.sky??"";mainOutput.value=formatJsonValue(rawMain);skyOutput.value=formatJsonValue(rawSky);if(!mainOutput.value)throw new Error("The server returned an empty Main JSON.");if(!skyOutput.value){skyOutput.value="No compatible six-face sky was found in this pack.";skyState.textContent="NOT FOUND";copySky.disabled=true}else{skyState.textContent="READY";copySky.disabled=false}copyMain.disabled=false;terminalState.textContent="COMPLETE";log("> KodaMesh finished successfully!");modal.hidden=false;modal.classList.remove("hidden");modal.style.display="grid";modalOpen=true;updateButton()}
 async function chooseSky(jobId,options){if(!Array.isArray(options)||!options.length)throw new Error("No sky options were returned by the server.");skyOptions.replaceChildren();skyModal.classList.remove("hidden");return new Promise((resolve,reject)=>{let choosing=false;for(const [index,option] of options.entries()){const button=document.createElement("button");button.type="button";button.className="sky-option";const preview=document.createElement("img");preview.alt=option.name+" preview";preview.loading="eager";preview.src=api("/api/jobs/"+encodeURIComponent(jobId)+"/sky-preview/"+index);preview.addEventListener("error",()=>{preview.classList.add("preview-error");preview.alt="Preview unavailable: "+option.name;});const title=document.createElement("span");title.className="sky-option-name";title.textContent=option.name;const action=document.createElement("span");action.className="sky-option-action";action.textContent="SELECT THIS SKY";button.append(preview,title,action);button.addEventListener("click",async()=>{if(choosing)return;choosing=true;button.disabled=true;try{await read(await fetch(api("/api/jobs/"+encodeURIComponent(jobId)+"/sky-selection"),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({skyName:option.name})}));skyModal.classList.add("hidden");resolve(option.name)}catch(error){choosing=false;button.disabled=false;reject(error)}});skyOptions.appendChild(button)}})}
 async function poll(id){while(true){const d=await read(await fetch(api("/api/jobs/"+encodeURIComponent(id))));renderLogs(d.logs);if(d.status==="awaiting_sky_selection"){await chooseSky(id,d.skyOptions||[]);continue}if(d.status==="completed"){renderLogs(d.logs);await finishProgress();return d.result||{}}setTarget(d.progress?.percent||0,d.progress?.status||d.status);if(d.status==="failed")throw new Error(d.error||"PortPack failed.");await sleep(650)}}
 async function run(){if(!selectedFile||activeJob)return;if(!API_BASE_URL||API_BASE_URL.includes("YOUR-BACKEND"))return noticeText("The API address has not been configured in js/config.js.",true);activeJob=true;updateButton();remove.disabled=true;terminal.classList.remove("hidden");terminalOutput.replaceChildren();terminalState.textContent="UPLOADING";shown=0;target=0;setTarget(1,"Uploading resource pack");try{const form=new FormData();form.append("pack",selectedFile,selectedFile.name);const d=await read(await fetch(api("/api/portpack"),{method:"POST",body:form}));const result=await poll(d.jobId);await finishProgress();openResultsModal(result)}catch(e){terminalState.textContent="FAILED";const msg=e.status?"HTTP "+e.status+": "+e.message:e instanceof TypeError?"Could not reach the PortPack server. Check API_BASE_URL, server status and CORS settings.":e.message||"An unexpected error occurred.";log("! "+msg,"warning");noticeText(msg,true)}finally{activeJob=false;remove.disabled=false;updateButton()}}
 browse.addEventListener("click",e=>{e.stopPropagation();input.click()});zone.addEventListener("click",()=>input.click());zone.addEventListener("keydown",e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();input.click()}});input.addEventListener("change",e=>setFile(e.target.files?.[0]));remove.addEventListener("click",reset);["dragenter","dragover"].forEach(t=>zone.addEventListener(t,e=>{e.preventDefault();zone.classList.add("dragover")}));["dragleave","drop"].forEach(t=>zone.addEventListener(t,e=>{e.preventDefault();zone.classList.remove("dragover")}));zone.addEventListener("drop",e=>setFile(e.dataTransfer?.files?.[0]));port.addEventListener("click",run);closeResults.addEventListener("click",reset);modal.addEventListener("click",e=>{if(e.target===modal)reset()});document.addEventListener("keydown",e=>{if(e.key==="Escape"&&modalOpen)reset()});
 copyMain.addEventListener("click",async()=>{if(!mainOutput.value)return;await navigator.clipboard.writeText(mainOutput.value);copyMain.textContent="Copied";setTimeout(()=>copyMain.textContent="Copy Main JSON",1400)});copySky.addEventListener("click",async()=>{if(!skyOutput.value||skyOutput.value.startsWith("No compatible"))return;await navigator.clipboard.writeText(skyOutput.value);copySky.textContent="Copied";setTimeout(()=>copySky.textContent="Copy Sky JSON",1400)});
 if(!API_BASE_URL||API_BASE_URL.includes("YOUR-BACKEND"))noticeText("Site setup required: add your backend URL in js/config.js.",true);updateButton();
})();
```[cite: 5]

---

### Cómo aplicarlo y verificar que ya funciona

<Steps>
  <Step subtitle="En tu repositorio y Render" title="Sube el server.js actualizado">
    Reemplaza `server/server.js` con el código de arriba y haz *deploy* en Render[cite: 2, 4].
    *Verification:* En la pestaña **Network** de las herramientas del desarrollador, al cargar una preview de cielo, la respuesta incluye `Cross-Origin-Resource-Policy: cross-origin` sin errores de `NotSameOrigin`[cite: 1].
  </Step>
  <Step subtitle="En vPanel de DigitalPlate" title="Sube el app.js actualizado">
    Reemplaza `js/app.js` (o `public/js/app.js` según cómo subas los archivos a tu hosting) con el código de arriba y recarga la página con **Ctrl + F5**.
    *Verification:* Al terminar una conversión, el contador marca `100%`, la barra llena al `100%` y se abre la ventana `#results-modal` con el JSON `main` y el JSON `sky` listos para copiar[cite: 5].
  </Step>
</Steps>

<ElicitationsGroup message="Si al probarlo notas algún detalle extra:">
  <Elicitation label="La barra sigue en 16%" query="Subí los cambios y la barra sigue parándose en 16%. ¿Qué revisamos de portpack-engine.js?"/>
  <Elicitation label="El modal no abre" query="El proceso llega a 100% pero la ventana results-modal no aparece. ¿Revisamos index.html y style.css?"/>
</ElicitationsGroup>
