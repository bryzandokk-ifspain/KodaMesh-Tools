const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const fsp = fs.promises;
// Accepts a pasted `psql '...'` command or quotes. sslmode is removed because it
// would override the `ssl` option used below.
const RAW_DATABASE_URL = String(process.env.DATABASE_URL || '').trim();
const DATABASE_URL = (RAW_DATABASE_URL.match(/postgres(?:ql)?:\/\/[^\s'"]+/i)?.[0] || RAW_DATABASE_URL)
  .replace(/([?&])sslmode=[^&]*&?/i, '$1')
  .replace(/[?&]$/, '');
const MAX_PACKS = Math.max(20, Number(process.env.CREATOR_PACKS_MAX || 500));
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function clampPaging(limit, offset) {
  return {
    limit: Math.max(1, Math.min(100, Number(limit) || 60)),
    offset: Math.max(0, Number(offset) || 0)
  };
}

// ======================= Postgres =======================
function createPostgresStore(connectionString) {
  const { Pool } = require('pg');
  const isLocal = /(@|\/\/)(localhost|127\.0\.0\.1)(:|\/|$)/i.test(connectionString);
  const pool = new Pool({
    connectionString,
    max: 3,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
    ssl: isLocal ? false : { rejectUnauthorized: false }
  });
  pool.on('error', (err) => console.error('[creator-packs] Postgres error:', err.message));

  let schemaReady = null;
  function ensureSchema() {
    if (!schemaReady) {
      schemaReady = (async () => {
        await pool.query(`
          CREATE TABLE IF NOT EXISTS creator_packs (
            id            uuid PRIMARY KEY,
            owner_id      text NOT NULL,
            name          text NOT NULL,
            creator       text NOT NULL,
            summary       text DEFAULT '',
            description   text DEFAULT '',
            resolution    text DEFAULT '16x',
            tags_json     text DEFAULT '[]',
            images_json   text DEFAULT '[]',
            visibility    text NOT NULL DEFAULT 'private',
            raw_json      text NOT NULL,
            object_count  int DEFAULT 0,
            created_at    timestamptz NOT NULL DEFAULT now()
          )`);
        await pool.query('CREATE INDEX IF NOT EXISTS creator_packs_created_idx ON creator_packs (created_at DESC)');
      })().catch((err) => {
        schemaReady = null;
        throw err;
      });
    }
    return schemaReady;
  }

  const parseArr = (str) => {
    try { const v = JSON.parse(str || '[]'); return Array.isArray(v) ? v : []; } catch (_) { return []; }
  };

  const toListEntry = (row) => {
    const imgs = parseArr(row.images_json);
    return {
      id: row.id,
      name: row.name,
      creator: row.creator,
      summary: row.summary || '',
      resolution: row.resolution || '16x',
      tags: parseArr(row.tags_json),
      coverImage: imgs[0] || null,
      visibility: row.visibility === 'private' ? 'private' : 'public',
      objectCount: Number(row.object_count || 0),
      createdAt: new Date(row.created_at).toISOString()
    };
  };

  return {
    async listPacks({ query = '', ownerId = '', limit = 60, offset = 0 } = {}) {
      await ensureSchema();
      const q = String(query || '').trim().toLowerCase();
      const o = String(ownerId || '').trim();
      const { limit: safeLimit, offset: safeOffset } = clampPaging(limit, offset);

      const conditions = [`(visibility = 'public' OR owner_id = $1)`];
      const params = [o];
      if (q) {
        conditions.push(`(strpos(lower(name), $2) > 0 OR strpos(lower(creator), $2) > 0 OR strpos(lower(tags_json), $2) > 0)`);
        params.push(q);
      }
      const where = `WHERE ${conditions.join(' AND ')}`;
      const res = await pool.query(
        `SELECT id, name, creator, summary, resolution, tags_json, images_json, visibility, object_count, created_at
           FROM creator_packs ${where}
          ORDER BY created_at DESC
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, safeLimit, safeOffset]
      );
      return { items: res.rows.map(toListEntry) };
    },

    async addPack(pack) {
      await ensureSchema();
      const id = crypto.randomUUID();
      const res = await pool.query(
        `INSERT INTO creator_packs
          (id, owner_id, name, creator, summary, description, resolution, tags_json, images_json, visibility, raw_json, object_count)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         RETURNING id, name, creator, summary, resolution, tags_json, images_json, visibility, object_count, created_at`,
        [
          id,
          String(pack.ownerId || 'anon'),
          String(pack.name || ''),
          String(pack.creator || ''),
          String(pack.summary || ''),
          String(pack.description || ''),
          String(pack.resolution || '16x'),
          JSON.stringify(Array.isArray(pack.tags) ? pack.tags.slice(0, 5) : []),
          JSON.stringify(Array.isArray(pack.images) ? pack.images.slice(0, 3) : []),
          pack.visibility === 'public' ? 'public' : 'private',
          String(pack.rawJson || ''),
          Number(pack.objectCount || 0)
        ]
      );
      return toListEntry(res.rows[0]);
    },

    async getPack(id, ownerId = '') {
      if (!ID_RE.test(String(id || ''))) return null;
      await ensureSchema();
      const res = await pool.query('SELECT * FROM creator_packs WHERE id = $1', [id]);
      const row = res.rows[0];
      if (!row) return null;
      if (row.visibility === 'private' && row.owner_id !== String(ownerId || '')) return null;
      return {
        id: row.id,
        name: row.name,
        creator: row.creator,
        summary: row.summary || '',
        description: row.description || '',
        resolution: row.resolution || '16x',
        tags: parseArr(row.tags_json),
        images: parseArr(row.images_json),
        visibility: row.visibility === 'private' ? 'private' : 'public',
        rawJson: row.raw_json,
        objectCount: Number(row.object_count || 0),
        createdAt: new Date(row.created_at).toISOString()
      };
    }
  };
}

// ======================= Local file fallback =======================
function createFileStore() {
  const DIR = path.join(__dirname, 'data', 'creator-packs');
  const INDEX_FILE = path.join(DIR, 'index.json');
  let index = null;
  let loading = null;
  let chain = Promise.resolve();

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

  return {
    async listPacks({ query = '', ownerId = '', limit = 60, offset = 0 } = {}) {
      await ensureLoaded();
      const q = String(query || '').trim().toLowerCase();
      const o = String(ownerId || '').trim();
      const { limit: safeLimit, offset: safeOffset } = clampPaging(limit, offset);
      const filtered = index.filter((p) => {
        if (p.visibility === 'private' && p.ownerId !== o) return false;
        if (!q) return true;
        return `${p.name} ${p.creator} ${(p.tags || []).join(' ')}`.toLowerCase().includes(q);
      });
      return {
        items: filtered.slice(safeOffset, safeOffset + safeLimit).map(({ ownerId: _, ...pub }) => pub)
      };
    },

    addPack(pack) {
      const task = async () => {
        await ensureLoaded();
        const id = crypto.randomUUID();
        const imgs = Array.isArray(pack.images) ? pack.images.slice(0, 3) : [];
        const full = {
          id,
          ownerId: String(pack.ownerId || 'anon'),
          name: String(pack.name || ''),
          creator: String(pack.creator || ''),
          summary: String(pack.summary || ''),
          description: String(pack.description || ''),
          resolution: String(pack.resolution || '16x'),
          tags: Array.isArray(pack.tags) ? pack.tags.slice(0, 5) : [],
          images: imgs,
          visibility: pack.visibility === 'public' ? 'public' : 'private',
          rawJson: String(pack.rawJson || ''),
          objectCount: Number(pack.objectCount || 0),
          createdAt: new Date().toISOString()
        };
        await fsp.writeFile(path.join(DIR, `${id}.json`), JSON.stringify(full), 'utf8');

        const entry = {
          id: full.id,
          ownerId: full.ownerId,
          name: full.name,
          creator: full.creator,
          summary: full.summary,
          resolution: full.resolution,
          tags: full.tags,
          coverImage: imgs[0] || null,
          visibility: full.visibility,
          objectCount: full.objectCount,
          createdAt: full.createdAt
        };
        index.unshift(entry);
        const removed = index.splice(MAX_PACKS);
        await persistIndex();
        for (const old of removed) {
          await fsp.unlink(path.join(DIR, `${old.id}.json`)).catch(() => {});
        }
        const { ownerId: _, ...pub } = entry;
        return pub;
      };
      const run = chain.then(task);
      chain = run.catch(() => {});
      return run;
    },

    async getPack(id, ownerId = '') {
      if (!ID_RE.test(String(id || ''))) return null;
      await ensureLoaded();
      try {
        const raw = await fsp.readFile(path.join(DIR, `${id}.json`), 'utf8');
        const full = JSON.parse(raw);
        if (full.visibility === 'private' && full.ownerId !== String(ownerId || '')) return null;
        const { ownerId: _, ...pub } = full;
        return pub;
      } catch (_) {
        return null;
      }
    }
  };
}

const store = DATABASE_URL ? createPostgresStore(DATABASE_URL) : createFileStore();
module.exports = store;
