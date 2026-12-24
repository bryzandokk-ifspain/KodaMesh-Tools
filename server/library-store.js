const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const fsp = fs.promises;

// ---------------------------------------------------------------------------
// Dónde se guarda la library
//
//  * Con DATABASE_URL (Postgres: Neon, Supabase, etc.) los packs se guardan en una
//    base de datos externa y SOBREVIVEN a actualizaciones, reinicios y al "sleep"
//    del plan free de Render, pensado por mi lol
//  * Sin DATABASE_URL se usa el disco local (server/data/library o LIBRARY_DIR).
//    En Render free ese disco es temporal: se borra en cada deploy/reinicio.
// ---------------------------------------------------------------------------

// Accepts a pasted `psql '...'` command or quotes. sslmode is removed because it
// would override the `ssl` option used below.
const RAW_DATABASE_URL = String(process.env.DATABASE_URL || '').trim();
const DATABASE_URL = (RAW_DATABASE_URL.match(/postgres(?:ql)?:\/\/[^\s'"]+/i)?.[0] || RAW_DATABASE_URL)
  .replace(/([?&])sslmode=[^&]*&?/i, '$1')
  .replace(/[?&]$/, '');
const MAX_ITEMS = Math.max(10, Number(process.env.LIBRARY_MAX_ITEMS || 300));
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function clampPaging(limit, offset) {
  return {
    limit: Math.max(1, Math.min(100, Number(limit) || 60)),
    offset: Math.max(0, Number(offset) || 0)
  };
}

// ======================= Backend 1: Postgres (persistente) =======================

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
  // Una conexión caída en reposo no debe tumbar el servidor.
  pool.on('error', (err) => console.error('[library] Postgres idle client error:', err.message));

  let schemaReady = null;
  function ensureSchema() {
    if (!schemaReady) {
      schemaReady = (async () => {
        await pool.query(`
          CREATE TABLE IF NOT EXISTS library_items (
            id            uuid PRIMARY KEY,
            file_name     text NOT NULL,
            size_text     text,
            icon_data_url text,
            json_text     text NOT NULL,
            created_at    timestamptz NOT NULL DEFAULT now()
          )`);
        await pool.query('CREATE INDEX IF NOT EXISTS library_items_created_idx ON library_items (created_at DESC)');
      })().catch((err) => {
        schemaReady = null; // reintentar en la próxima petición
        throw err;
      });
    }
    return schemaReady;
  }

  const toEntry = (row) => ({
    id: row.id,
    fileName: row.file_name,
    sizeText: row.size_text,
    iconDataUrl: row.icon_data_url || null,
    createdAt: new Date(row.created_at).toISOString()
  });

  return {
    kind: 'postgres',

    async listItems({ query = '', limit = 60, offset = 0 } = {}) {
      await ensureSchema();
      const q = String(query || '').trim().toLowerCase();
      const { limit: safeLimit, offset: safeOffset } = clampPaging(limit, offset);

      // strpos en vez de ILIKE: así "%" y "_" se buscan como texto normal.
      const where = q ? 'WHERE strpos(lower(file_name), $1) > 0' : '';
      const params = q ? [q] : [];

      const countRes = await pool.query(`SELECT count(*)::int AS total FROM library_items ${where}`, params);
      const listRes = await pool.query(
        `SELECT id, file_name, size_text, icon_data_url, created_at
           FROM library_items ${where}
          ORDER BY created_at DESC
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, safeLimit, safeOffset]
      );
      return { total: countRes.rows[0].total, items: listRes.rows.map(toEntry) };
    },

    async addItem({ fileName, sizeText, iconDataUrl, jsonText }) {
      await ensureSchema();
      const id = crypto.randomUUID();
      const res = await pool.query(
        `INSERT INTO library_items (id, file_name, size_text, icon_data_url, json_text)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, file_name, size_text, icon_data_url, created_at`,
        [id, String(fileName || ''), sizeText || null, iconDataUrl || null, String(jsonText || '')]
      );
      // Mantener solo los MAX_ITEMS más recientes.
      pool.query(
        `DELETE FROM library_items
          WHERE id IN (SELECT id FROM library_items ORDER BY created_at DESC OFFSET $1)`,
        [MAX_ITEMS]
      ).catch((err) => console.error('[library] Trim failed:', err.message));
      return toEntry(res.rows[0]);
    },

    async getJson(id) {
      if (!ID_RE.test(String(id || ''))) return null;
      await ensureSchema();
      const res = await pool.query('SELECT json_text FROM library_items WHERE id = $1', [id]);
      return res.rows[0] ? res.rows[0].json_text : null;
    },

    // Para comprobar la conexión al arrancar.
    async ping() {
      await ensureSchema();
      const res = await pool.query('SELECT count(*)::int AS total FROM library_items');
      return res.rows[0].total;
    }
  };
}

// ======================= Backend 2: archivos (temporal en Render free) =======================

function createFileStore() {
  const DIR = process.env.LIBRARY_DIR
    ? path.resolve(process.env.LIBRARY_DIR)
    : path.join(__dirname, 'data', 'library');
  const INDEX_FILE = path.join(DIR, 'index.json');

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

  return {
    kind: 'files',

    async listItems({ query = '', limit = 60, offset = 0 } = {}) {
      await ensureLoaded();
      const q = String(query || '').trim().toLowerCase();
      const filtered = q ? index.filter(item => String(item.fileName || '').toLowerCase().includes(q)) : index;
      const { limit: safeLimit, offset: safeOffset } = clampPaging(limit, offset);
      return {
        total: filtered.length,
        items: filtered.slice(safeOffset, safeOffset + safeLimit)
      };
    },

    addItem({ fileName, sizeText, iconDataUrl, jsonText }) {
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
    },

    async getJson(id) {
      if (!ID_RE.test(String(id || ''))) return null;
      await ensureLoaded();
      if (!index.some(item => item.id === id)) return null;
      try {
        return await fsp.readFile(path.join(DIR, `${id}.json`), 'utf8');
      } catch (_) {
        return null;
      }
    },

    async ping() {
      await ensureLoaded();
      return index.length;
    }
  };
}

// ======================= Selección del backend =======================

const store = DATABASE_URL ? createPostgresStore(DATABASE_URL) : createFileStore();

if (store.kind === 'postgres') {
  console.log('[library] Storage: Postgres (persistent)');
  store.ping()
    .then((n) => console.log(`[library] Connected. ${n} saved pack(s).`))
    .catch((err) => console.error('[library] Could not reach the database:', err.message));
} else {
  console.warn(
    '[library] Storage: local files. On Render free this disk is wiped on every deploy/restart — ' +
    'set DATABASE_URL (Neon/Supabase Postgres) to keep saved packs.'
  );
}

module.exports = {
  listItems: store.listItems,
  addItem: store.addItem,
  getJson: store.getJson,
  storageKind: store.kind
};
