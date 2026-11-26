// Store for users, sessions and friendships.
// Reads come from memory (fast). Changes are saved to:
//   - Postgres, when DATABASE_URL is set (production; see src/db.js), or
//   - a JSON file (DB_FILE, default data/db.json) for local development.
// Set DB_FILE=:memory: to keep everything in memory (used by the self-test).
// Call `await init()` once before serving requests.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pg = require('./db');

const FILE = process.env.DB_FILE || path.join(__dirname, '..', 'data', 'db.json');
const IN_MEMORY = FILE === ':memory:';
const USE_PG = pg.enabled && !IN_MEMORY;

// users: id -> { id, username, displayName, lang, salt, hash, createdAt }
// sessions: token -> userId
// friends: userId -> [userId]
// requests: [{ from, to, at }]  (pending friend requests)
let db = { users: {}, sessions: {}, friends: {}, requests: [] };

function readJsonFile() {
  if (IN_MEMORY || !fs.existsSync(FILE)) return null;
  try { return { users: {}, sessions: {}, friends: {}, requests: [], ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; }
  catch (e) { console.error('Could not read', FILE, e.message); return null; }
}

async function init() {
  if (!USE_PG) {
    db = readJsonFile() || db;
    console.log(IN_MEMORY ? 'Storage: in memory (test mode)' : `Storage: JSON file ${FILE}`);
    return;
  }
  await pg.connect();
  db = await pg.loadAll();
  // First start on Postgres: bring over users from the old JSON file, if any.
  // Only when DB_FILE is set explicitly (e.g. /data/db.json on Railway), so a
  // developer's local test users are never copied into the live database.
  if (Object.keys(db.users).length === 0 && process.env.DB_FILE) {
    const old = readJsonFile();
    if (old && Object.keys(old.users).length) {
      await pg.importAll(old);
      db = await pg.loadAll();
      console.log(`Storage: imported ${Object.keys(db.users).length} users from ${FILE} into Postgres`);
    }
  }
  console.log(`Storage: Postgres (${Object.keys(db.users).length} users)`);
}

let saveTimer;
function save() {
  if (IN_MEMORY || USE_PG) return; // Postgres changes are written per change below
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
    fs.renameSync(tmp, FILE);
  }, 50);
}

class StoreError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

// A username is either a name (letters, numbers, _ .) or a phone number
// (optional +country code, 6-15 digits).
const USERNAME_RE = /^(\+?[0-9]{6,15}|[a-z0-9_.]{3,20})$/;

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

function userByUsername(username) {
  const name = normalizeUsername(username);
  return Object.values(db.users).find((u) => u.username === name);
}

function getUser(id) { return db.users[id]; }

function newSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[token] = userId;
  save();
  if (USE_PG) pg.write('INSERT INTO sessions (token, user_id, created_at) VALUES ($1, $2, $3)', [token, userId, Date.now()]);
  return token;
}

function register({ username, password, displayName, lang }, validLang) {
  username = normalizeUsername(username);
  if (!USERNAME_RE.test(username)) {
    throw new StoreError('Use a phone number (e.g. +919876543210) or a username of 3-20 letters, numbers, _ or .');
  }
  if (String(password || '').length < 6) throw new StoreError('Password must be at least 6 characters');
  if (!validLang(lang)) throw new StoreError('Pick a language');
  if (userByUsername(username)) throw new StoreError('That username is taken', 409);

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
  db.users[user.id] = user;
  db.friends[user.id] = [];
  save();
  if (USE_PG) {
    pg.write(
      'INSERT INTO users (id, username, display_name, lang, salt, hash, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [user.id, user.username, user.displayName, user.lang, user.salt, user.hash, user.createdAt],
    );
  }
  return { user: publicUser(user), token: newSession(user.id) };
}

function login({ username, password }) {
  const user = userByUsername(username);
  const ok = user && crypto.timingSafeEqual(
    Buffer.from(hashPassword(String(password || ''), user.salt), 'hex'),
    Buffer.from(user.hash, 'hex'),
  );
  if (!ok) throw new StoreError('Wrong username or password', 401);
  return { user: publicUser(user), token: newSession(user.id) };
}

