'use strict';

/**
 * Persistent asset cache.
 *
 * Key  = creator + asset type + SHA-256 of the exact bytes we would upload.
 * Value= Roblox asset id (+ whether "Open Use" permission was already granted).
 *
 * If the same texture / mesh is converted again (same pack, or two packs that
 * share a texture) we skip the whole upload + processing wait and reuse the id.
 *
 * Env:
 *   ASSET_CACHE=false            -> disable
 *   ASSET_CACHE_FILE=/path.json  -> where to persist (default: <project>/cache/asset-cache.json)
 *   ASSET_CACHE_TTL_DAYS=30      -> entries older than this are ignored
 */

const fs = require('fs');
const path = require('path');

const ENABLED = String(process.env.ASSET_CACHE || 'true').toLowerCase() !== 'false';
const FILE = process.env.ASSET_CACHE_FILE || path.join(__dirname, '..', 'cache', 'asset-cache.json');
const TTL_MS = Math.max(1, Number(process.env.ASSET_CACHE_TTL_DAYS) || 30) * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 20000;

// key -> { id, ts, ou }
const entries = new Map();
let saveTimer = null;
const meta = {};

function load() {
    if (!ENABLED) return;
    try {
        if (!fs.existsSync(FILE)) return;
        const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
        const now = Date.now();
        for (const [key, value] of Object.entries(raw?.entries || {})) {
            if (!Array.isArray(value)) continue;
            const [id, ts, ou] = value;
            if (!id || !Number.isFinite(ts) || now - ts > TTL_MS) continue;
            entries.set(key, { id: String(id), ts, ou: Boolean(ou) });
        }
        Object.assign(meta, raw?.meta || {});
        console.log(`[CACHE] Loaded ${entries.size} cached asset id(s).`);
    } catch (error) {
        console.warn('[CACHE] Could not load cache (starting empty):', error.message);
    }
}

function save() {
    saveTimer = null;
    if (!ENABLED) return;
    try {
        fs.mkdirSync(path.dirname(FILE), { recursive: true });
        const out = {};
        for (const [key, value] of entries) out[key] = [value.id, value.ts, value.ou ? 1 : 0];
        const tmp = `${FILE}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries: out, meta }));
        fs.renameSync(tmp, FILE);
    } catch (error) {
        console.warn('[CACHE] Could not save cache:', error.message);
    }
}

function saveSoon() {
    if (!ENABLED || saveTimer) return;
    saveTimer = setTimeout(save, 1500);
    if (typeof saveTimer.unref === 'function') saveTimer.unref();
}

function get(key) {
    if (!ENABLED) return null;
    const hit = entries.get(key);
    if (!hit) return null;
    if (Date.now() - hit.ts > TTL_MS) {
        entries.delete(key);
        return null;
    }
    return { id: hit.id, openUse: hit.ou };
}

function set(key, id, openUse = false) {
    if (!ENABLED || !id) return;
    if (entries.size >= MAX_ENTRIES) {
        // drop the oldest ~10 %
        const oldest = [...entries.entries()].sort((a, b) => a[1].ts - b[1].ts).slice(0, Math.ceil(MAX_ENTRIES / 10));
        for (const [k] of oldest) entries.delete(k);
    }
    entries.set(key, { id: String(id), ts: Date.now(), ou: Boolean(openUse) });
    saveSoon();
}

/** Drops every entry that points at one of the given asset ids (they stopped working on Roblox's side). */
function forgetIds(ids) {
    const dead = new Set((ids || []).map(String));
    if (!dead.size) return 0;
    let removed = 0;
    for (const [key, value] of entries) {
        if (dead.has(value.id)) {
            entries.delete(key);
            removed++;
        }
    }
    if (removed) saveSoon();
    return removed;
}

function markOpenUse(key) {
    const hit = entries.get(key);
    if (!hit || hit.ou) return;
    hit.ou = true;
    saveSoon();
}

function getMeta(name) {
    return Object.prototype.hasOwnProperty.call(meta, name) ? meta[name] : null;
}

function setMeta(name, value) {
    meta[name] = value;
    saveSoon();
}

function size() {
    return entries.size;
}

load();

module.exports = { get, set, markOpenUse, forgetIds, saveSoon, getMeta, setMeta, size, enabled: ENABLED };
