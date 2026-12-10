/* Single-owner password login.
 *
 * On loopback with no password set the app stays open, so running it on your own
 * desktop needs no ceremony. The moment it listens on anything other than
 * loopback a password becomes mandatory: until one is set, every route except the
 * setup endpoint is refused, so the app can never be exposed to a network while
 * unprotected.
 *
 * The password is stored only as a scrypt hash. Sessions are random 256-bit
 * tokens held in the database, handed out in an HttpOnly SameSite=Strict cookie.
 */

import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import express from 'express';
import db from './db.js';

const COOKIE = 'br_session';
const SESSION_DAYS = 30;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

/* ------------------------------------------------------------------ password */

function hashPassword(password) {
  const salt = randomBytes(16);
  const key = scryptSync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}

function verifyPassword(password, stored) {
  const [scheme, N, r, p, salt, expected] = String(stored).split('$');
  if (scheme !== 'scrypt') return false;
  const expectedBuf = Buffer.from(expected, 'base64');
  const actual = scryptSync(password, Buffer.from(salt, 'base64'), expectedBuf.length, {
    N: Number(N), r: Number(r), p: Number(p),
  });
  // Constant-time so a wrong password cannot be narrowed down by timing.
  return actual.length === expectedBuf.length && timingSafeEqual(actual, expectedBuf);
}

const readSetting = (key) => db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key)?.value ?? null;
const writeSetting = (key, value) =>
  db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);

export const hasPassword = () => readSetting('password_hash') !== null;

export function setPassword(password) {
  if (typeof password !== 'string' || password.length < 8) {
    throw Object.assign(new Error('Password must be at least 8 characters'), { status: 400 });
  }
  writeSetting('password_hash', hashPassword(password));
  // Any existing session was issued under the old password.
  db.prepare(`DELETE FROM sessions`).run();
}

/* ------------------------------------------------------------------ sessions */

function createSession(label = '') {
  db.prepare(`DELETE FROM sessions WHERE expires_at <= datetime('now')`).run();
  const token = randomBytes(32).toString('base64url');
  db.prepare(
    `INSERT INTO sessions (token, expires_at, label)
     VALUES (?, datetime('now', ?), ?)`
  ).run(token, `+${SESSION_DAYS} days`, label.slice(0, 120));
  return token;
}

const sessionValid = (token) =>
  !!token && !!db.prepare(
    `SELECT 1 FROM sessions WHERE token = ? AND expires_at > datetime('now')`
  ).get(token);

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return null;
}

/* SameSite=Strict is what keeps another site from driving this API in your
   browser, so there is no separate CSRF token. `Secure` is only added when the
   request arrived over HTTPS — on a plain-HTTP LAN it would stop the cookie
   being stored at all. */
const setCookie = (req, res, token) => {
  const parts = [
    `${COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Strict',
    `Max-Age=${SESSION_DAYS * 86400}`,
  ];
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
};

const clearCookie = (res) =>
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);

/* -------------------------------------------------------------- brute force */

/* Failed attempts per client address. Deliberately coarse: this is a
   single-user app, so a handful of wrong guesses a minute is plenty. */
const attempts = new Map();
const MAX_ATTEMPTS = 10;
const WINDOW_MS = 15 * 60 * 1000;

function throttled(ip) {
  const record = attempts.get(ip);
  if (!record) return false;
  if (Date.now() - record.first > WINDOW_MS) { attempts.delete(ip); return false; }
  return record.count >= MAX_ATTEMPTS;
}

function recordFailure(ip) {
  const record = attempts.get(ip);
  if (!record || Date.now() - record.first > WINDOW_MS) attempts.set(ip, { first: Date.now(), count: 1 });
  else record.count += 1;
}

/* ------------------------------------------------------------------ wiring */

export function createAuth({ loopbackOnly, clientAddress = (req) => req.ip }) {
  // A password is optional on loopback, mandatory anywhere else.
  const required = () => hasPassword() || !loopbackOnly;
  const authed = (req) => !required() || sessionValid(readCookie(req, COOKIE));

  const routes = express.Router();

  routes.get('/status', (req, res) => res.json({
    password_set: hasPassword(),
    setup_required: !hasPassword() && !loopbackOnly,
    authenticated: authed(req),
    required: required(),
  }));

  /** First-run only: anyone who can reach an unconfigured instance can claim it. */
  routes.post('/setup', (req, res) => {
    if (hasPassword()) return res.status(409).json({ error: 'A password is already set' });
    try {
      setPassword(String(req.body?.password ?? ''));
    } catch (err) {
      return res.status(err.status || 400).json({ error: err.message });
    }
    setCookie(req, res, createSession(req.headers['user-agent'] || ''));
    res.json({ ok: true });
  });

  routes.post('/login', (req, res) => {
    const ip = clientAddress(req) || req.socket.remoteAddress || 'unknown';
    if (throttled(ip)) {
      return res.status(429).json({ error: 'Too many attempts. Wait 15 minutes and try again.' });
    }
    const stored = readSetting('password_hash');
    if (!stored) return res.status(409).json({ error: 'No password has been set yet' });
    if (!verifyPassword(String(req.body?.password ?? ''), stored)) {
      recordFailure(ip);
      return res.status(401).json({ error: 'Incorrect password' });
    }
    attempts.delete(ip);
    setCookie(req, res, createSession(req.headers['user-agent'] || ''));
    res.json({ ok: true });
  });

  routes.post('/logout', (req, res) => {
    const token = readCookie(req, COOKIE);
    if (token) db.prepare(`DELETE FROM sessions WHERE token = ?`).run(token);
    clearCookie(res);
    res.json({ ok: true });
  });

  routes.post('/change-password', (req, res) => {
    if (!authed(req)) return res.status(401).json({ error: 'Not signed in' });
    const stored = readSetting('password_hash');
    if (stored && !verifyPassword(String(req.body?.current ?? ''), stored)) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }
    try {
      setPassword(String(req.body?.password ?? ''));
    } catch (err) {
      return res.status(err.status || 400).json({ error: err.message });
    }
    // setPassword drops every session, including this one.
    setCookie(req, res, createSession(req.headers['user-agent'] || ''));
    res.json({ ok: true });
  });

  /** Guards the JSON API. */
  const guardApi = (req, res, next) => {
    if (authed(req)) return next();
    res.status(401).json({
      error: hasPassword() ? 'Please sign in' : 'This instance needs a password before it can be used',
      reason: hasPassword() ? 'auth_required' : 'setup_required',
    });
  };

  /** Sends anyone not signed in to the login page instead of the app shell. */
  const guardPages = (req, res, next) => {
    if (req.path === '/login' || req.path.startsWith('/login.')) return next();
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    // Stylesheet and scripts carry no data, so they stay reachable for the login page.
    if (/\.(css|js|mjs|map|svg|png|ico|woff2?)$/.test(req.path)) return next();
    if (authed(req)) return next();
    res.redirect('/login');
  };

  return { routes, guardApi, guardPages, required };
}

/** Lets `BR_PASSWORD` seed the password on a fresh container, so a compose file
 *  can bring up a protected instance with no manual step. Never overwrites one. */
export function bootstrapPasswordFromEnv() {
  const fromEnv = process.env.BR_PASSWORD;
  if (!fromEnv || hasPassword()) return false;
  setPassword(fromEnv);
  return true;
}
