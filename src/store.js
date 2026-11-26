// Store for users, sessions and friendships. Every function is async.
//   - Postgres when DATABASE_URL is set (production; see src/db.js). Every
//     read goes to the database, so all server copies always agree.
//   - Otherwise a JSON file (DB_FILE, default data/db.json) for local development.
//   - DB_FILE=:memory: keeps everything in memory (used by the self-test).
// Call `await init()` once before serving requests.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pg = require('./db');

const FILE = process.env.DB_FILE || path.join(__dirname, '..', 'data', 'db.json');
const IN_MEMORY = FILE === ':memory:';
const USE_PG = pg.enabled && !IN_MEMORY;

class StoreError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

// A username is either a name (letters, numbers, _ .) or a phone number
// (optional +country code, 6-15 digits).
const USERNAME_RE = /^(\+?[0-9]{6,15}|[a-z0-9_.]{3,20})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// "+91 98765-43210" -> "+919876543210", "@Yuvraj" -> "yuvraj"
function normalizeUsername(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/^@/, '');
  return /^[+\d][\d\s\-()]*$/.test(s) ? s.replace(/[\s\-()]/g, '') : s;
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function publicUser(u) {
  return u && { id: u.id, username: u.username, displayName: u.displayName, lang: u.lang };
}

// ============ backend 1: JSON file / memory ===================================
function jsonBackend() {
  let db = { users: {}, sessions: {}, friends: {}, requests: [], push: {} };
  let saveTimer;
  const save = () => {
    if (IN_MEMORY) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      fs.writeFileSync(FILE + '.tmp', JSON.stringify(db, null, 2));
      fs.renameSync(FILE + '.tmp', FILE);
    }, 50);
  };
  const dropRequests = (a, b) => {
    db.requests = db.requests.filter((r) => !((r.from === a && r.to === b) || (r.from === b && r.to === a)));
  };
  return {
    async init() {
      db = readJsonFile() || db;
      console.log(IN_MEMORY ? 'Storage: in memory (test mode)' : `Storage: JSON file ${FILE}`);
    },
    getUser: (id) => db.users[id] || null,
    userByUsername: (name) => Object.values(db.users).find((u) => u.username === name) || null,
    userByToken: (token) => (db.sessions[token] ? db.users[db.sessions[token]] : null),
    insertUser(u) { db.users[u.id] = u; db.friends[u.id] = []; save(); },
    insertSession(token, userId) { db.sessions[token] = userId; save(); },
    deleteSession(token) { delete db.sessions[token]; save(); },
    updateUser(id, lang, displayName) {
      Object.assign(db.users[id], { lang, displayName });
      save();
      return db.users[id];
    },
    areFriends: (a, b) => (db.friends[a] || []).includes(b),
    hasRequest: (from, to) => db.requests.some((r) => r.from === from && r.to === to),
    insertRequest(from, to) { db.requests.push({ from, to, at: Date.now() }); save(); },
    deleteRequest(from, to) { db.requests = db.requests.filter((r) => !(r.from === from && r.to === to)); save(); },
    makeFriends(a, b) {
      db.friends[a] = [...new Set([...(db.friends[a] || []), b])];
      db.friends[b] = [...new Set([...(db.friends[b] || []), a])];
      dropRequests(a, b);
      save();
    },
    removeFriendship(a, b) {
      db.friends[a] = (db.friends[a] || []).filter((id) => id !== b);
      db.friends[b] = (db.friends[b] || []).filter((id) => id !== a);
      save();
    },
    friendIds: (id) => db.friends[id] || [],
    friendsOf: (id) => (db.friends[id] || []).map((f) => db.users[f]).filter(Boolean),
    requestsTo: (id) => db.requests.filter((r) => r.to === id).map((r) => db.users[r.from]).filter(Boolean),
    requestsFrom: (id) => db.requests.filter((r) => r.from === id).map((r) => db.users[r.to]).filter(Boolean),
    savePushSub(userId, sub) { (db.push ||= {})[sub.endpoint] = { userId, sub }; save(); },
    deletePushSub(endpoint) { delete (db.push || {})[endpoint]; save(); },
    pushSubsFor: (userId) => Object.values(db.push || {}).filter((p) => p.userId === userId).map((p) => p.sub),
  };
}

