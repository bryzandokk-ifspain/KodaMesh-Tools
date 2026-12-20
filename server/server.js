require('dotenv').config();
const express = require('express');
const multer = require('multer');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const crypto = require('node:crypto');
const sharp = require('sharp');

process.on('unhandledRejection', reason => console.error('[UNHANDLED REJECTION]', reason));
process.on('uncaughtException', error => console.error('[UNCAUGHT EXCEPTION]', error));

const { portPack, uploadStudioAssetBuffer } = require('./portpack-engine');
const libraryStore = require('./library-store');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const MAX_UPLOAD = 100 * 1024 * 1024;
const MAX_STUDIO_PNG = 15 * 1024 * 1024;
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
const studioLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Studio upload limit reached. Please try again later.' }
});
const jobPollLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 600,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many status checks. Please slow down and retry.' }
});
// ---------- Shared library (every ported pack from every visitor) ----------
const libraryReadLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many library requests. Please slow down.' }
});
const libraryWriteLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Library save limit reached. Please try again later.' }
});

function formatJsonValue(v) {
  if (typeof v === 'string') return v.trim();
  if (v && typeof v === 'object') return JSON.stringify(v, null, 2);
  return '';
}

function extractMainOutput(result) {
  const res = result && typeof result === 'object' ? result : {};
  const raw = res.overlayJson ?? res.compressedJson ?? res.mainJson ?? res.main ?? res.jsonMain ?? res.json ?? '';
  return formatJsonValue(raw);
}

function cleanText(value, max) {
  return String(value || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max);
}

async function buildLibraryIcon(dataUrl) {
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!match) return null;
  try {
    const small = await sharp(Buffer.from(match[1], 'base64'), { failOn: 'none' })
      .resize(136, 136, { fit: 'cover', kernel: 'nearest' })
      .png({ compressionLevel: 9 })
      .toBuffer();
    return `data:image/png;base64,${small.toString('base64')}`;
  } catch (_) {
    return null;
  }
}

app.get('/api/library', libraryReadLimiter, async (req, res) => {
  try {
    const data = await libraryStore.listItems({
      query: cleanText(req.query?.q, 100),
      limit: req.query?.limit,
      offset: req.query?.offset
    });
    res.json({ success: true, total: data.total, items: data.items });
  } catch (error) {
    console.error('[LIBRARY LIST]', error);
    res.status(500).json({ error: 'Could not load the library.' });
  }
});

app.get('/api/library/:id/json', libraryReadLimiter, async (req, res) => {
  try {
    const jsonText = await libraryStore.getJson(req.params.id);
    if (!jsonText) return res.status(404).json({ error: 'Library entry not found.' });
    res.json({ success: true, jsonText });
  } catch (error) {
    console.error('[LIBRARY JSON]', error);
    res.status(500).json({ error: 'Could not load this pack.' });
  }
});

// Own JSON parser: the icon data URL is larger than the global 8kb limit.
app.post('/api/library', libraryWriteLimiter, express.json({ limit: '2mb' }), async (req, res) => {
  const job = jobs.get(String(req.body?.jobId || ''));
  if (!job || job.status !== 'completed' || !job.result) {
    return res.status(404).json({ error: 'Completed job not found or expired.' });
  }
  if (job.libraryId) {
    return res.json({ success: true, id: job.libraryId === 'pending' ? null : job.libraryId, alreadySaved: true });
  }
  const jsonText = extractMainOutput(job.result);
  if (!jsonText) return res.status(400).json({ error: 'This job has no output to save.' });

  job.libraryId = 'pending';
  try {
    const iconDataUrl = await buildLibraryIcon(req.body?.iconDataUrl);
    const entry = await libraryStore.addItem({
      fileName: cleanText(job.fileName, 200) || 'pack.zip',
      sizeText: cleanText(req.body?.sizeText, 24) || '0 KB',
      iconDataUrl,
      jsonText
    });
    job.libraryId = entry.id;
    res.json({ success: true, id: entry.id });
  } catch (error) {
    job.libraryId = null;
    console.error('[LIBRARY SAVE]', error);
    res.status(500).json({ error: 'Could not save this pack to the library.' });
  }
});
// ---------------------------------------------------------------------------

app.use(express.json({ limit: '8kb' }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD, files: 1, fields: 12 },
  fileFilter: (_req, file, cb) => {
    if (!String(file.originalname || '').toLowerCase().endsWith('.zip')) {
      return cb(new Error('Only .zip resource packs are accepted.'));
    }
    cb(null, true);
  }
});

const studioUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_STUDIO_PNG, files: 1, fields: 8 },
  fileFilter: (_req, file, cb) => {
    const isPng = file.mimetype === 'image/png' || String(file.originalname || '').toLowerCase().endsWith('.png');
    if (!isPng) {
      return cb(new Error('Only .png files are accepted for Studio upload.'));
    }
    cb(null, true);
  }
});

function parseOverlayType(body) {
  const raw = String(body?.overlayType || '').trim().toLowerCase();
  if (raw === 'sky' || raw === 'blocks') return raw;
  return null;
}

function parseOverlayWoolToClay(body) {
  const raw = body?.overlayWoolToClay;
  return raw === true || String(raw || '').trim().toLowerCase() === 'true';
}

function parseRecolorOptions(body) {
  const rawInput = String(body?.recolorHex || '').trim();
  if (!rawInput) return null;
  const cleaned = rawInput.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  const hex6 = cleaned.length === 3
    ? cleaned.split('').map(c => c + c).join('')
    : cleaned.slice(0, 6);
  if (!/^[0-9A-F]{6}$/.test(hex6)) {
    throw new Error('Invalid HEX color. Use a 6-digit hex code like FF0000.');
  }
  const mode = String(body?.recolorMode || 'tint').toLowerCase() === 'accent_shift'
    ? 'accent_shift'
    : 'tint';

  let items = null;
  if (body?.recolorItems !== undefined) {
    const parsed = typeof body.recolorItems === 'string'
      ? JSON.parse(body.recolorItems)
      : body.recolorItems;
    if (Array.isArray(parsed)) {
      items = parsed.map(x => String(x));
    }
  }

  return {
    hex: hex6,
    mode,
    items
  };
}

let previewQueue = Promise.resolve();

function buildSkyPreview(buffer) {
  const run = previewQueue.then(async () => {
    try {
      return await sharp(buffer, { sequentialRead: true, failOn: 'none' })
        .resize({ width: 640, withoutEnlargement: true })
        .png({ compressionLevel: 6 })
        .toBuffer();
    } catch (_) {
      return buffer;
    }
  });
  previewQueue = run.catch(() => {});
  return run;
}

async function getSkyPreview(job, skyName) {
  const cached = job.skyPreviews.get(skyName);
  if (Buffer.isBuffer(cached)) return cached;

  const entry = job.skyEntries.get(skyName);
  if (!entry) return null;

  if (!job.skyPreviewJobs.has(skyName)) {
    job.skyPreviewJobs.set(skyName, entry.buffer().then(buildSkyPreview).then(preview => {
      job.skyPreviews.set(skyName, preview);
      return preview;
    }));
  }
  return job.skyPreviewJobs.get(skyName);
}

function safeError(error) {
  const raw = String(error?.message || 'Unknown conversion error');
  if (/roblox|api.?key|authorization|token|secret|https?:\/\//i.test(raw)) {
    return 'PortPack could not complete this conversion. Please try again later.';
  }
  return raw.slice(0, 500);
}


