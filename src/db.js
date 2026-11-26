// Postgres persistence (used when DATABASE_URL is set).
// The store keeps everything in memory for fast reads; every change is also
// written here, in order, so data survives restarts and redeploys.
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
    max: 5,
    options: `-c search_path=${SCHEMA}`, // every connection uses our schema
  });
  pool.on('error', (err) => console.error('postgres pool error:', err.message));
  await pool.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
  await pool.query(SCHEMA_SQL);
}

// Read every table into the in-memory shape the store uses.
async function loadAll() {
  const db = { users: {}, sessions: {}, friends: {}, requests: [] };
  for (const r of (await pool.query('SELECT * FROM users')).rows) {
    db.users[r.id] = {
      id: r.id, username: r.username, displayName: r.display_name, lang: r.lang,
      salt: r.salt, hash: r.hash, createdAt: Number(r.created_at),
    };
    db.friends[r.id] = [];
  }
  for (const r of (await pool.query('SELECT token, user_id FROM sessions')).rows) db.sessions[r.token] = r.user_id;
  for (const r of (await pool.query('SELECT user_id, friend_id FROM friendships')).rows) {
    (db.friends[r.user_id] ||= []).push(r.friend_id);
  }
  for (const r of (await pool.query('SELECT from_id, to_id, at FROM friend_requests')).rows) {
    db.requests.push({ from: r.from_id, to: r.to_id, at: Number(r.at) });
  }
  return db;
}

// Copy a whole in-memory db (e.g. the old data/db.json) into empty tables.
async function importAll(db) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const u of Object.values(db.users)) {
      await client.query(
        'INSERT INTO users (id, username, display_name, lang, salt, hash, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING',
        [u.id, u.username, u.displayName, u.lang, u.salt, u.hash, u.createdAt || Date.now()],
      );
    }
    for (const [token, userId] of Object.entries(db.sessions)) {
      if (db.users[userId]) await client.query('INSERT INTO sessions VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [token, userId, Date.now()]);
    }
    for (const [userId, friends] of Object.entries(db.friends)) {
      for (const f of friends) {
        if (db.users[userId] && db.users[f]) await client.query('INSERT INTO friendships VALUES ($1,$2) ON CONFLICT DO NOTHING', [userId, f]);
      }
    }
    for (const r of db.requests) {
      if (db.users[r.from] && db.users[r.to]) await client.query('INSERT INTO friend_requests VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [r.from, r.to, r.at]);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// Writes run one after another, in the order the changes happened.
let queue = Promise.resolve();
function write(sql, params = []) {
  if (!pool) return;
  queue = queue
    .then(() => pool.query(sql, params))
    .catch((err) => console.error('postgres write failed:', err.message, '|', sql.split('\n')[0]));
}
function flush() { return queue; }
async function close() { await flush(); await pool?.end(); pool = null; }

module.exports = { enabled, connect, loadAll, importAll, write, flush, close };
