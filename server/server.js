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
const creatorPacksStore = require('./creator-packs-store');
const usageCounter = require('./usage-counter');
const { notifyError, notifyUsage, httpErrorNotifier } = require('./discord-logger');

const app = express();
app.use(httpErrorNotifier);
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

// ---------- Creator Packs ----------
const PACK_IMAGE_RE = /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/;

app.get('/api/creator-packs', libraryReadLimiter, async (req, res) => {
  try {
    const data = await creatorPacksStore.listPacks({
      query: cleanText(req.query?.q, 100),
      ownerId: cleanText(req.query?.ownerId, 100),
      limit: req.query?.limit,
      offset: req.query?.offset
    });
    res.json({ success: true, items: data.items });
  } catch (error) {
    console.error('[CREATOR PACKS LIST]', error);
    res.status(500).json({ error: 'Could not load Creator Packs.' });
  }
});

app.get('/api/creator-packs/:id', libraryReadLimiter, async (req, res) => {
  try {
    const pack = await creatorPacksStore.getPack(req.params.id, cleanText(req.query?.ownerId, 100));
    if (!pack) return res.status(404).json({ error: 'Pack not found.' });
    res.json({ success: true, pack });
  } catch (error) {
    console.error('[CREATOR PACKS GET]', error);
    res.status(500).json({ error: 'Could not load this pack.' });
  }
});

// Own JSON parser: preview images are larger than the global 8kb limit.
app.post('/api/creator-packs', libraryWriteLimiter, express.json({ limit: '15mb' }), async (req, res) => {
  const body = req.body || {};
  const name = cleanText(body.name, 80);
  const creator = cleanText(body.creator, 60);
  const rawJson = String(body.rawJson || '');
  if (!name || !creator || !rawJson.trim()) {
    return res.status(400).json({ error: 'Name, creator and JSON are required.' });
  }
  if (rawJson.length > 500_000) return res.status(400).json({ error: 'The JSON is too large.' });

  try {
    const pack = await creatorPacksStore.addPack({
      ownerId: cleanText(body.ownerId, 100),
      name,
      creator,
      summary: cleanText(body.summary, 200),
      description: String(body.description || '').replace(/[<>]/g, '').trim().slice(0, 4000),
      resolution: cleanText(body.resolution, 12) || '16x',
      tags: (Array.isArray(body.tags) ? body.tags : []).map(t => cleanText(t, 30)).filter(Boolean).slice(0, 5),
      images: (Array.isArray(body.images) ? body.images : []).filter(i => PACK_IMAGE_RE.test(String(i))).slice(0, 3),
      visibility: body.visibility === 'public' ? 'public' : 'private',
      rawJson,
      objectCount: Math.max(0, Number(body.objectCount) || 0)
    });
    res.json({ success: true, pack });
  } catch (error) {
    console.error('[CREATOR PACKS SAVE]', error);
    res.status(500).json({ error: 'Could not save pack.' });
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

app.get('/api/usage', (_req, res) => res.json({ success: true, total: usageCounter.getTotal() }));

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
      notifyUsage({ total: usageCounter.getTotal() });
    } catch (uploadError) {
      console.error('[STUDIO UPLOAD]', uploadError);
      notifyError(uploadError, 'Studio upload');
      res.locals.notified = true;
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
              changeSwords: String(req.body?.changeSwords) === 'true',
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
          usageCounter.addPort().then(notifyUsage); // not awaited: never delays the job
          job.progress = { percent: 100, status: 'PortPack completed' };
          if (job.logs[job.logs.length - 1] !== '> KodaMesh finished successfully!') {
            job.logs.push('> KodaMesh finished successfully!');
          }
        } catch (conversionError) {
          console.error(`[PORTPACK ${jobId}]`, conversionError);
          notifyError(conversionError, `PortPack job ${jobId}`);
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
      notifyError(requestError, 'PortPack upload');
      res.locals.notified = true;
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