function readJsonFile() {
  if (IN_MEMORY || !fs.existsSync(FILE)) return null;
  try { return { users: {}, sessions: {}, friends: {}, requests: [], ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; }
  catch (e) { console.error('Could not read', FILE, e.message); return null; }
}

// ============ backend 2: Postgres ============================================
function pgBackend() {
  const row = (r) => r && {
    id: r.id, username: r.username, displayName: r.display_name, lang: r.lang,
    salt: r.salt, hash: r.hash, createdAt: Number(r.created_at),
  };
  const one = async (sql, params) => row((await pg.query(sql, params)).rows[0]) || null;
  const many = async (sql, params) => (await pg.query(sql, params)).rows.map(row);
  return {
    async init() {
      await pg.connect();
      const count = async () => Number((await pg.query('SELECT count(*) FROM users')).rows[0].count);
      // First start on Postgres: bring over users from the old JSON file. Only when
      // DB_FILE is set explicitly (e.g. /data/db.json on Railway), so a developer's
      // local test users are never copied into the live database.
      if ((await count()) === 0 && process.env.DB_FILE) {
        const old = readJsonFile();
        if (old && Object.keys(old.users).length) {
          await pg.importAll(old);
          console.log(`Storage: imported ${await count()} users from ${FILE} into Postgres`);
        }
      }
      console.log(`Storage: Postgres (${await count()} users)`);
    },
    getUser: (id) => (UUID_RE.test(id) ? one('SELECT * FROM users WHERE id = $1', [id]) : null),
    userByUsername: (name) => one('SELECT * FROM users WHERE username = $1', [name]),
    userByToken: (token) => one('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = $1', [token]),
    async insertUser(u) {
      try {
        await pg.query(
          'INSERT INTO users (id, username, display_name, lang, salt, hash, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [u.id, u.username, u.displayName, u.lang, u.salt, u.hash, u.createdAt],
        );
      } catch (e) {
        if (e.code === '23505') throw new StoreError('That username is taken', 409); // signed up at the same moment
        throw e;
      }
    },
    insertSession: (token, userId) => pg.query('INSERT INTO sessions (token, user_id, created_at) VALUES ($1,$2,$3)', [token, userId, Date.now()]),
    deleteSession: (token) => pg.query('DELETE FROM sessions WHERE token = $1', [token]),
    updateUser: (id, lang, displayName) => one('UPDATE users SET lang = $2, display_name = $3 WHERE id = $1 RETURNING *', [id, lang, displayName]),
    async areFriends(a, b) {
      if (!UUID_RE.test(a) || !UUID_RE.test(b)) return false;
      return (await pg.query('SELECT 1 FROM friendships WHERE user_id = $1 AND friend_id = $2', [a, b])).rowCount > 0;
    },
    async hasRequest(from, to) {
      if (!UUID_RE.test(from) || !UUID_RE.test(to)) return false;
      return (await pg.query('SELECT 1 FROM friend_requests WHERE from_id = $1 AND to_id = $2', [from, to])).rowCount > 0;
    },
    insertRequest: (from, to) => pg.query('INSERT INTO friend_requests VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [from, to, Date.now()]),
    deleteRequest: (from, to) => pg.query('DELETE FROM friend_requests WHERE from_id = $1 AND to_id = $2', [from, to]),
    makeFriends: (a, b) => pg.tx(async (q) => {
      await q('INSERT INTO friendships VALUES ($1,$2), ($2,$1) ON CONFLICT DO NOTHING', [a, b]);
      await q('DELETE FROM friend_requests WHERE (from_id = $1 AND to_id = $2) OR (from_id = $2 AND to_id = $1)', [a, b]);
    }),
    async removeFriendship(a, b) {
      if (!UUID_RE.test(a) || !UUID_RE.test(b)) return;
      await pg.query('DELETE FROM friendships WHERE (user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1)', [a, b]);
    },
    friendIds: async (id) => (await pg.query('SELECT friend_id FROM friendships WHERE user_id = $1', [id])).rows.map((r) => r.friend_id),
    friendsOf: (id) => many('SELECT u.* FROM friendships f JOIN users u ON u.id = f.friend_id WHERE f.user_id = $1', [id]),
    requestsTo: (id) => many('SELECT u.* FROM friend_requests r JOIN users u ON u.id = r.from_id WHERE r.to_id = $1 ORDER BY r.at', [id]),
    requestsFrom: (id) => many('SELECT u.* FROM friend_requests r JOIN users u ON u.id = r.to_id WHERE r.from_id = $1 ORDER BY r.at', [id]),
    savePushSub: (userId, sub) => pg.query(
      `INSERT INTO push_subscriptions (endpoint, user_id, sub, created_at) VALUES ($1,$2,$3,$4)
       ON CONFLICT (endpoint) DO UPDATE SET user_id = $2, sub = $3`,
      [sub.endpoint, userId, sub, Date.now()],
    ),
    deletePushSub: (endpoint) => pg.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]),
    pushSubsFor: async (userId) => (UUID_RE.test(userId)
      ? (await pg.query('SELECT sub FROM push_subscriptions WHERE user_id = $1', [userId])).rows.map((r) => r.sub)
      : []),
  };
}