function logout(token) {
  delete db.sessions[token];
  save();
  if (USE_PG) pg.write('DELETE FROM sessions WHERE token = $1', [token]);
}

function userByToken(token) {
  const id = token && db.sessions[token];
  return id ? db.users[id] : null;
}

function updateUser(id, { lang, displayName }, validLang) {
  const u = db.users[id];
  if (lang !== undefined) {
    if (!validLang(lang)) throw new StoreError('Unknown language');
    u.lang = lang;
  }
  if (displayName !== undefined) u.displayName = String(displayName).trim().slice(0, 40) || u.username;
  save();
  if (USE_PG) pg.write('UPDATE users SET lang = $2, display_name = $3 WHERE id = $1', [u.id, u.lang, u.displayName]);
  return publicUser(u);
}

// ---------- friends ----------------------------------------------------------
function areFriends(a, b) { return (db.friends[a] || []).includes(b); }

function makeFriends(a, b) {
  db.friends[a] = [...new Set([...(db.friends[a] || []), b])];
  db.friends[b] = [...new Set([...(db.friends[b] || []), a])];
  db.requests = db.requests.filter((r) => !((r.from === a && r.to === b) || (r.from === b && r.to === a)));
  if (USE_PG) {
    pg.write('INSERT INTO friendships VALUES ($1, $2), ($2, $1) ON CONFLICT DO NOTHING', [a, b]);
    pg.write('DELETE FROM friend_requests WHERE (from_id = $1 AND to_id = $2) OR (from_id = $2 AND to_id = $1)', [a, b]);
  }
}

// Returns 'sent' or 'friends' (if they had already asked you, it auto-accepts).
function sendRequest(fromId, username) {
  const target = userByUsername(username);
  if (!target) throw new StoreError('No user with that username', 404);
  if (target.id === fromId) throw new StoreError("You can't add yourself");
  if (areFriends(fromId, target.id)) throw new StoreError('You are already friends');
  if (db.requests.some((r) => r.from === target.id && r.to === fromId)) {
    makeFriends(fromId, target.id);
    save();
    return { status: 'friends', user: publicUser(target) };
  }
  if (!db.requests.some((r) => r.from === fromId && r.to === target.id)) {
    const at = Date.now();
    db.requests.push({ from: fromId, to: target.id, at });
    save();
    if (USE_PG) pg.write('INSERT INTO friend_requests VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [fromId, target.id, at]);
  }
  return { status: 'sent', user: publicUser(target) };
}

function respondRequest(meId, fromId, accept) {
  const exists = db.requests.some((r) => r.from === fromId && r.to === meId);
  if (!exists) throw new StoreError('No such friend request', 404);
  if (accept) makeFriends(meId, fromId);
  else {
    db.requests = db.requests.filter((r) => !(r.from === fromId && r.to === meId));
    if (USE_PG) pg.write('DELETE FROM friend_requests WHERE from_id = $1 AND to_id = $2', [fromId, meId]);
  }
  save();
}

function removeFriend(meId, otherId) {
  db.friends[meId] = (db.friends[meId] || []).filter((id) => id !== otherId);
  db.friends[otherId] = (db.friends[otherId] || []).filter((id) => id !== meId);
  save();
  if (USE_PG) pg.write('DELETE FROM friendships WHERE (user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1)', [meId, otherId]);
}

function friendIds(id) { return db.friends[id] || []; }

function listFriends(meId) {
  return {
    friends: friendIds(meId).map((id) => publicUser(db.users[id])).filter(Boolean),
    incoming: db.requests.filter((r) => r.to === meId).map((r) => publicUser(db.users[r.from])).filter(Boolean),
    outgoing: db.requests.filter((r) => r.from === meId).map((r) => publicUser(db.users[r.to])).filter(Boolean),
  };
}

module.exports = {
  init, StoreError, publicUser, getUser, register, login, logout, userByToken, updateUser,
  areFriends, sendRequest, respondRequest, removeFriend, friendIds, listFriends,
};
