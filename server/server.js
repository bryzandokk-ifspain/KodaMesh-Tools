require('dotenv').config();
const express = require('express');
const multer = require('multer');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const sharp = require('sharp');

const execFileAsync = promisify(execFile);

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
const REVIEW_DURATION_MS = 60 * 1000;

const DATA_DIR = path.resolve(__dirname, '..', 'data');
const CREATORS_DIR = path.join(DATA_DIR, 'creators-packs-media');
const CREATORS_DB = path.join(DATA_DIR, 'creators-packs.json');
const BLENDER_BIN = String(process.env.BLENDER_BIN || 'blender').trim();
const BLENDER_BLEND_PATH = String(process.env.BLENDER_BLEND_PATH || '').trim();
const BLENDER_SCRIPT_PATH = path.resolve(__dirname, 'blender', 'render_preview.py');

const REQUIRED_ITEMS = [
  'bow_standby.png', 'diamond.png', 'diamond_sword.png', 'diamond_pickaxe.png',
  'diamond_axe.png', 'emerald.png', 'ender_pearl.png', 'gold_sword.png',
  'gold_pickaxe.png', 'gold_axe.png', 'iron_ingot.png', 'wood_pickaxe.png',
  'wood_sword.png', 'wood_axe.png', 'apple_golden.png', 'fireball.png'
];

const jobs = new Map();
let runningJobs = 0;
let previewRenderRunning = false;
const MAX_CONCURRENT_JOBS = Math.max(1, Math.min(3, Number(process.env.MAX_CONCURRENT_JOBS || 1)));
const allowedOrigins = String(process.env.CORS_ORIGIN || 'https://kodamesh.qd.je')
  .split(',')
  .map(v => v.trim())
  .filter(Boolean);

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
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
      fontSrc: ["'self'", 'data:'],
      connectSrc: ["'self'", 'https:'],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'none'"]
    }
  }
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

let creatorsWriteQueue = Promise.resolve();

async function ensureCreatorsStore() {
  await fsp.mkdir(CREATORS_DIR, { recursive: true });
  if (!fs.existsSync(CREATORS_DB)) {
    await fsp.writeFile(CREATORS_DB, JSON.stringify({ items: [] }, null, 2), 'utf8');
  }
}

async function readCreatorsDb() {
  await ensureCreatorsStore();
  try {
    const raw = await fsp.readFile(CREATORS_DB, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.items) ? parsed.items : [];
  } catch (_) {
    return [];
  }
}

