/* Hash router + sidebar. Each view module exports render(params) -> Node. */

import { el, clear, toast } from './core.js';

const ROUTES = [
  { path: 'dashboard', label: 'Dashboard', icon: '◉', load: () => import('./views/dashboard.js') },
  { path: 'clients', label: 'Clients', icon: '☺', load: () => import('./views/clients.js') },
  { path: 'services', label: 'Services', icon: '✦', load: () => import('./views/services.js') },
  { path: 'inventory', label: 'Inventory', icon: '▤', load: () => import('./views/inventory.js') },
  { path: 'gift-certificates', label: 'Gift cards', icon: '✉', load: () => import('./views/gifts.js') },
  { path: 'expenses', label: 'Expenses', icon: '⌁', load: () => import('./views/expenses.js') },
  { path: 'accounting', label: 'Accounting', icon: '∑', load: () => import('./views/accounting.js') },
  { path: 'setup', label: 'Setup', icon: '⚙', load: () => import('./views/setup.js') },
];

function buildNav() {
  const nav = document.getElementById('nav');
  clear(nav).append(...ROUTES.map((r) =>
    el('a', { href: `#/${r.path}`, dataset: { path: r.path } },
      el('span', { class: 'ico' }, r.icon),
      el('span', { class: 'label' }, r.label))));
}

function markActive(path) {
  for (const a of document.querySelectorAll('#nav a')) {
    a.classList.toggle('active', a.dataset.path === path);
  }
  const current = ROUTES.find((r) => r.path === path);
  document.getElementById('menu-current').textContent = current ? current.label : 'Menu';
  setMenu(false);
}

/** On a phone the page list is folded behind the menu button. */
function setMenu(open) {
  document.querySelector('.sidebar').classList.toggle('menu-open', open);
  document.getElementById('menu-toggle').setAttribute('aria-expanded', String(open));
}

function initMenu() {
  const btn = document.getElementById('menu-toggle');
  btn.addEventListener('click', () => setMenu(btn.getAttribute('aria-expanded') !== 'true'));
  // Choosing the page already shown does not change the hash, so close here too.
  document.getElementById('nav').addEventListener('click', (e) => { if (e.target.closest('a')) setMenu(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setMenu(false); });
}

async function route() {
  const main = document.getElementById('main');
  const [path = 'dashboard', ...params] = (location.hash.replace(/^#\/?/, '') || 'dashboard').split('/');
  const match = ROUTES.find((r) => r.path === path) || ROUTES[0];
  markActive(match.path);

  clear(main).append(el('div', { class: 'empty' }, 'Loading…'));
  try {
    const mod = await match.load();
    const node = await mod.render(params);
    clear(main).append(node);
    main.scrollIntoView({ block: 'start' });
  } catch (err) {
    console.error(err);
    clear(main).append(
      el('div', { class: 'card' },
        el('h2', {}, 'Something went wrong'),
        el('p', {}, err.message)));
    toast(err.message, 'err');
  }
}

/** Views call this after a save/delete so the page reflects the new data. */
export const refresh = () => route();
window.addEventListener('br:refresh', route);

function initTheme() {
  const btn = document.getElementById('theme-toggle');
  const apply = (mode) => {
    if (mode) document.documentElement.dataset.theme = mode;
    else delete document.documentElement.dataset.theme;
    btn.textContent = mode === 'dark' ? 'Dark' : mode === 'light' ? 'Light' : 'Auto';
  };
  apply(localStorage.getItem('br-theme') || '');
  btn.addEventListener('click', () => {
    const order = ['', 'light', 'dark'];
    const next = order[(order.indexOf(localStorage.getItem('br-theme') || '') + 1) % order.length];
    next ? localStorage.setItem('br-theme', next) : localStorage.removeItem('br-theme');
    apply(next);
  });
}

/** A sign-out button, but only on an instance that actually has a password. */
async function initSignOut() {
  const status = await fetch('/api/auth/status').then((r) => r.json()).catch(() => ({}));
  if (!status.required) return;
  document.querySelector('.sidebar-foot').prepend(
    el('button', {
      class: 'ghost sm', type: 'button', style: 'margin-right:6px',
      onclick: async () => {
        await fetch('/api/auth/logout', { method: 'POST' });
        location.replace('/login');
      },
    }, 'Sign out'));
}

/**
 * A tab left open across an upgrade keeps running the old interface — each view
 * module is fetched once per document and held for its lifetime, so no cache
 * header can dislodge it. Watch the server's build id instead and offer a reload.
 */
function watchForUpdates() {
  const loaded = window.__BUILD__;
  if (!loaded) return;
  let notified = false;

  const check = async () => {
    if (notified) return;
    try {
      const latest = (await (await fetch('/build', { cache: 'no-store' })).text()).trim();
      if (!latest || latest === loaded) return;
    } catch {
      return; // server restarting or offline; try again later
    }
    notified = true;
    document.getElementById('toasts').append(
      el('div', { class: 'toast', style: 'border-left-color: var(--warning)' },
        el('div', {}, 'A new version of BeautyReborn is available.'),
        el('button', {
          class: 'sm', type: 'button', style: 'margin-top:8px',
          onclick: () => location.reload(),
        }, 'Reload now')));
  };

  setInterval(check, 60_000);
  window.addEventListener('hashchange', check);
  check();
}

buildNav();
initMenu();
initTheme();
initSignOut();
watchForUpdates();
window.addEventListener('hashchange', route);
route();