// ---------- Roblox Avatar Loader (no API key required) ----------
const ROBLOX_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept': 'application/json, text/plain, */*'
};

async function fetchRobloxJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { ...ROBLOX_HEADERS, ...(options.headers || {}) }
  });
  let data = null;
  try {
    data = await res.json();
  } catch (_) {
    data = null;
  }
  return { ok: res.ok, status: res.status, data };
}

app.get('/api/roblox-avatar', async (req, res) => {
  try {
    const raw = String(req.query.q || '').trim();
    if (!raw) return res.status(400).json({ error: 'Falta usuario o ID de Roblox.' });

    let userId = /^\d+$/.test(raw) ? raw : null;
    let displayName = raw;

    if (!userId) {
      const uRes = await fetchRobloxJson('https://users.roblox.com/v1/usernames/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ usernames: [raw], excludeBannedUsers: false })
      });
      if (!uRes.ok) {
        return res.status(502).json({
          error: `Roblox users API no respondió (HTTP ${uRes.status}).`
        });
      }
      const found = uRes.data?.data?.[0];
      if (!found?.id) {
        return res.status(404).json({ error: `Usuario "${raw}" no encontrado.` });
      }
      userId = String(found.id);
      displayName = found.displayName || found.name || raw;
    }

    // 2D avatar fallback URL (in case datacenter IP blocks avatar-3d)
    const headRes = await fetchRobloxJson(
      `https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${encodeURIComponent(userId)}&size=420x420&format=Png&isCircular=false`
    );
    const headshotUrl = headRes.data?.data?.[0]?.imageUrl || null;

        const relayUrl = String(process.env.ROBLOX_AVATAR_RELAY_URL || '').trim().replace(/\/$/, '');
    const relayToken = String(process.env.ROBLOX_AVATAR_RELAY_TOKEN || '').trim();

    if (relayUrl) {
      const relayHeaders = { Accept: 'application/json' };
      if (relayToken) relayHeaders['X-Relay-Token'] = relayToken;

      const relayRes = await fetch(
        `${relayUrl}?userId=${encodeURIComponent(userId)}`,
        { headers: relayHeaders }
      );
      const relayData = await relayRes.json().catch(() => null);
      if (!relayRes.ok || !relayData?.success) {
        return res.status(200).json({
          success: true,
          userId,
          displayName,
          state: 'Blocked3D',
          model: null,
          headshotUrl,
          fallback2d: true,
          notice: 'Roblox bloqueó el 3D (HTTP 403). Mostrando retrato 2D.'
        });
      }

      return res.json({
        success: true,
        userId,
        displayName,
        state: relayData.state || 'Completed',
        model: relayData.model || null,
        headshotUrl
      });
    }

    // Poll avatar-3d briefly if Roblox returns Pending / 202
    let tData = null;
    let lastStatus = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      const url = `https://thumbnails.roblox.com/v1/users/avatar-3d?userId=${encodeURIComponent(userId)}`;
      const tRes = await fetchRobloxJson(url);
      lastStatus = tRes.status;
      if (!tRes.ok) {
        break;
      }
      tData = tRes.data;
      if (tData?.state === 'Completed' && tData?.imageUrl) break;
      if (tData?.state === 'Error' || tData?.state === 'Blocked') break;
      await new Promise(r => setTimeout(r, 900));
    }

    if (!tData) {
      return res.status(502).json({
        error: `Roblox thumbnails API bloqueó o no respondió (HTTP ${lastStatus || 'ERR'}). Configura ROBLOX_AVATAR_RELAY_URL para usar el Worker.`,
        userId,
        displayName,
        headshotUrl
      });
    }

    const imageUrl = tData?.imageUrl;
    if (!imageUrl) {
      return res.json({
        success: true,
        userId,
        displayName,
        state: tData?.state || 'Pending',
        model: null,
        headshotUrl
      });
    }

    const metaRes = await fetchRobloxJson(imageUrl);
    const meta = metaRes.ok ? metaRes.data : null;

    res.json({
      success: true,
      userId,
      displayName,
      state: tData?.state || 'Completed',
      model: meta,
      headshotUrl
    });
  } catch (err) {
    console.error('[ROBLOX AVATAR]', err.message);
    res.status(500).json({ error: 'Error consultando el avatar de Roblox.' });
  }
});

// Simple proxy for Roblox 3D CDN hashes (rbxcdn.com) to bypass browser CORS
app.get('/api/roblox-cdn/:hash', async (req, res) => {
  try {
    const hash = String(req.params.hash || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!hash) return res.status(400).send('Invalid hash');
    let i = 31;
    for (let k = 0; k < hash.length; k++) i ^= hash.charCodeAt(k);
    const serverIdx = i % 8;
    const url = `https://t${serverIdx}.rbxcdn.com/${hash}`;
    const cdnRes = await fetch(url, { headers: ROBLOX_HEADERS });
    if (!cdnRes.ok) return res.status(cdnRes.status).send('CDN fetch failed');
    const contentType = cdnRes.headers.get('content-type') || 'application/octet-stream';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    const buf = Buffer.from(await cdnRes.arrayBuffer());
    res.send(buf);
  } catch (err) {
    res.status(500).send('Proxy error');
  }
});
// ----------------------------------------------------------------

app.get('/api/health', (_req, res) => res.json({ success: true, service: 'KodaMesh PortPack API' }));

app.post('/api/studio/upload', studioLimiter, (req, res) => {
  studioUpload.single('texture')(req, res, async error => {
    if (error) {
      return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: error.message });
    }
    try {
      if (!req.file?.buffer) {
        return res.status(400).json({ error: 'Missing texture PNG file.' });
      }
      const mode = String(req.body?.mode || 'texture').toLowerCase() === 'mesh' ? 'mesh' : 'texture';
      const gridSize = Number(req.body?.gridSize || 16);
      const outcome = await uploadStudioAssetBuffer(req.file.buffer, { mode, gridSize });
      return res.json({
        success: true,
        textureId: outcome.textureId,
        meshId: outcome.meshId || null
      });
    } catch (uploadError) {
      console.error('[STUDIO UPLOAD]', uploadError);
      return res.status(400).json({ error: safeError(uploadError) });
    }
  });
});

app.post('/api/portpack', createLimiter, (req, res) => {
  upload.single('pack')(req, res, async error => {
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

      const overlayType = parseOverlayType(req.body);
      const overlayWoolToClay = overlayType === 'blocks' && parseOverlayWoolToClay(req.body);
      const recolorConfig = overlayType ? null : parseRecolorOptions(req.body);

      const jobId = crypto.randomUUID();
      const job = {
        id: jobId,
        status: 'queued',
        progress: { percent: 0, status: 'Waiting to start' },
        logs: ['> KodaMesh downloaded the file'],
        skyOptions: [],
        skyPreviews: new Map(),
        skyEntries: new Map(),
        skyPreviewJobs: new Map(),
        resolveSkySelection: null,
        rejectSkySelection: null,
        skySelectionTimer: null,
        result: null,
        error: null,
        fileName: String(req.file.originalname || 'pack.zip'),
        libraryId: null,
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
                percent: Math.max(job.progress?.percent || 0, Math.min(100, Number(progress?.percent) || 0)),
                status: String(progress?.status || 'Processing')
              };
              if (progress?.status) {
                const line = `> ${String(progress.status)}`;
                if (job.logs[job.logs.length - 1] !== line) job.logs.push(line);
              }
            },
            recolorConfig,
            line => {
              if (typeof line === 'string' && job.logs[job.logs.length - 1] !== line) job.logs.push(line);
            },
            async (skyNames, skyFilesOrPreviews) => {
              for (const skyName of skyNames) {
                const entry = skyFilesOrPreviews?.[skyName];
                if (entry && typeof entry.buffer === 'function') {
                  job.skyEntries.set(skyName, entry);
                } else if (Array.isArray(skyFilesOrPreviews)) {
                  const found = skyFilesOrPreviews.find(p => p?.name === skyName);
                  if (found?.src && found.src.startsWith('data:image/')) {
                    job.skyPreviews.set(skyName, Buffer.from(found.src.split(',')[1] || '', 'base64'));
                  }
                }
              }

              job.skyOptions = skyNames.map(skyName => ({ name: skyName }));
              job.status = 'awaiting_sky_selection';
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
            },
            {
              overlayType,
              overlayWoolToClay,
              woolToClay: overlayWoolToClay,
              onPreviews: previews => {
                if (!Array.isArray(previews)) return;
                const map = new Map();
                for (const p of previews) {
                  if (p?.name && typeof p?.src === 'string' && p.src.startsWith('data:image/')) {
                    const b64 = p.src.split(',')[1] || '';
                    map.set(p.name, Buffer.from(b64, 'base64'));
                  }
                }
                if (map.size > 0) {
                  job.skyPreviews = map;
                }
              }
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
          clearTimeout(job.skySelectionTimer);
          job.resolveSkySelection = null;
          job.rejectSkySelection = null;
          job.error = safeError(conversionError);
          job.status = 'failed';
        } finally {
          runningJobs = Math.max(0, runningJobs - 1);
          job.finishedAt = Date.now();
          job.skyEntries.clear();
        }
      });
    } catch (requestError) {
      console.error('[PORTPACK REQUEST]', requestError);
      if (!res.headersSent) res.status(400).json({ error: safeError(requestError) });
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

app.get('/api/jobs/:jobId/sky-preview/:skyIndex', async (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || job.status !== 'awaiting_sky_selection') {
    return res.status(404).json({ error: 'Sky preview not found.' });
  }

  const index = Number(req.params.skyIndex);
  if (!Number.isInteger(index) || index < 0 || index >= job.skyOptions.length) {
    return res.status(404).json({ error: 'Sky preview not found.' });
  }

  const skyName = job.skyOptions[index]?.name;
  let preview = null;
  try {
    preview = await getSkyPreview(job, skyName);
  } catch (error) {
    console.error('[SKY PREVIEW]', error);
  }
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
    return res.status(409).json({ error: job?.status === 'failed' && job.error ? job.error : 'This job is not waiting for a sky selection.' });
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
