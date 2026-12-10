import express from 'express';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { api } from './api.js';
import { dbPath } from './db.js';
import { createAuth, bootstrapPasswordFromEnv, hasPassword } from './auth.js';

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, '..', 'public');

// Loopback by default. Set BR_HOST=0.0.0.0 to reach it from other machines,
// which also makes a password mandatory — see auth.js.
const host = process.env.BR_HOST || '127.0.0.1';
const port = Number(process.env.BR_PORT || 4000);
const loopbackOnly = ['127.0.0.1', 'localhost', '::1'].includes(host);

if (bootstrapPasswordFromEnv()) console.log('Owner password set from BR_PASSWORD.');

/**
 * Identifies this build from the newest file timestamp in the app. Any upgrade
 * changes it, which gives the running interface a way to notice it is out of
 * date — see /build below.
 */
function buildId() {
  let newest = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else newest = Math.max(newest, statSync(full).mtimeMs);
    }
  };
  for (const dir of [publicDir, here]) walk(dir);
  return Math.round(newest).toString(36);
}
const BUILD = buildId();

const app = express();
/* Who the visitor is, for the login attempt limit. Behind a proxy every request
   arrives from the proxy, so the real address has to come from a header, and
   only from one the visitor cannot write:
   - '1': a reverse proxy directly in front. Trust exactly that one hop, so the
     address is the last X-Forwarded-For entry, the one the proxy added. The
     first entry is whatever the visitor sent.
   - 'cloudflare': Cloudflare Tunnel. Cloudflare sets CF-Connecting-IP itself and
     replaces any value the visitor sent, while it passes X-Forwarded-For along. */
const trustProxy = String(process.env.BR_TRUST_PROXY || '').trim().toLowerCase();
if (!['', '0', '1', 'cloudflare'].includes(trustProxy)) {
  console.warn(`BR_TRUST_PROXY="${process.env.BR_TRUST_PROXY}" is not recognised; use 1 or cloudflare. Ignoring it.`);
}
app.set('trust proxy', trustProxy === '1' || trustProxy === 'cloudflare' ? 1 : false);
const clientAddress = trustProxy === 'cloudflare'
  ? (req) => String(req.headers['cf-connecting-ip'] || '').trim() || req.ip
  : (req) => req.ip;
app.disable('x-powered-by');

/* On loopback with no password, any request that reaches the app is trusted. A
   web page can still reach it by pointing its own domain at 127.0.0.1 (DNS
   rebinding), but its requests then carry that domain in the Host header. So on
   loopback only requests addressed to this machine by name are answered. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
if (loopbackOnly) {
  app.use((req, res, next) => {
    const name = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
    if (LOCAL_HOSTS.has(name)) return next();
    res.status(421).type('text/plain').send('This app only answers at localhost or 127.0.0.1.');
  });
}

app.use(express.json({ limit: '1mb' }));

// Business data and auth state must never be answered from a cache.
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

const auth = createAuth({ loopbackOnly, clientAddress });
app.use('/api/auth', auth.routes);
app.use('/api', auth.guardApi, api);

/* The login page is rendered knowing whether a password exists, so a new device
   can never be shown the create-a-password screen for an instance that already
   has one. Never cached: the answer changes the moment a password is set. */
const loginTemplate = readFileSync(join(publicDir, 'login.html'), 'utf8');
app.get('/login', (_req, res) => {
  res.type('html').set('Cache-Control', 'no-store').send(
    loginTemplate.replace(
      '<!-- BR_AUTH_FLAG -->',
      `<script>window.__AUTH_SETUP__ = ${hasPassword() ? 'false' : 'true'};</script>`
    )
  );
});

// Reachable without signing in, so an open tab can poll it cheaply.
app.get('/build', (_req, res) =>
  res.type('text/plain').set('Cache-Control', 'no-store').send(BUILD));

app.use(auth.guardPages);

/* The page shell carries the build id and loads a versioned app.js, so an
   upgraded server can never be driven by the previous interface. */
const shell = readFileSync(join(publicDir, 'index.html'), 'utf8').replace(
  '<script type="module" src="/js/app.js"></script>',
  `<script>window.__BUILD__ = ${JSON.stringify(BUILD)};</script>\n` +
  `  <script type="module" src="/js/app.js?v=${BUILD}"></script>`
);
app.get(['/', '/index.html'], (_req, res) =>
  res.type('html').set('Cache-Control', 'no-store').send(shell));

/* The interface is split across ES modules loaded on demand, so a partially
   cached copy shows some pages updated and others not. `no-store` on code and
   markup removes that failure mode outright; the whole interface is well under
   100 KB, so re-fetching it costs nothing on a LAN. */
app.use(express.static(publicDir, {
  etag: true,
  lastModified: true,
  setHeaders: (res, filePath) =>
    res.setHeader('Cache-Control', /\.(html|js|mjs|css)$/.test(filePath) ? 'no-store' : 'no-cache'),
}));

app.listen(port, host, () => {
  console.log(`BeautyReborn running at http://${host === '0.0.0.0' ? '<this-machine>' : host}:${port}`);
  console.log(`Database: ${dbPath}`);
  if (!loopbackOnly && !hasPassword()) {
    console.log('\n  Reachable on the network with no password set.');
    console.log('  Open the app and the first screen will ask you to create one.');
    console.log('  Until then every page and API call is refused.\n');
  } else if (auth.required()) {
    console.log('Password login is on.');
  } else {
    console.log('Loopback only, no password required.');
  }
});
