// Postgres connection (used when DATABASE_URL is set).
// The database is the single source of truth: every read and write goes
// here, so any number of server copies (Railway redeploys, a laptop running
// `npm start`) always see the same users, friends and requests.
const { Pool } = require('pg');

const URL = process.env.DATABASE_URL;
const SCHEMA = process.env.DB_SCHEMA || 'public'; // lets tests use a throwaway schema
const enabled = Boolean(URL);
let pool = null;

function sslFor(url) {
  // Railway's private network (*.railway.internal) and localhost don't use TLS;
  // the public proxy does, with a certificate Node doesn't know about.
  const host = new globalThis.URL(url).hostname;
  if (host === 'localhost' || host === '127.0.0.1' || host.endsWith('.railway.internal')) return false;
  return { rejectUnauthorized: false };
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id           uuid PRIMARY KEY,
  username     text UNIQUE NOT NULL,
  display_name text NOT NULL,
  lang         text NOT NULL,
  salt         text NOT NULL,
  hash         text NOT NULL,
  created_at   bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token      text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS friendships (
  user_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  friend_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, friend_id)
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint   text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sub        jsonb NOT NULL,
  created_at bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS friend_requests (
  from_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  at      bigint NOT NULL,
  PRIMARY KEY (from_id, to_id)
);`;

async function connect() {
  if (!/^[a-z_][a-z0-9_]*$/.test(SCHEMA)) throw new Error('DB_SCHEMA must be lowercase letters, numbers or _');
  pool = new Pool({
    connectionString: URL,
    ssl: sslFor(URL),
    max: 10,
    options: `-c search_path=${SCHEMA}`, // every connection uses our schema
  });
  pool.on('error', (err) => console.error('postgres pool error:', err.message));
  // "IF NOT EXISTS" isn't safe when two servers start at the same moment (e.g.
  // during a redeploy), so take turns with a database-wide lock.
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(727274)');
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
    await client.query(SCHEMA_SQL);
  } finally {
    await client.query('SELECT pg_advisory_unlock(727274)').catch(() => {});
    client.release();
  }
}

function query(sql, params = []) { return pool.query(sql, params); }

// Run several statements as one all-or-nothing transaction.
async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn((sql, params = []) => client.query(sql, params));
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// Copy an old JSON-file database ({ users, sessions, friends, requests }) into empty tables.
async function importAll(db) {
  await tx(async (q) => {
    for (const u of Object.values(db.users)) {
      await q(
        'INSERT INTO users (id, username, display_name, lang, salt, hash, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING',
        [u.id, u.username, u.displayName, u.lang, u.salt, u.hash, u.createdAt || Date.now()],
      );
    }
    for (const [token, userId] of Object.entries(db.sessions || {})) {
      if (db.users[userId]) await q('INSERT INTO sessions VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [token, userId, Date.now()]);
    }
    for (const [userId, friends] of Object.entries(db.friends || {})) {
      for (const f of friends) {
        if (db.users[userId] && db.users[f]) await q('INSERT INTO friendships VALUES ($1,$2) ON CONFLICT DO NOTHING', [userId, f]);
      }
    }
    for (const r of db.requests || []) {
      if (db.users[r.from] && db.users[r.to]) await q('INSERT INTO friend_requests VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [r.from, r.to, r.at]);
    }
  });
}

async function close() { await pool?.end(); pool = null; }

module.exports = { enabled, connect, query, tx, importAll, close };
