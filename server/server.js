require('dotenv').config();
const express = require('express');
const multer = require('multer');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const crypto = require('node:crypto');
const path = require('node:path');
const { portPack } = require('./portpack-engine');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const MAX_UPLOAD = 100 * 1024 * 1024;
const JOB_TTL = 60 * 60 * 1000;
const jobs = new Map();
let runningJobs = 0;
const MAX_CONCURRENT_JOBS = Math.max(1, Math.min(3, Number(process.env.MAX_CONCURRENT_JOBS || 1)));
const allowedOrigins = String(process.env.CORS_ORIGIN || 'https://kodamesh.qd.je').split(',').map(v => v.trim()).filter(Boolean);

if (!process.env.TURNSTILE_SECRET_KEY) throw new Error('Missing TURNSTILE_SECRET_KEY in server environment.');
if (!process.env.ROBLOX_API_KEY || !process.env.ROBLOX_CREATOR_ID) throw new Error('Missing ROBLOX_API_KEY or ROBLOX_CREATOR_ID in server environment.');
if (!process.env.TURNSTILE_EXPECTED_HOSTNAME) throw new Error('Missing TURNSTILE_EXPECTED_HOSTNAME in server environment.');

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error('Origin not allowed by CORS.'));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'x-turnstile-token'],
  maxAge: 86400
}));
app.use(helmet({
  contentSecurityPolicy: { directives: {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'", 'https://challenges.cloudflare.com'],
    styleSrc: ["'self'", "'unsafe-inline'"],
    imgSrc: ["'self'", 'data:'],
    fontSrc: ["'self'", 'data:'],
    connectSrc: ["'self'", 'https://challenges.cloudflare.com'],
    frameSrc: ['https://challenges.cloudflare.com'],
    objectSrc: ["'none'"], baseUri: ["'self'"], frameAncestors: ["'none'"]
  } }
}));

const apiLimiter = rateLimit({ windowMs: 10 * 60 * 1000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'Too many requests. Please wait a few minutes.' } });
const createLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 4, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'You have reached the hourly conversion limit. Try again later.' } });
app.use('/api', apiLimiter);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD, files: 1, fields: 0 },
  fileFilter: (_req, file, cb) => {
    if (!String(file.originalname || '').toLowerCase().endsWith('.zip')) return cb(new Error('Only .zip resource packs are accepted.'));
    cb(null, true);
  }
});

async function verifyTurnstile(token, remoteIp) {
  if (!token || token.length > 2048) return false;
  const body = new URLSearchParams({ secret: process.env.TURNSTILE_SECRET_KEY, response: token });
  if (remoteIp) body.set('remoteip', remoteIp);
  const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(10000) });
  if (!response.ok) return false;
  const result = await response.json();
  return result.success === true && result.hostname === process.env.TURNSTILE_EXPECTED_HOSTNAME;
}
function safeError(error) {
  // Avoid sending stack traces, API keys, or upstream response bodies to visitors.
  const raw = String(error?.message || 'Unknown conversion error');
  if (/roblox|api.?key|authorization|token|secret|https?:\/\//i.test(raw)) return 'PortPack could not complete this conversion. Please try again later.';
  return raw.slice(0, 500);
}

app.get('/api/health', (_req, res) => res.json({ success: true, service: 'KodaMesh PortPack API' }));
app.post('/api/portpack', createLimiter, (req, res, next) => {
  upload.single('pack')(req, res, async error => {
    if (error) return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: error.message });
    try {
      const verified = await verifyTurnstile(String(req.get('x-turnstile-token') || ''), req.ip);
      if (!verified) return res.status(403).json({ error: 'Cloudflare verification failed or expired. Please verify again.' });
      if (!req.file) return res.status(400).json({ error: 'Choose a ZIP resource pack first.' });
      if (runningJobs >= MAX_CONCURRENT_JOBS) return res.status(429).json({ error: 'The conversion queue is busy. Try again later.' });
      const signature = req.file.buffer.subarray(0, 4);
      if (signature.length < 4 || signature[0] !== 0x50 || signature[1] !== 0x4b) return res.status(400).json({ error: 'The uploaded file is not a valid ZIP archive.' });
      const jobId = crypto.randomUUID();
      const job = { id: jobId, status: 'queued', progress: { percent: 0, status: 'Waiting to start' }, result: null, error: null, createdAt: Date.now() };
      jobs.set(jobId, job); runningJobs++;
      res.status(202).json({ jobId, status: job.status });
      setImmediate(async () => {
        job.status = 'processing';
        try {
          const result = await portPack(req.file.buffer, req.file.originalname, progress => { job.progress = progress; });
          job.result = result; job.status = 'completed'; job.progress = { percent: 100, status: 'PortPack completed' };
        } catch (conversionError) {
          console.error(`[PORTPACK ${jobId}]`, conversionError);
          job.error = safeError(conversionError); job.status = 'failed';
        } finally {
          runningJobs = Math.max(0, runningJobs - 1); job.finishedAt = Date.now();
        }
      });
    } catch (verificationError) {
      console.error('[TURNSTILE]', verificationError.message);
      return res.status(503).json({ error: 'Cloudflare verification is temporarily unavailable. Please try again.' });
    }
  });
});
app.get('/api/jobs/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found or expired.' });
  const payload = { status: job.status, progress: job.progress };
  if (job.status === 'completed') payload.result = job.result;
  if (job.status === 'failed') payload.error = job.error;
  res.json(payload);
});

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs) if (now - (job.finishedAt || job.createdAt) > JOB_TTL) jobs.delete(id);
}, 5 * 60 * 1000).unref();
app.use((error, _req, res, _next) => {
  console.error('[HTTP]', error.message);
  if (res.headersSent) return;
  res.status(500).json({ error: 'Internal server error.' });
});
app.listen(PORT, () => console.log(`[KodaMesh] PortPack API listening on port ${PORT}`));
