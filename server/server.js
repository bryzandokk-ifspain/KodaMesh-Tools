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
  limits: { fileSize: MAX_UPLOAD, files: 1, fields: 12 },
  fileFilter: (_req, file, cb) => {
    if (!String(file.originalname || '').toLowerCase().endsWith('.zip')) {
      return cb(new Error('Only .zip resource packs are accepted.'));
    }
    cb(null, true);
  }
});

function parseOverlayType(body) {
  const raw = String(body?.overlayType || '').trim().toLowerCase();
  if (raw === 'sky' || raw === 'blocks') return raw;
  return null;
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

function safeError(error) {
  const raw = String(error?.message || 'Unknown conversion error');
  if (/roblox|api.?key|authorization|token|secret|https?:\/\//i.test(raw)) {
    return 'PortPack could not complete this conversion. Please try again later.';
  }
  return raw.slice(0, 500);
}

app.get('/api/health', (_req, res) => res.json({ success: true, service: 'KodaMesh PortPack API' }));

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
      const recolorConfig = overlayType ? null : parseRecolorOptions(req.body);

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
            recolorConfig,
            line => {
              if (typeof line === 'string' && job.logs[job.logs.length - 1] !== line) job.logs.push(line);
            },
            async (skyNames, skyFilesOrPreviews) => {
              const previewEntries = await Promise.all(skyNames.map(async skyName => {
                const entry = skyFilesOrPreviews?.[skyName];
                if (entry && typeof entry.buffer === 'function') {
                  return [skyName, await entry.buffer()];
                }
                if (Array.isArray(skyFilesOrPreviews)) {
                  const found = skyFilesOrPreviews.find(p => p?.name === skyName);
                  if (found?.src && found.src.startsWith('data:image/')) {
                    const b64 = found.src.split(',')[1] || '';
                    return [skyName, Buffer.from(b64, 'base64')];
                  }
                }
                return [skyName, null];
              }));

              job.skyPreviews = new Map(previewEntries.filter(([, buf]) => Buffer.isBuffer(buf)));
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
            },
            {
              overlayType,
              onPreviews: previews => {
                if (!Array.isArray(previews)) return;
                const map = new Map();
                for (const p of previews) {
                  if (p?.name && typeof p?.src === 'string' && p.src.startsWith('data:image/')) {
                    const b64 = p.src.split(',')[1] || '';
                    map.set(p.name, Buffer.from(b64, 'base64'));
                  }
                }