const B = USE_PG ? pgBackend() : jsonBackend();

// ============ account and friend rules (same for both backends) ===============
const init = () => B.init();
const getUser = async (id) => (id ? B.getUser(id) : null);
const userByToken = async (token) => (token ? B.userByToken(token) : null);

async function newSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await B.insertSession(token, userId);
  return token;
}

async function register({ username, password, displayName, lang }, validLang) {
  username = normalizeUsername(username);
  if (!USERNAME_RE.test(username)) {
    throw new StoreError('Use a phone number (e.g. +919876543210) or a username of 3-20 letters, numbers, _ or .');
  }
  if (String(password || '').length < 6) throw new StoreError('Password must be at least 6 characters');
  if (!validLang(lang)) throw new StoreError('Pick a language');
  if (await B.userByUsername(username)) throw new StoreError('That username is taken', 409);

  const salt = crypto.randomBytes(16).toString('hex');
  const user = {
    id: crypto.randomUUID(),
    username,
    displayName: String(displayName || '').trim().slice(0, 40) || username,
    lang,
    salt,
    hash: hashPassword(password, salt),
    createdAt: Date.now(),
  };
  await B.insertUser(user);
  return { user: publicUser(user), token: await newSession(user.id) };
}

async function login({ username, password }) {
  const user = await B.userByUsername(normalizeUsername(username));
  const ok = user && crypto.timingSafeEqual(
    Buffer.from(hashPassword(String(password || ''), user.salt), 'hex'),
    Buffer.from(user.hash, 'hex'),
  );
  if (!ok) throw new StoreError('Wrong username or password', 401);
  return { user: publicUser(user), token: await newSession(user.id) };
}

async function logout(token) { await B.deleteSession(token); }

async function updateUser(id, { lang, displayName }, validLang) {
  const u = await B.getUser(id);
  if (!u) throw new StoreError('No such user', 404);
  if (lang !== undefined && !validLang(lang)) throw new StoreError('Unknown language');
  const newLang = lang !== undefined ? lang : u.lang;
  const newName = displayName !== undefined ? (String(displayName).trim().slice(0, 40) || u.username) : u.displayName;
  return publicUser(await B.updateUser(id, newLang, newName));
}

const areFriends = async (a, b) => B.areFriends(a, b);

// Returns { status: 'sent' | 'friends', user }. If they had already asked you, it auto-accepts.
async function sendRequest(fromId, username) {
  const target = await B.userByUsername(normalizeUsername(username));
  if (!target) throw new StoreError('No user with that phone number or username', 404);
  if (target.id === fromId) throw new StoreError("You can't add yourself");
  if (await B.areFriends(fromId, target.id)) throw new StoreError('You are already friends');
  if (await B.hasRequest(target.id, fromId)) {
    await B.makeFriends(fromId, target.id);
    return { status: 'friends', user: publicUser(target) };
  }
  await B.insertRequest(fromId, target.id);
  return { status: 'sent', user: publicUser(target) };
}

async function respondRequest(meId, fromId, accept) {
  if (!(await B.hasRequest(fromId, meId))) throw new StoreError('No such friend request', 404);
  if (accept) await B.makeFriends(meId, fromId);
  else await B.deleteRequest(fromId, meId);
}

async function removeFriend(meId, otherId) { await B.removeFriendship(meId, otherId); }

const friendIds = async (id) => B.friendIds(id);

async function listFriends(meId) {
  const [friends, incoming, outgoing] = await Promise.all([B.friendsOf(meId), B.requestsTo(meId), B.requestsFrom(meId)]);
  return { friends: friends.map(publicUser), incoming: incoming.map(publicUser), outgoing: outgoing.map(publicUser) };
}

// ---------- push notifications (incoming calls when the app is closed) --------
async function savePushSub(userId, sub) {
  if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) {
    throw new StoreError('Bad push subscription');
  }
  await B.savePushSub(userId, { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });
}
const deletePushSub = async (endpoint) => B.deletePushSub(String(endpoint || ''));
const pushSubsFor = async (userId) => B.pushSubsFor(userId);

module.exports = {
  init, StoreError, savePushSub, deletePushSub, pushSubsFor, publicUser, getUser, register, login, logout, userByToken, updateUser,
  areFriends, sendRequest, respondRequest, removeFriend, friendIds, listFriends,
};
