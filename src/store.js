// Tiny JSON-file store for users, sessions and friendships.
// Good enough for a demo; swap for a real database (MySQL, Postgres) later.
// Set DB_FILE=:memory: to keep everything in memory (used by the self-test).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE = process.env.DB_FILE || path.join(__dirname, '..', 'data', 'db.json');
const IN_MEMORY = FILE === ':memory:';

// users: id -> { id, username, displayName, lang, salt, hash, createdAt }
// sessions: token -> userId
// friends: userId -> [userId]
// requests: [{ from, to, at }]  (pending friend requests)
let db = { users: {}, sessions: {}, friends: {}, requests: [] };

if (!IN_MEMORY && fs.existsSync(FILE)) {
  try { db = { ...db, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; }
  catch (e) { console.error('Could not read', FILE, e.message); }
}

let saveTimer;
function save() {
  if (IN_MEMORY) return;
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

function logout(token) { delete db.sessions[token]; save(); }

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
  return publicUser(u);
}

// ---------- friends ----------------------------------------------------------
function areFriends(a, b) { return (db.friends[a] || []).includes(b); }

function makeFriends(a, b) {
  db.friends[a] = [...new Set([...(db.friends[a] || []), b])];
  db.friends[b] = [...new Set([...(db.friends[b] || []), a])];
  db.requests = db.requests.filter((r) => !((r.from === a && r.to === b) || (r.from === b && r.to === a)));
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
    db.requests.push({ from: fromId, to: target.id, at: Date.now() });
    save();
  }
  return { status: 'sent', user: publicUser(target) };
}

function respondRequest(meId, fromId, accept) {
  const exists = db.requests.some((r) => r.from === fromId && r.to === meId);
  if (!exists) throw new StoreError('No such friend request', 404);
  if (accept) makeFriends(meId, fromId);
  else db.requests = db.requests.filter((r) => !(r.from === fromId && r.to === meId));
  save();
}

function removeFriend(meId, otherId) {
  db.friends[meId] = (db.friends[meId] || []).filter((id) => id !== otherId);
  db.friends[otherId] = (db.friends[otherId] || []).filter((id) => id !== meId);
  save();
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
  StoreError, publicUser, getUser, register, login, logout, userByToken, updateUser,
  areFriends, sendRequest, respondRequest, removeFriend, friendIds, listFriends,
};