function writeCreatorsDb(items) {
  creatorsWriteQueue = creatorsWriteQueue.then(async () => {
    await ensureCreatorsStore();
    const tmp = `${CREATORS_DB}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify({ items }, null, 2), 'utf8');
    await fsp.rename(tmp, CREATORS_DB);
  });
  return creatorsWriteQueue;
}

function computeReviewState(item) {
  const now = Date.now();
  const createdAt = Number(item.createdAt || now);
  const endsAt = Number(item.reviewEndsAt || createdAt + REVIEW_DURATION_MS);
  const elapsed = Math.max(0, now - createdAt);
  const total = Math.max(1, endsAt - createdAt);
  const percent = Math.min(100, Math.round((elapsed / total) * 100));
  const approved = now >= endsAt;
  return { approved, percent, reviewEndsAt: endsAt };
}

async function saveDataUrlImage(dataUrl, filePath) {
  const match = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/i.exec(String(dataUrl || ''));
  if (!match) return false;
  const buf = Buffer.from(match[2], 'base64');
  if (!buf.length || buf.length > 8 * 1024 * 1024) return false;
  const normalized = await sharp(buf, { failOn: 'none' })
    .resize(540, 960, { fit: 'cover' })
    .png({ compressionLevel: 8 })
    .toBuffer();
  await fsp.writeFile(filePath, normalized);
  return true;
}

function extractBridgeItems(packJson) {
  const root = packJson && typeof packJson === 'object' ? packJson : {};
  const source = root.items || root.textures || root.assets || root;
  const result = {};
  for (const key of REQUIRED_ITEMS) {
    const base = key.replace(/\.png$/i, '');
    const entry = source[key] || source[base] || null;
    if (entry && typeof entry === 'object') {
      result[key] = {
        textureId: entry.textureId || entry.texture || entry.id || null,
        meshContentId: entry.meshContentId || entry.meshId || entry.mesh || null
      };
    } else {
      result[key] = { textureId: null, meshContentId: null };
    }
  }
  return result;
}

app.get('/api/creators-packs', libraryReadLimiter, async (req, res) => {
  try {
    const q = cleanText(req.query?.q, 100).toLowerCase();
    const all = await readCreatorsDb();
    const enriched = all.map(item => {
      const review = computeReviewState(item);
      return { ...item, reviewApproved: review.approved, reviewPercent: review.percent };
    });

    const visible = enriched.filter(item => {
      if (!item.reviewApproved) return false;
      const matchesQ = !q ||
        String(item.name || '').toLowerCase().includes(q) ||
        String(item.creator || '').toLowerCase().includes(q) ||
        (item.tags || []).some(t => String(t).toLowerCase().includes(q));
      return matchesQ;
    });

    const activeReviews = enriched
      .filter(item => !item.reviewApproved)
      .map(item => ({
        id: item.id,
        name: item.name,
        visibility: item.visibility,
        percent: item.reviewPercent,
        reviewEndsAt: item.reviewEndsAt
      }));

    const cards = visible.map(({ packJson, ...rest }) => rest);
    res.json({ success: true, total: cards.length, items: cards, activeReviews });
  } catch (error) {
    console.error('[CREATORS LIST]', error);
    res.status(500).json({ error: 'Could not load creators packs.' });
  }
});

app.get('/api/creators-packs/review-status', libraryReadLimiter, async (_req, res) => {
  try {
    const all = await readCreatorsDb();
    const activeReviews = all
      .map(item => ({ item, review: computeReviewState(item) }))
      .filter(({ review }) => !review.approved)
      .map(({ item, review }) => ({
        id: item.id,
        name: item.name,
        visibility: item.visibility,
        percent: review.percent,
        reviewEndsAt: review.reviewEndsAt
      }));
    res.json({ success: true, activeReviews });
  } catch (error) {
    res.status(500).json({ error: 'Could not check review status.' });
  }
});

app.get('/api/creators-packs/:id', libraryReadLimiter, async (req, res) => {
  try {
    const id = String(req.params.id || '');
    const all = await readCreatorsDb();
    const found = all.find(x => String(x.id) === id);
    if (!found) return res.status(404).json({ error: 'Creator pack not found.' });
    const review = computeReviewState(found);
    if (!review.approved) return res.status(423).json({ error: 'Pack is still under 60s review.' });
    res.json({ success: true, item: { ...found, reviewApproved: true, reviewPercent: 100 } });
  } catch (error) {
    res.status(500).json({ error: 'Could not load creator pack.' });
  }
});


const zlib = require('node:zlib');

function decodeBridgePayload(rawInput) {
  let obj = rawInput;
  if (typeof rawInput === 'string') {
    obj = JSON.parse(rawInput.trim());
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('El contenido debe ser un objeto JSON válido.');
  }
  // Wrapper de Bridge Duels: { m: null, t: "buffer", zbase64: "KLUv/..." }
  if (obj.t === 'buffer' && typeof obj.zbase64 === 'string' && obj.zbase64.trim()) {
    const compressed = Buffer.from(obj.zbase64.trim(), 'base64');
    if (compressed.length < 4 || compressed[0] !== 0x28 || compressed[1] !== 0xb5 || compressed[2] !== 0x2f || compressed[3] !== 0xfd) {
      throw new Error('zbase64 no contiene un buffer Zstandard válido.');
    }
    if (typeof zlib.zstdDecompressSync !== 'function') {
      throw new Error('Tu versión de Node.js no incluye zlib.zstdDecompressSync (requiere Node 22.15+).');
    }
    const decompressed = zlib.zstdDecompressSync(compressed);
    const text = decompressed.toString('utf8').trim();
    const inner = JSON.parse(text);
    return { parsed: inner, wasCompressed: true };
  }
  return { parsed: obj, wasCompressed: false };
}

app.post('/api/creators-packs/parse', libraryWriteLimiter, express.json({ limit: '6mb' }), (req, res) => {
  try {
    const raw = req.body?.rawText ?? req.body?.data;
    if (!raw) return res.status(400).json({ error: 'Falta el JSON o texto zbase64.' });
    const { parsed, wasCompressed } = decodeBridgePayload(raw);
    const extracted = extractBridgeItems(parsed);
    const matchedItems = Object.values(extracted).filter(x => x && (x.textureId || x.meshContentId)).length;
    res.json({ success: true, wasCompressed, matchedItems, parsed });
  } catch (error) {
    res.status(400).json({ error: error.message || 'No se pudo descomprimir/parsear el JSON.' });
  }
});

app.post('/api/creators-packs/preview', libraryWriteLimiter, express.json({ limit: '4mb' }), async (req, res) => {
  if (previewRenderRunning) {
    return res.status(429).json({ error: 'Blender preview queue is busy. Try again in a moment.' });
  }
  const packJson = req.body?.packJson;
  if (!packJson || typeof packJson !== 'object') {
    return res.status(400).json({ error: 'Valid Bridge Duels JSON is required.' });
  }

  const tmpDir = path.join(DATA_DIR, 'tmp-renders', crypto.randomUUID());
  previewRenderRunning = true;
  try {
    await fsp.mkdir(tmpDir, { recursive: true });
    const extracted = extractBridgeItems(packJson);
    const manifestPath = path.join(tmpDir, 'items.json');
    const out1 = path.join(tmpDir, 'preview_1.png');
    const out2 = path.join(tmpDir, 'preview_2.png');
    await fsp.writeFile(manifestPath, JSON.stringify({ items: extracted }, null, 2), 'utf8');

    if (!BLENDER_BLEND_PATH || !fs.existsSync(BLENDER_BLEND_PATH) || !fs.existsSync(BLENDER_SCRIPT_PATH)) {
      return res.status(503).json({
        error: 'Blender CLI is not configured on this server. Set BLENDER_BIN and BLENDER_BLEND_PATH.'
      });
    }

    await execFileAsync(
      BLENDER_BIN,
      [
        '--background',
        BLENDER_BLEND_PATH,
        '--python',
        BLENDER_SCRIPT_PATH,
        '--',
        '--manifest',
        manifestPath,
        '--out1',
        out1,
        '--out2',
        out2
      ],
      { timeout: 120_000, maxBuffer: 10 * 1024 * 1024 }
    );

    const images = [];
    for (const file of [out1, out2]) {
      if (fs.existsSync(file)) {
        const buf = await fsp.readFile(file);
        images.push(`data:image/png;base64,${buf.toString('base64')}`);
      }
    }
    if (images.length < 2) {
      return res.status(500).json({ error: 'Blender did not output both transparent renders.' });
    }
    res.json({ success: true, images });
  } catch (error) {
    console.error('[BLENDER PREVIEW]', error);
    res.status(500).json({ error: 'Failed to render Blender preview.' });
  } finally {
    previewRenderRunning = false;
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

app.post('/api/creators-packs', libraryWriteLimiter, express.json({ limit: '12mb' }), async (req, res) => {
  try {
    const body = req.body || {};
    const parsedJson = body.parsed && typeof body.parsed === 'object' ? body.parsed : null;
    if (!parsedJson) {
      return res.status(400).json({ error: 'Bridge Duels JSON is required.' });
    }

    const id = crypto.randomUUID();
    const packMediaDir = path.join(CREATORS_DIR, id);
    await fsp.mkdir(packMediaDir, { recursive: true });

    const rawImages = Array.isArray(body.images) ? body.images.slice(0, 3) : [];
    const savedImages = [];
    const generatedImages = [];

    for (let i = 0; i < rawImages.length; i++) {
      const img = rawImages[i];
      const fileName = `img_${i + 1}.png`;
      const absPath = path.join(packMediaDir, fileName);
      const ok = await saveDataUrlImage(img?.url, absPath);
      if (ok) {
        const publicUrl = `/api/creators-packs/${id}/media/${fileName}`;
        savedImages.push({ name: cleanText(img?.name, 80) || fileName, url: publicUrl, generated: Boolean(img?.generated) });
        if (img?.generated) generatedImages.push(publicUrl);
      }
    }

    const now = Date.now();
    const entry = {
      id,
      name: cleanText(body.name, 80) || 'Untitled Pack',
      creator: cleanText(body.creator, 60) || 'Anonymous',
      summary: cleanText(body.summary, 280),
      description: cleanText(body.description, 2000),
      resolution: cleanText(body.resolution, 20) || '16x',
      tags: Array.isArray(body.tags) ? body.tags.map(t => cleanText(t, 24)).filter(Boolean).slice(0, 3) : [],
      visibility: body.visibility === 'public' ? 'public' : 'private',
      images: savedImages,
      generatedImages,
      packJson: parsedJson,
      createdAt: now,
      reviewEndsAt: now + REVIEW_DURATION_MS
    };

    const all = await readCreatorsDb();
    all.unshift(entry);
    await writeCreatorsDb(all.slice(0, 500));

    res.status(201).json({
      success: true,
      id,
      reviewEndsAt: entry.reviewEndsAt,
      reviewDurationMs: REVIEW_DURATION_MS
    });
  } catch (error) {
    console.error('[CREATORS SAVE]', error);
    res.status(500).json({ error: 'Could not save creator pack.' });
  }
});

app.get('/api/creators-packs/:id/media/:file', libraryReadLimiter, async (req, res) => {
  const id = String(req.params.id || '').replace(/[^a-zA-Z0-9-]/g, '');
  const file = path.basename(String(req.params.file || ''));
  if (!/^img_[1-3]\.png$/.test(file)) return res.status(400).send('Invalid file');
  const abs = path.join(CREATORS_DIR, id, file);
  if (!fs.existsSync(abs)) return res.status(404).send('Not found');
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  fs.createReadStream(abs).pipe(res);
});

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

  return { hex: hex6, mode, items };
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
                if (map.size > 0) job.skyPreviews = map;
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
    return res.status(409).json({
      error: job?.status === 'failed' && job.error ? job.error : 'This job is not waiting for a sky selection.'
    });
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
