const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const fsp = fs.promises;

const DIR = process.env.LIBRARY_DIR
  ? path.resolve(process.env.LIBRARY_DIR)
  : path.join(__dirname, 'data', 'library');
const INDEX_FILE = path.join(DIR, 'index.json');
const MAX_ITEMS = Math.max(10, Number(process.env.LIBRARY_MAX_ITEMS || 300));
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let index = null; // newest first
let loading = null;
let writeChain = Promise.resolve();

async function ensureLoaded() {
  if (index) return;
  if (!loading) {
    loading = (async () => {
      await fsp.mkdir(DIR, { recursive: true });
      try {
        const raw = await fsp.readFile(INDEX_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        index = Array.isArray(parsed) ? parsed : [];
      } catch (_) {
        index = [];
      }
    })();
  }
  await loading;
}

async function persistIndex() {
  const tmp = `${INDEX_FILE}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(index), 'utf8');
  await fsp.rename(tmp, INDEX_FILE);
}

function enqueue(task) {
  const run = writeChain.then(task);
  writeChain = run.catch(() => {});
  return run;
}

async function listItems({ query = '', limit = 60, offset = 0 } = {}) {
  await ensureLoaded();
  const q = String(query || '').trim().toLowerCase();
  const filtered = q ? index.filter(item => String(item.fileName || '').toLowerCase().includes(q)) : index;
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 60));
  const safeOffset = Math.max(0, Number(offset) || 0);
  return {
    total: filtered.length,
    items: filtered.slice(safeOffset, safeOffset + safeLimit)
  };
}

function addItem({ fileName, sizeText, iconDataUrl, jsonText }) {
  return enqueue(async () => {
    await ensureLoaded();
    const id = crypto.randomUUID();
    await fsp.writeFile(path.join(DIR, `${id}.json`), jsonText, 'utf8');

    const entry = {
      id,
      fileName,
      sizeText,
      iconDataUrl: iconDataUrl || null,
      createdAt: new Date().toISOString()
    };
    index.unshift(entry);

    const removed = index.splice(MAX_ITEMS);
    await persistIndex();
    for (const old of removed) {
      await fsp.unlink(path.join(DIR, `${old.id}.json`)).catch(() => {});
    }
    return entry;
  });
}

async function getJson(id) {
  if (!ID_RE.test(String(id || ''))) return null;
  await ensureLoaded();
  if (!index.some(item => item.id === id)) return null;
  try {
    return await fsp.readFile(path.join(DIR, `${id}.json`), 'utf8');
  } catch (_) {
    return null;
  }
}

module.exports = { listItems, addItem, getJson };
