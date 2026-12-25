'use strict';

// Counts every request sent to Roblox with the API key. The total is kept in
// Postgres when DATABASE_URL is set, otherwise in a local file (lost on Render restarts).
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const RAW = String(process.env.DATABASE_URL || '').trim();
const DATABASE_URL = (RAW.match(/postgres(?:ql)?:\/\/[^\s'"]+/i)?.[0] || RAW)
  .replace(/([?&])sslmode=[^&]*&?/i, '$1')
  .replace(/[?&]$/, '');
const FILE = path.join(__dirname, 'data', 'api-usage.json');

let pool = null;
let tableReady = false;
let saved = 0;   // total already stored
let pending = 0; // counted but not stored yet
let flushing = null;
let ports = 0;   // successful conversions (Home, Recolor, Overlay)

if (DATABASE_URL) {
  try {
    const { Pool } = require('pg');
    const local = /@(localhost|127\.0\.0\.1)/.test(DATABASE_URL);
    pool = new Pool({ connectionString: DATABASE_URL, ssl: local ? false : { rejectUnauthorized: false }, max: 2 });
    pool.on('error', error => console.warn('[USAGE]', error.message));
  } catch (error) {
    console.warn('[USAGE]', error.message);
  }
}
if (!pool) {
  try {
    const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    saved = Number(data.total) || 0;
    ports = Number(data.ports) || 0;
  } catch (_) {}
}

async function store() {
  const delta = pending;
  pending = 0;
  try {
    if (pool) {
      if (!tableReady) {
        await pool.query('CREATE TABLE IF NOT EXISTS api_usage (id INT PRIMARY KEY, total BIGINT NOT NULL)');
        tableReady = true;
      }
      const { rows } = await pool.query(
        'INSERT INTO api_usage (id, total) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET total = api_usage.total + $1 RETURNING total',
        [delta]
      );
      saved = Number(rows[0].total);
    } else if (delta) {
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      fs.writeFileSync(FILE, JSON.stringify({ total: saved + delta, ports }));
      saved += delta;
    }
  } catch (error) {
    pending += delta; // retry on the next flush
    console.warn('[USAGE] Could not save:', error.message);
  }
}

function flush() {
  if (!flushing) flushing = store().finally(() => { flushing = null; });
  return flushing;
}

// Adds one successful conversion and returns the new totals.
async function addPort() {
  if (flushing) await flushing;
  await flush();
  ports += 1;
  try {
    if (pool && tableReady) {
      const { rows } = await pool.query(
        'INSERT INTO api_usage (id, total) VALUES (2, 1) ON CONFLICT (id) DO UPDATE SET total = api_usage.total + 1 RETURNING total'
      );
      ports = Number(rows[0].total);
    } else if (!pool) {
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      fs.writeFileSync(FILE, JSON.stringify({ total: saved, ports }));
    }
  } catch (error) {
    console.warn('[USAGE] Could not save ports:', error.message);
  }
  return { ports, total: saved + pending };
}

axios.interceptors.request.use(config => {
  if (config.headers?.['x-api-key']) pending += 1;
  return config;
});

flush();
setInterval(() => { if (pending) flush(); }, 3000).unref();
process.once('SIGTERM', () => { flush().finally(() => process.exit(0)); });

module.exports = { getTotal: () => saved + pending, addPort };
