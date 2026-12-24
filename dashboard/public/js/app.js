'use strict';
/* =========================================================================
   Podhouse dashboard — front end.

   One SSE connection carries the whole live picture (host metrics, health
   verdict, container state) and everything on screen is a pure render of the
   last snapshot. No framework, no build step: the file you edit is the file
   the browser runs.
   ========================================================================= */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// The background this browser last showed, set before anything renders: the
// sign-in screen comes up before the server will say what the box's choice is.
try {
  const bg = localStorage.getItem('hb-bg');
  if (bg && /^[a-z-]{1,24}$/.test(bg)) document.documentElement.dataset.bg = bg;
} catch { /* storage blocked — the plain canvas it is */ }

const state = {
  summary: null,
  // The box's own samples, for Reports. Same bargain as the per-app series:
  // taken from the refresh that already happens, kept in the tab, and
  // described on screen as exactly that rather than as history.
  box: { cpu: [], memory: [], disk: [] },
  // Which app the right-hand panel is showing, and the memory samples
  // collected for each app while this tab has been open.
  picked: null,
  series: new Map(),
  modules: [],
  unclaimed: [],
  categories: [],
  containers: [],
  host: 'localhost',
  category: 'all',
  appQuery: '',
  appSort: 'status',
  settingsTab: 'general',
  // Read once at startup; the Launcher renders before Settings is opened.
  launcherPrefs: { hidden: [], custom: [], overrides: {} },
  catalog: null,
  bookmarks: [],
  bookmarkMax: 60,
  // Which group of links is showing. In memory only: it is a glance at a
  // panel, not a setting worth keeping anywhere.
  linkTab: null,
  // Card clicks queue here instead of firing; the apply bar commits the set.
  pending: new Map(),
  busy: new Set(),
  // App cards whose setup notes are unfolded. The catalog is rebuilt on every
  // module refresh, which would otherwise fold them back under the reader.
  openNotes: new Set(),
  // Mirrors DEFAULT_PREFS in server.js. Only ever seen for the moment before
  // /api/prefs answers, but a mismatch here is a visible flash of the wrong
  // background on every load.
  prefs: { theme: 'dark', accent: 'blue', background: 'fog' },
};

/* ------------------------------------------------------------- utilities */

function escapeHtml(text) {
  return String(text == null ? '' : text).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

/* ------------------------------------------------------ notices and dialogs */

/**
 * A short notice in the corner. Errors stay longer than confirmations, and a
 * click dismisses any of them early.
 *
 * The message is set as text, never as markup — it is often a server error,
 * and those quote paths and compose output.
 */
function toast(msg, type = 'info', duration = 3500) {
  const stack = $('#toasts');
  if (!stack) return;
  const note = document.createElement('div');
  note.className = `toast is-${type}`;
  note.setAttribute('role', type === 'error' ? 'alert' : 'status');
  note.textContent = msg;
  stack.appendChild(note);

  let gone = false;
  const dismiss = () => {
    if (gone) return;
    gone = true;
    note.classList.add('is-leaving');
    setTimeout(() => note.remove(), 250);
  };
  note.addEventListener('click', dismiss);
  setTimeout(dismiss, Number.isFinite(duration) ? duration : 3500);
}

/**
 * Ask before doing something. Resolves true or false.
 *
 * Built here rather than with window.confirm, which freezes the page, cannot
 * hold a checkbox or a list, and looks like it belongs to a different program.
 */
/**
 * requireText makes the confirm button wait for a word typed by hand.
 *
 * For the actions that cannot be undone — erasing an app's data, writing a
 * backup over a running box — a click is too cheap. A browser prompt() would
 * do the same job, but it cannot say which box you are on, cannot be styled to
 * look like the warning it is, and disappears behind the window on a Mac.
 */
function confirmDialog({
  title, body, bodyHtml, confirmLabel = 'OK', cancelLabel = 'Cancel', danger = false, wide = false,
  requireText = null,
}) {
  return new Promise((resolve) => {
    const layer = document.createElement('div');
    layer.className = 'dialog-layer';
    const box = document.createElement('div');
    box.className = `dialog${wide ? ' is-wide' : ''}`;
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');

    const heading = document.createElement('h3');
    heading.className = 'dialog-title';
    heading.textContent = title;
    const content = document.createElement('div');
    content.className = 'dialog-body';
    // `body` is text and assigned as text. `bodyHtml` is markup built in this
    // file, from values that have already been through escapeHtml.
    if (bodyHtml) {
      content.innerHTML = bodyHtml;
      content.classList.add('is-markup');
    } else {
      content.textContent = body;
    }

    let typed = null;
    if (requireText) {
      const label = document.createElement('label');
      label.className = 'dialog-confirm';
      const hint = document.createElement('span');
      hint.textContent = `Type ${requireText} to confirm`;
      typed = document.createElement('input');
      typed.className = 'input';
      typed.autocomplete = 'off';
      typed.spellcheck = false;
      label.append(hint, typed);
      content.appendChild(label);
    }

    const row = document.createElement('div');
    row.className = 'dialog-actions';
    const no = document.createElement('button');
    no.type = 'button';
    no.className = 'button';
    no.textContent = cancelLabel;
    const yes = document.createElement('button');
    yes.type = 'button';
    yes.className = `button ${danger ? 'is-danger-solid' : 'is-primary'}`;
    yes.textContent = confirmLabel;
    if (requireText) yes.disabled = true;
    row.append(no, yes);

    box.append(heading, content, row);
    layer.appendChild(box);
    document.body.appendChild(layer);

    const finish = (answer) => {
      document.removeEventListener('keydown', onKey);
      layer.remove();
      resolve(answer);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') finish(false);
    };
    if (typed) {
      typed.addEventListener('input', () => { yes.disabled = typed.value.trim() !== requireText; });
      typed.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !yes.disabled) finish(true); });
    }
    yes.addEventListener('click', () => finish(true));
    no.addEventListener('click', () => finish(false));
    layer.addEventListener('mousedown', (e) => {
      if (e.target === layer) finish(false);
    });
    document.addEventListener('keydown', onKey);
    (typed || yes).focus();
  });
}

function bytes(n) {
  if (n == null) return '--';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)}${units[i]}`;
}

function duration(seconds) {
  if (seconds == null) return '--';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}

function ago(ts) {
  const secs = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (secs < 60) return `${secs}s`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h`;
  return `${Math.floor(secs / 86400)}d`;
}

/** Warn at 80, alarm at 92 — the thresholds the health verdict also uses. */
function level(percent) {
  if (percent == null) return '';
  if (percent >= 92) return 'bad';
  if (percent >= 80) return 'warn';
  return '';
}

/**
 * Icon, with a coloured monogram fallback. A module may name an icon this
 * install does not ship, and a broken <img> looks like a bug — so the
 * fallback is built in rather than bolted on.
 */
/**
 * Resolve an icon value to an image `src`, or null when it is not an image.
 *
 * Three kinds of value arrive here:
 *
 *   - a bare filename, one of the icons shipped in `public/icons`;
 *   - an absolute http(s) URL to an image hosted elsewhere, which must NOT be
 *     run through encodeURIComponent — that turns it into a relative path and
 *     is why pasting a URL used to produce a broken image;
 *   - anything else, which is text: an emoji, rendered as itself.
 *
 * Only http(s) is accepted as a URL. The value reaches an attribute, and a
 * `javascript:` or `data:` icon is not something an icon field should carry.
 */
function iconSrc(icon) {
  if (!icon) return null;
  const value = String(icon).trim();
  // Downloaded and cached on this server — already a path, so it must not be
  // prefixed or component-encoded.
  if (/^user-icons\/[a-f0-9]{16}\.[a-z]{3,4}$/.test(value)) return value;
  if (/^https?:\/\//i.test(value)) return value;
  if (/^[\w.-]+\.(png|jpe?g|svg|webp|gif|ico)$/i.test(value)) return `icons/${encodeURIComponent(value)}`;
  return null;
}

/**
 * The artwork for an app, wherever one is drawn: its image, its emoji, or the
 * monogram passed in. The container it sits in decides the size, so the markup
 * is the same everywhere — `.art-img`, `.art-emoji`, `.art-mono`.
 */
function iconArt(icon, mono) {
  const src = iconSrc(icon);
  if (src) {
    return `<img class="art-img" src="${escapeHtml(src)}" alt="" loading="lazy"
      data-fallback="${escapeHtml(mono)}">`;
  }
  if (icon) return `<span class="art-emoji">${escapeHtml(String(icon))}</span>`;
  return mono;
}

/**
 * An image that does not load. One listener rather than an `onerror` on each:
 * the page's CSP (script-src 'self') blocks inline handlers, so those never
 * ran. `error` does not bubble, hence the capture.
 *   data-fallback="<markup>"  is replaced by that markup
 *   data-remove="<selector>"  takes the closest match away with it
 */
document.addEventListener('error', (e) => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement)) return;
  if (img.dataset.fallback) img.outerHTML = img.dataset.fallback;
  else if (img.dataset.remove) {
    failedArt.set(img.getAttribute('src'), Date.now());
    img.closest(img.dataset.remove)?.remove();
  }
}, true);

/**
 * Posters that did not load, and when. "Right now" is drawn again every ten
 * seconds; without this each redraw would put the frame back and take it away
 * again. Asked for again after ten minutes, since new artwork does arrive.
 */
const failedArt = new Map();

/** The address of a poster, or null when there is none to show. */
function artSrc(service, id) {
  if (!id) return null;
  const src = `api/insights/art?service=${encodeURIComponent(service)}&id=${encodeURIComponent(id)}`;
  return Date.now() - (failedArt.get(src) || 0) < 600000 ? null : src;
}

/** Two letters for an app with no artwork of its own. */
function initialsOf(label) {
  return String(label || '?').replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?';
}

/** A monogram, optionally tinted in the app's own colour. */
function monogram(label, color) {
  const style = color ? ` style="color:${escapeHtml(color)};background:${escapeHtml(tint(color))}"` : '';
  return `<span class="art-mono"${style}>${escapeHtml(initialsOf(label))}</span>`;
}

/**
 * The small icon at the start of a Settings list row. Same resolver as the rest
 * of the page, so an uploaded URL, a shipped file and an emoji all show.
 */
function editorIcon(icon, label) {
  return `<span class="list-art">${iconArt(icon, monogram(label))}</span>`;
}

function iconHtml(icon, label, theme) {
  return iconArt(icon, monogram(label, theme && theme.color));
}

const STATUS_LABEL = {
  available: 'not installed',
  running: 'running',
  partial: 'partly up',
  stopped: 'stopped',
  unhealthy: 'unhealthy',
};

/* --------------------------------------------------------------- routing */

const PAGES = ['home', 'apps', 'logs', 'reports', 'updates', 'settings'];

function show(page) {
  const target = PAGES.includes(page) ? page : 'home';
  $$('.screen').forEach((el) => el.classList.toggle('is-shown', el.id === `screen-${target}`));
  $$('.nav-item').forEach((el) => {
    const active = el.dataset.page === target;
    el.classList.toggle('is-current', active);
    if (active) el.setAttribute('aria-current', 'page');
    else el.removeAttribute('aria-current');
  });
  if (target !== 'home') loadModules();
  // Measured while the page was hidden, every width was zero.
  if (target === 'apps') fitTaglines($('#catalog-grid'));
  if (target === 'home') loadInsights();
  if (target === 'reports' && state.summary) renderReports(state.summary);
  if (target === 'updates') { loadUpdates(); loadPlatform(); }
  if (target === 'settings') { loadBackups(); loadConfig(); loadCatalog(); loadStorage(); loadResets(); }
  if (target === 'settings' || target === 'home') loadBookmarks();
  window.scrollTo({ top: 0, behavior: 'instant' });
}

const currentPage = () => (location.hash || '#home').slice(1).split('?')[0];

window.addEventListener('hashchange', () => show(currentPage()));

document.addEventListener('click', (event) => {
  const link = event.target.closest('[data-page]');
  if (!link) return;
  event.preventDefault();
  location.hash = `#${link.dataset.page}`;
  if (currentPage() === link.dataset.page) show(link.dataset.page);
});

/* ------------------------------------------------------------ home render */

/* --------------------------------------------------------------- the sidebar */

/**
 * The sidebar: a floating panel whose first thing is how the box is — a card
 * that says "All good" or what needs a look, how many apps run, one line
 * naming the exception, and a strip with one cell per installed app, coloured
 * only for the app that is the exception. The pages sit in two labelled
 * groups (Your box, Maintenance) with counts beside Apps and Logs, the current
 * one marked by an accent edge on the panel's margin. The version, the uptime
 * and Log out share the last line.
 *
 * The three meters that used to live here are on Reports, with their history;
 * the sidebar answers "is anything wrong", not "how busy is it".
 */

const LOG_OUT = `<button type="button" class="side-out" id="sign-out">
  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 8l-4 4 4 4M6 12h9"/></svg>
  <span>Log out</span></button>`;

/** The last line of the column, built once; renderSideHero fills in the text. */
function buildSideFoot() {
  const foot = $('#side-foot');
  if (!foot) return;
  foot.innerHTML = `<div class="sh-foot"><span class="sh-v" id="side-foot-v"></span>${LOG_OUT}</div>`;
}

/**
 * The hero. A cell per installed app: red if one of its containers is
 * unhealthy, grey if all are stopped (a choice, not a fault), amber if one is
 * at 80% of its own memory limit — a "limit" as large as the host's memory is
 * Docker saying there is none. Everything else is the same quiet green, so
 * the eye goes to the one that is different.
 */
function renderSideHero(summary) {
  const { health, counts, host, version } = summary;
  const m = summary.metrics || {};
  $('#side-version').textContent = (host && host.name) || 'This box';
  $('#side-foot-v').textContent = [`v${version}`, m.uptime ? `up ${duration(m.uptime)}` : ''].filter(Boolean).join(' · ');
  const hostMem = m.memory && m.memory.total;
  const cells = (state.modules || []).filter((mod) => mod.installed).map((mod) => {
    const cs = mod.containers || [];
    let level = '';
    if (cs.some((c) => c.state === 'unhealthy')) level = 'bad';
    else if (cs.length && cs.every((c) => c.state === 'stopped')) level = 'off';
    else if (cs.some((c) => c.memory && c.memoryLimit && (!hostMem || c.memoryLimit < hostMem * 0.9) && c.memory / c.memoryLimit >= 0.8)) level = 'warn';
    return { title: mod.title || mod.id, level };
  });
  const good = !health || health.level === 'good' || health.level === 'unknown';
  const warn = cells.find((c) => c.level === 'warn');
  const hero = $('#side-hero');
  hero.dataset.level = good ? 'good' : health.level;
  $('#side-hero-k').textContent = good ? 'All good' : 'Needs a look';
  $('#side-hero-big').textContent = counts ? `${counts.installed} app${counts.installed === 1 ? '' : 's'} running` : '';
  $('#side-hero-sub').textContent = !good ? health.title : warn ? `${warn.title} is close to its memory limit` : 'Nothing needs you right now';
  $('#side-hero-cells').innerHTML = cells.map((c) => `<i data-level="${c.level}" title="${escapeHtml(c.title)}"></i>`).join('');
  if (counts) {
    $('#nav-count-apps').textContent = String(counts.installed);
    $('#nav-count-logs').textContent = String(counts.containers);
  }
}

/**
 * The sidebar's text, and the samples the Reports page draws from.
 */
function renderSideMeters(summary) {
  renderSideHero(summary);
  const m = summary.metrics || {};

  const push = (key, value) => {
    if (value == null) return;
    const s = state.box[key];
    s.push(value);
    if (s.length > 180) s.shift();
  };
  push('cpu', m.cpu);
  push('memory', m.memory && m.memory.used);
  push('disk', m.disk && m.disk.used);
  if ($('#screen-reports').classList.contains('is-shown')) renderReports(summary);
}

/* ------------------------------------------------ the Overview, design 4 */

const APP_FAMILIES = [['media', 'Media'], ['data', 'Your data'], ['box', 'This box'], ['links', 'Your links']];
const FAMILY_OF = { media: 'media', photos: 'data', files: 'data', productivity: 'data', passwords: 'data', _custom: 'links' };
function appFamily(tile) { return FAMILY_OF[tile.module.category] || 'box'; }

/** qBittorrent's live rates, from the same reading Right now uses (every 8s). */
function qbitSpeeds() {
  const q = typeof insightsData !== 'undefined' && insightsData ? insightsData.qbittorrent : null;
  if (!q || !q.installed || q.error) return null;
  return `↓ ${rate(q.downSpeed)}  ·  ↑ ${rate(q.upSpeed)}`;
}
function paintQbitTile() {
  const el = document.querySelector('[data-live="qbit"]');
  const s = qbitSpeeds();
  if (!el || !s) return;
  el.textContent = s;
  const q = insightsData.qbittorrent;
  el.classList.toggle('is-moving', (q.downSpeed || 0) + (q.upSpeed || 0) > 0);
}

/** The apps panel's header, built once so typing in the search is never redrawn away. */
const appFilter = { fam: 'all', find: '' };
function ensureAppsHead(tiles) {
  const head = $('#apps-panel .panel-head');
  if (!head) return;
  if (!head.dataset.built) {
    head.dataset.built = '1';
    head.innerHTML = `
      <h2 class="panel-title">Your apps</h2><span class="panel-note mono" id="dock-count"></span>
      <div class="apps-tools">
        <div class="fam-chips" id="fam-chips" role="group" aria-label="Show"></div>
        <label class="app-find"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
          <input id="app-find" type="search" placeholder="Find an app" autocomplete="off" aria-label="Find an app"></label>
        <a class="button is-primary is-small" href="#apps" data-page="apps">+ Add app</a>
      </div>
      <p class="arrange-hint" id="arrange-hint" hidden>Apps move within their group the same way. <button type="button" class="arrange-reset" id="arrange-reset">Apps back to A–Z</button></p>`;
    $('#app-find').addEventListener('input', (e) => { appFilter.find = e.target.value.trim().toLowerCase(); applyAppFilter(); });
    $('#fam-chips').addEventListener('click', (e) => {
      const b = e.target.closest('[data-fam-chip]');
      if (!b) return;
      appFilter.fam = b.dataset.famChip;
      applyAppFilter();
    });
  }
  const counts = { all: tiles.length };
  for (const t of tiles) counts[appFamily(t)] = (counts[appFamily(t)] || 0) + 1;
  $('#fam-chips').innerHTML = [['all', 'All'], ...APP_FAMILIES].filter(([k]) => counts[k])
    .map(([k, label]) => `<button type="button" class="fam-chip" data-fam-chip="${k}" aria-pressed="${appFilter.fam === k}">${label} <i>${counts[k]}</i></button>`).join('');
}
function applyAppFilter() {
  for (const b of document.querySelectorAll('[data-fam-chip]')) b.setAttribute('aria-pressed', String(b.dataset.famChip === appFilter.fam));
  for (const sec of document.querySelectorAll('#dock .fam')) {
    let shown = 0;
    for (const t of sec.querySelectorAll('.ha-app')) {
      const ok = (appFilter.fam === 'all' || t.dataset.fam === appFilter.fam) && (!appFilter.find || t.dataset.name.includes(appFilter.find));
      t.hidden = !ok;
      if (ok) shown += 1;
    }
    sec.hidden = !shown;
  }
}

/** The greeting's answer: how the box is, three numbers, and the weather. */
function renderSayStatus(summary) {
  const say = $('#say');
  if (!say) return;
  if (!renderSayStatus.started) {
    renderSayStatus.started = true;
    loadWeather();
    setInterval(loadWeather, 20 * 60 * 1000);
    setInterval(paintSayTag, 60 * 1000);
  }
  paintSayTag();
}

/**
 * The line under "Welcome to Podhouse": a greeting, the date and the time
 * (the weather has a tile of its own). It used to be the status sentence,
 * which the sidebar's card already
 * says on every page — the same words twice on one screen.
 */
function paintSayTag() {
  const tag = $('.say-tag');
  if (!tag) return;
  const now = new Date();
  const hour = now.getHours();
  const hello = hour < 5 ? 'Good night' : hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : hour < 22 ? 'Good evening' : 'Good night';
  const date = now.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
  // The weather has a tile of its own; the time is what this line adds.
  const time = now.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  tag.textContent = `${hello} · ${date} · ${time}`;
  delete tag.dataset.level;
}

async function loadWeather() {
  const box = $('#wx');
  if (!box) return;
  // Switched off in Customize: nothing is fetched, so nothing leaves the box.
  if (state.prefs && state.prefs.home && state.prefs.home.weather === false) { box.hidden = true; return; }
  try {
    const res = await fetch('api/weather');
    const w = await res.json();
    if (!w.enabled) { box.hidden = true; return; }
    box.hidden = false;
    if (w.error && !w.now) {
      box.innerHTML = `<p class="wx-err">${escapeHtml(w.error)}</p>${WX_EDIT}`;
      return;
    }
    const day = (iso) => new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(new Date(`${iso}T12:00:00`));
    box.innerHTML = `
      <div class="wx-now" title="${escapeHtml(`${w.now.label} · feels ${w.now.feels}° · wind ${w.now.wind} ${w.units === 'f' ? 'mph' : 'km/h'} · humidity ${w.now.humidity}%`)}">
        <span class="wx-ic">${w.now.icon}</span>
        <span><b>${w.now.temp}°</b><small><button type="button" class="wx-place" data-wx-edit title="Change the city">${escapeHtml(w.place)}</button> · ${escapeHtml(w.now.label)}${w.stale ? ' · not updated' : ''}</small></span>
      </div>
      <div class="wx-days">${w.days.slice(1, 4).map((d) => `<div title="${escapeHtml(d.label)}${d.rain != null ? ` · rain ${d.rain}%` : ''}"><span>${escapeHtml(day(d.date))}</span><i>${d.icon}</i><b>${d.max}°</b><small>${d.min}°</small></div>`).join('')}</div>`;
  } catch {
    box.hidden = true;
  }
}

// The forecast's settings, in place of the tile's text: a city picked from
// suggestions that follow the typing (the geocoder only knows exact
// spellings, but it matches from the start of a name), and °C or °F.
const WX_EDIT = '<button type="button" class="wx-set" data-wx-edit>Set city</button>';
const wxPick = { timer: null, places: [], seq: 0 };

function placeLabel(p) {
  if (!p) return '';
  if (typeof p === 'string') return p;
  return [p.name, p.region && p.region !== p.name ? p.region : '', p.country].filter(Boolean).join(', ');
}

function openWeatherSettings() {
  const box = $('#wx');
  const prefs = state.prefs || {};
  const units = prefs.weatherUnits === 'f' ? 'f' : 'c';
  box.innerHTML = `<div class="wx-form">
      <div class="wx-find">
        <input id="wx-city" type="text" maxlength="80" placeholder="Search a city, e.g. Beersheba" value="${escapeHtml(placeLabel(prefs.weatherPlace))}"
          autocomplete="off" aria-label="City for the forecast" aria-controls="wx-list">
        <ul class="wx-list" id="wx-list" role="listbox" hidden></ul>
      </div>
      <div class="wx-units" role="group" aria-label="Temperature in">
        <button type="button" data-wx-units="c" aria-pressed="${units === 'c'}">°C</button>
        <button type="button" data-wx-units="f" aria-pressed="${units === 'f'}">°F</button>
      </div>
      <button type="button" class="button is-small" data-wx-local title="The city of the box's timezone">Use the box's timezone</button>
      <button type="button" class="button is-small" data-wx-cancel>Done</button>
    </div>`;
  const input = $('#wx-city');
  input.focus();
  input.select();
}

async function suggestPlaces(q) {
  const list = $('#wx-list');
  if (!list) return;
  const seq = ++wxPick.seq;
  if (q.trim().length < 2) { list.hidden = true; return; }
  try {
    const res = await fetch(`api/weather/places?q=${encodeURIComponent(q.trim())}`);
    const data = await res.json();
    if (seq !== wxPick.seq) return; // a newer keystroke already asked
    wxPick.places = data.places || [];
    list.innerHTML = wxPick.places.length
      ? wxPick.places.map((p, i) => `<li role="option"><button type="button" data-wx-place="${i}"><b>${escapeHtml(p.name)}</b><span>${escapeHtml([p.region, p.country].filter(Boolean).join(', '))}</span></button></li>`).join('')
      : `<li class="wx-none">${data.error ? escapeHtml(data.error) : 'No place by that name — try fewer letters'}</li>`;
    list.hidden = false;
  } catch {
    list.hidden = true;
  }
}

async function pickPlace(p) {
  await savePrefs({ weatherPlace: p });
  loadWeather();
}

document.addEventListener('input', (event) => {
  if (event.target.id !== 'wx-city') return;
  clearTimeout(wxPick.timer);
  wxPick.timer = setTimeout(() => suggestPlaces(event.target.value), 250);
});
document.addEventListener('keydown', (event) => {
  if (event.target.id !== 'wx-city') return;
  // Enter takes the first suggestion; Escape leaves the settings.
  if (event.key === 'Enter') { event.preventDefault(); if (wxPick.places[0]) pickPlace(wxPick.places[0]); }
  if (event.key === 'Escape') loadWeather();
});
document.addEventListener('click', (event) => {
  if (event.target.closest('[data-wx-edit]')) { openWeatherSettings(); return; }
  const pick = event.target.closest('[data-wx-place]');
  if (pick) { pickPlace(wxPick.places[Number(pick.dataset.wxPlace)]); return; }
  const units = event.target.closest('[data-wx-units]');
  if (units) {
    savePrefs({ weatherUnits: units.dataset.wxUnits });
    for (const b of document.querySelectorAll('[data-wx-units]')) b.setAttribute('aria-pressed', String(b === units));
    return;
  }
  if (event.target.closest('[data-wx-local]')) { pickPlace(''); return; }
  if (event.target.closest('[data-wx-cancel]')) loadWeather();
});

/* ---------------------------------------------------- arranging the tiles */

// Arrange mode: drag a tile with a mouse; on a phone, tap a tile and then tap
// where it goes; from the keyboard, the arrow keys. A tile moves within its
// own group — the groups are what the apps are for, not a place to put them.
// The order is saved in prefs.json, so it is the same on every device.
const arrange = { on: false, held: null };

function setArranging(on) {
  arrange.on = on;
  arrange.held = null;
  $('#apps-panel').classList.toggle('is-arranging', on);
  for (const t of document.querySelectorAll('#dock .ha-app')) { t.draggable = on; t.classList.remove('is-held'); }
  const hint = $('#arrange-hint');
  if (hint) hint.hidden = !on;
}

function saveArrangement() {
  const order = [...document.querySelectorAll('#dock .ha-app')].map((t) => t.dataset.pick);
  savePrefs({ appOrder: order });
}

/** Put `tile` where `target` is, if they share a group; returns whether it moved. */
function moveTile(tile, target) {
  if (!tile || !target || tile === target || tile.parentElement !== target.parentElement) return false;
  const tiles = [...target.parentElement.children];
  target.parentElement.insertBefore(tile, tiles.indexOf(tile) < tiles.indexOf(target) ? target.nextSibling : target);
  return true;
}

document.addEventListener('click', (event) => {
  if (event.target.closest('#arrange-reset')) { savePrefs({ appOrder: [] }); renderLauncher(state.modules); return; }
  if (!arrange.on) return;
  const tile = event.target.closest('#dock .ha-app');
  if (!tile) return;
  // In arrange mode a tap arranges; it never opens the app's sheet.
  event.preventDefault();
  event.stopImmediatePropagation();
  if (!arrange.held) { arrange.held = tile; tile.classList.add('is-held'); return; }
  const held = arrange.held;
  held.classList.remove('is-held');
  arrange.held = null;
  if (held !== tile && moveTile(held, tile)) saveArrangement();
  else if (held !== tile) { arrange.held = tile; tile.classList.add('is-held'); }
}, true);

document.addEventListener('keydown', (event) => {
  if (!arrange.on || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
  const tile = event.target.closest && event.target.closest('#dock .ha-app');
  if (!tile) return;
  event.preventDefault();
  const back = event.key === 'ArrowLeft' || event.key === 'ArrowUp';
  const next = back ? tile.previousElementSibling : tile.nextElementSibling;
  if (next && moveTile(tile, next)) { tile.focus(); saveArrangement(); }
});

document.addEventListener('dragstart', (event) => {
  const tile = arrange.on && event.target.closest && event.target.closest('#dock .ha-app');
  if (!tile) return;
  event.stopPropagation();
  arrange.held = tile;
  tile.classList.add('is-held');
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', tile.dataset.pick);
});
document.addEventListener('dragover', (event) => {
  const target = arrange.on && event.target.closest && event.target.closest('#dock .ha-app');
  if (target && arrange.held && target.parentElement === arrange.held.parentElement) event.preventDefault();
});
document.addEventListener('drop', (event) => {
  const target = arrange.on && event.target.closest && event.target.closest('#dock .ha-app');
  if (!target || !arrange.held) return;
  event.preventDefault();
  if (moveTile(arrange.held, target)) saveArrangement();
});
document.addEventListener('dragend', () => {
  if (arrange.held) arrange.held.classList.remove('is-held');
  arrange.held = null;
});

/* ------------------------------------------------------ the page's tiles */

// The Overview's tiles, their names in the Arrange bar, and their widths out
// of twelve columns before anyone arranges them — the greeting and the
// weather share the first row; the rest are full width. (A Status tile with
// running / memory / disk was here in 0.27.0: Reports has those numbers, and
// the greeting's line already says whether all is well.)
const HOME_WIDGETS = [
  { id: 'welcome', label: 'Welcome', span: 8 },
  { id: 'weather', label: 'Weather', span: 4 },
  { id: 'apps', label: 'Your apps', span: 12 },
  { id: 'links', label: 'Links', span: 12 },
  { id: 'pulse', label: 'Right now', span: 12 },
];
const WIDGET_SPANS = [[3, '¼'], [4, '⅓'], [6, '½'], [8, '⅔'], [12, 'Full']];

/** The saved layout, completed with anything it does not mention (a tile new in this version). */
function homeLayout() {
  const saved = (state.prefs && Array.isArray(state.prefs.homeLayout)) ? state.prefs.homeLayout : [];
  const known = new Map(HOME_WIDGETS.map((w) => [w.id, w]));
  const out = saved.filter((w) => known.has(w.id));
  for (const w of HOME_WIDGETS) if (!out.some((o) => o.id === w.id)) out.push({ id: w.id, span: w.span });
  return out;
}

/** Put the tiles in the saved order, at the saved widths. */
function applyHomeLayout() {
  const grid = $('#home-layout');
  if (!grid) return;
  for (const w of homeLayout()) {
    const el = grid.querySelector(`:scope > [data-widget="${w.id}"]`);
    if (!el) continue;
    el.style.setProperty('--span', w.span);
    grid.appendChild(el); // appending an existing node moves it: DOM order is the order
    const bar = el.querySelector(':scope > .w-bar');
    if (bar) for (const b of bar.querySelectorAll('[data-span]')) b.setAttribute('aria-pressed', String(Number(b.dataset.span) === w.span));
  }
}

function saveHomeLayout() {
  const layout = [...document.querySelectorAll('#home-layout > [data-widget]')].map((el) => ({
    id: el.dataset.widget, span: Number(getComputedStyle(el).getPropertyValue('--span')) || 12,
  }));
  savePrefs({ homeLayout: layout });
}

const pageArrange = { on: false, held: null };

/** Arrange mode for the whole page: a bar on every tile to move it and size it. */
function setPageArranging(on) {
  pageArrange.on = on;
  pageArrange.held = null;
  $('#screen-home').classList.toggle('is-arranging', on);
  const b = $('#page-arrange');
  b.setAttribute('aria-pressed', String(on));
  $('span', b).textContent = on ? 'Done' : 'Arrange';
  for (const el of document.querySelectorAll('#home-layout > [data-widget]')) {
    let bar = el.querySelector(':scope > .w-bar');
    if (on && !bar) {
      const meta = HOME_WIDGETS.find((w) => w.id === el.dataset.widget);
      el.insertAdjacentHTML('afterbegin', `<div class="w-bar" draggable="true" data-bar="${el.dataset.widget}">
        <span class="w-grip" aria-hidden="true">⠿</span><b>${escapeHtml(meta ? meta.label : el.dataset.widget)}</b>
        <span class="w-sizes" role="group" aria-label="Width">${WIDGET_SPANS.map(([n, l]) => `<button type="button" data-span="${n}" aria-pressed="false">${l}</button>`).join('')}</span>
        <button type="button" class="w-move" data-wmove="-1" aria-label="Move earlier">‹</button><button type="button" class="w-move" data-wmove="1" aria-label="Move later">›</button>
      </div>`);
    } else if (!on && bar) bar.remove();
    el.classList.remove('is-held');
  }
  // Hidden tiles (a panel with nothing to show yet, or one switched off in
  // Customize) still show while arranging, so they can be put somewhere.
  if (on) applyHomeLayout();
  setArranging(on);
}

function moveWidget(el, target) {
  if (!el || !target || el === target) return false;
  const all = [...target.parentElement.children];
  target.parentElement.insertBefore(el, all.indexOf(el) < all.indexOf(target) ? target.nextSibling : target);
  return true;
}

document.addEventListener('click', (event) => {
  if (event.target.closest('#page-arrange')) { setPageArranging(!pageArrange.on); return; }
  if (!pageArrange.on) return;
  const size = event.target.closest('.w-bar [data-span]');
  if (size) {
    const el = size.closest('[data-widget]');
    el.style.setProperty('--span', size.dataset.span);
    for (const b of size.parentElement.children) b.setAttribute('aria-pressed', String(b === size));
    saveHomeLayout();
    return;
  }
  const step = event.target.closest('.w-bar [data-wmove]');
  if (step) {
    const el = step.closest('[data-widget]');
    const to = Number(step.dataset.wmove) < 0 ? el.previousElementSibling : el.nextElementSibling;
    if (to && to.matches('[data-widget]') && moveWidget(el, to)) saveHomeLayout();
    return;
  }
  // Tap a tile's bar, then another's: the first goes where the second is.
  const bar = event.target.closest('.w-bar');
  if (!bar) return;
  const el = bar.closest('[data-widget]');
  if (!pageArrange.held) { pageArrange.held = el; el.classList.add('is-held'); return; }
  const held = pageArrange.held;
  held.classList.remove('is-held');
  pageArrange.held = null;
  if (moveWidget(held, el)) saveHomeLayout();
});

document.addEventListener('dragstart', (event) => {
  const bar = pageArrange.on && event.target.closest && event.target.closest('.w-bar');
  if (!bar) return;
  pageArrange.held = bar.closest('[data-widget]');
  pageArrange.held.classList.add('is-held');
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', bar.dataset.bar);
});
document.addEventListener('dragover', (event) => {
  if (!pageArrange.on || !pageArrange.held || !event.target.closest) return;
  if (event.target.closest('#home-layout > [data-widget]')) event.preventDefault();
});
document.addEventListener('drop', (event) => {
  if (!pageArrange.on || !pageArrange.held || !event.target.closest) return;
  const target = event.target.closest('#home-layout > [data-widget]');
  if (!target) return;
  event.preventDefault();
  if (moveWidget(pageArrange.held, target)) saveHomeLayout();
});
document.addEventListener('dragend', () => {
  if (pageArrange.held) pageArrange.held.classList.remove('is-held');
  pageArrange.held = null;
});

/**
 * Clear the layers rebuilds left behind.
 *
 * The only task in the list that acts from here rather than opening a page,
 * because there is nothing to decide: these layers have no tag and no
 * container, so nothing can ever refer to them again.
 */
async function pruneImages(button) {
  const was = button.textContent;
  const result = $('#tools-prune-result');
  button.disabled = true;
  button.textContent = 'Clearing…';
  if (result && button.id === 'tools-prune') result.textContent = '';
  try {
    const res = await fetch('api/prune-images', { method: 'POST' });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
    const message = data.bytes ? `Freed ${bytes(data.bytes)}.` : 'Nothing to clean up.';
    toast(message, 'success');
    if (result && button.id === 'tools-prune') result.textContent = message;
    // The row has nothing left to offer; the next summary confirms it.
    const row = button.closest('.need');
    if (row) row.remove();
    if (!$('#needs').querySelector('.need')) renderNeeds([]);
  } catch (err) {
    if (result && button.id === 'tools-prune') result.textContent = `Could not clean up: ${err.message}`;
    toast(`Could not clear: ${err.message}`, 'error');
  }
  button.disabled = false;
  button.textContent = was;
}

/**
 * The tasks waiting for the person reading the page.
 *
 * The server decides what is on this list; here it becomes rows with a verb.
 * An empty list is the good case and says so in one line rather than showing
 * an empty container — "nothing needs you" is information.
 */
function renderNeeds(items) {
  const box = $('#needs');
  const note = $('#host-state');
  if (note) note.textContent = !items || !items.length ? 'all clear' : `${items.length} thing${items.length === 1 ? '' : 's'}`;
  if (!items || !items.length) {
    box.innerHTML = `<div class="needs-clear">
      <span class="needs-ok" aria-hidden="true"></span>
      <p>Nothing needs you. Every app is running, backups are current and there is room to spare.</p>
    </div>`;
    return;
  }
  box.innerHTML = items.map((n) => {
    const attr = n.action === 'page' ? `data-need-page="${escapeHtml(n.target)}"`
      : n.action === 'logs' ? `data-log-for="${escapeHtml(n.target || '')}"`
        : 'data-need-prune="1"';
    return `<div class="need" data-level="${escapeHtml(n.level)}">
      <span class="need-mark" aria-hidden="true"></span>
      <div class="need-text">
        <b>${escapeHtml(n.title)}</b>
        <span>${escapeHtml(n.detail)}</span>
      </div>
      <button type="button" class="need-go" ${attr}>${escapeHtml(n.verb)}</button>
    </div>`;
  }).join('');
}

/**
 * The bar above every page.
 *
 * Only three things earned a place: which box this is, whether it is well, and
 * whether something is waiting. The first matters because a person with two
 * boxes has two tabs open that otherwise look identical; the other two because
 * the Overview is the only page that used to say them, and a problem does not
 * stop being a problem while you are reading logs.
 */
function renderTopbar(summary) {
  const { health, host } = summary;
  $('#top-host').textContent = host.name || 'this box';
  $('#top-address').textContent = host.address || '';

  // The chip is not on screen while everything is fine.
  //
  // It used to sit here reading "All running" next to a green dot, next to a
  // second green dot reading "connected", above a card that also said all of
  // them were up. Three ways of saying nothing is happening. A bar that says
  // "fine" at every moment is a bar you stop reading, so this one is silent
  // until it is not fine - and then it is the only thing in the row.
  const chip = $('#top-status');
  const well = health.level === 'good' || health.level === 'unknown';
  chip.hidden = well;
  chip.dataset.level = health.level;
  $('#top-status-text').textContent = health.title;
  chip.title = health.sub || '';
}

function renderHealth(summary) {
  const banner = $('#health');
  const { health, counts } = summary;
  banner.dataset.level = health.level;
  // "Everything is running" does not fit a quarter of the row; the short form
  // says the same. Problems keep their own title, which names what is wrong.
  $('#health-title').textContent = health.level === 'good' ? 'All running' : health.title;
  $('#health-text').textContent = health.level === 'good' ? 'nothing needs you right now' : health.sub;
  banner.title = health.sub;

  // A tile that says "nothing needs you" spends a fifth of the row saying
  // nothing, and the top bar says it on every page anyway. So this one shows
  // up only when it has something: a failure, with the reason and the button
  // that starts fixing it — or a box with nothing installed yet.
  banner.hidden = health.level === 'good' && counts.installed > 0;

  $('#stat-apps').textContent = String(counts.installed);
  $('#stat-apps-note').textContent = `installed of ${counts.modules}`;
  $('#stat-containers').textContent = `${counts.running} up`;
  $('#stat-containers-note').textContent = !counts.containers ? 'none yet'
    : counts.running === counts.containers ? 'all of them' : `of ${counts.containers}`;
  // The plate colour comes from the same two numbers the note is written from:
  // all of them up is good, some of them down wants a look, an empty box is
  // neither and stays neutral.
  const containerTile = $('#stat-containers-tile');
  if (containerTile) {
    if (!counts.containers) delete containerTile.dataset.level;
    else containerTile.dataset.level = counts.running === counts.containers ? 'good' : 'warn';
  }

  const action = $('#health-action');
  if (health.names && health.names.length) {
    action.innerHTML = `<button type="button" class="button is-primary is-small" data-log-for="${escapeHtml(health.names[0])}">Read ${escapeHtml(health.names[0])} logs</button>`;
  } else if (summary.counts.installed === 0) {
    action.innerHTML = '<a class="button is-primary is-small" href="#apps" data-page="apps">Choose apps</a>';
  } else {
    action.innerHTML = '';
  }
}

function renderLauncher(modules) {
  const prefs = state.launcherPrefs;
  const hidden = new Set(prefs.hidden);
  const tiles = [];
  for (const mod of modules) {
    if (!mod.installed) continue;
    const open = mod.services.filter((svc) => !svc.internal && svc.url);
    for (const svc of open) {
      const key = tileKey(mod.id, svc.name);
      if (hidden.has(key)) continue;
      const over = prefs.overrides[key] || {};
      tiles.push({
        ...svc, module: mod, friendly_name: over.name || svc.friendly_name, customIcon: over.icon || null,
        // An app with one page is charged for everything it runs — Immich is
        // its server, its ML worker and its database, not just the web half.
        // With several pages each shows only its own container, or the same
        // database would be counted once per tile. `svc.container` is only a
        // name and a state, so the figures come from the module's full list.
        load: appLoad(open.length === 1 ? mod.containers
          : mod.containers.filter((c) => svc.container && c.name === svc.container.name)),
      });
    }
  }
  // Personal links sit in their own group at the end: they are not apps on
  // this box, and mixing them into a category would imply Podhouse manages them.
  for (const item of prefs.custom) {
    tiles.push({
      name: item.id,
      friendly_name: item.name,
      url: item.url,
      customIcon: item.icon || null,
      description: item.url,
      container: null,
      module: { id: item.id, category: '_custom', theme: {} },
    });
  }
  $('#dock-count').textContent = tiles.length ? `${tiles.length}` : '';

  if (!tiles.length) {
    $('#dock').innerHTML = '<p class="empty">No apps yet. '
      + '<a href="#apps" data-page="apps">Open the catalog</a> to add some.</p>';
    // The last app may have been removed with its sheet still open.
    state.picked = null;
    renderDetail(null);
    return;
  }

  // One list, in alphabetical order, with no category headings.
  //
  // Categories cost more than they gave here. Sixteen apps came with eight
  // labels and the space above each of them, which is most of why the column
  // was 800px long — and an index is for FINDING something, which you do by
  // name. Grouping helps when you are browsing a catalog you do not know; the
  // Apps page is that, and this is not.
  const byName = (a, b) => a.friendly_name.localeCompare(b.friendly_name);
  const peak = Math.max(1, ...tiles.map((t) => (t.load && t.load.memory) || 0));

  // The picture replaces the index. Nothing is picked until you click: the
  // picture is the resting state, and the card under it is a question you ask.
  const order = new Map(((state.prefs && state.prefs.appOrder) || []).map((k, i) => [k, i]));
  const at = (t) => (order.has(tileKey(t.module.id, t.name)) ? order.get(tileKey(t.module.id, t.name)) : Infinity);
  const all = tiles.slice().sort((a, b) => (at(a) - at(b)) || byName(a, b));
  $('#apps-panel .split').classList.add('is-picture');
  $('#dock').innerHTML = appTiles(all);
  applyAppFilter();
  if (arrange.on) setArranging(true);
  if (!all.some((t) => tileKey(t.module.id, t.name) === state.picked)) state.picked = null;
  renderDetail(all.find((t) => tileKey(t.module.id, t.name) === state.picked) || null, peak);

}

/**
 * Your apps: one compact tile each, with how it is written under its name
 * ("Up 11h · 201MB"). A click opens the app; the "..." on the tile opens a
 * sheet over the page for the rest — so the page never grows with the app
 * you are looking at. (Until 0.30 the click opened the sheet, and after two
 * weeks of use that was one click too many on the thing done most.) The idea is
 * the one smart-home dashboards use for devices; nothing else is borrowed.
 * Only an exception is coloured: red for unhealthy, amber near its memory
 * limit, grey for stopped. Nothing says "fine" sixteen times.
 *
 * It replaced an index with a tall panel beside it (0.16-0.22), whose raw log
 * was the loudest thing on the Overview. Also tried and turned down on the
 * test boxes: a circuit board, test tubes, TV-style glass tiles, round
 * visionOS buttons, and a phone-style home screen.
 */

/** How full an app is against its own memory limit, 0..1 — or null if it has none. */
function appFill(tile) {
  const load = tile.load;
  if (!load || !load.limit) return null;
  // Docker reports the host's whole memory as the "limit" of a container
  // nobody limited. That is not a limit, and 3% of it says nothing.
  const host = state.summary && state.summary.metrics ? state.summary.metrics.memory.total : null;
  if (host && load.limit >= host * 0.9) return null;
  return Math.min(1, load.memory / load.limit);
}

/** What a tile has to say beyond its name: nothing, unless it is an exception. */
function appMark(tile) {
  const st = tile.container ? tile.container.state : null;
  // Stopped is a choice someone made, not a fault: grey, not red.
  if (st === 'stopped') return 'off';
  if (st === 'unhealthy') return 'bad';
  const fill = appFill(tile);
  return fill != null && fill >= 0.8 ? 'warn' : '';
}

function appArtOf(tile) {
  const color = tile.color || (tile.module.theme && tile.module.theme.color) || null;
  return iconArt(tile.customIcon || tile.icon || (tile.module.theme && tile.module.theme.emoji), monogram(tile.friendly_name, color));
}

function appTitle(tile) {
  const fill = appFill(tile);
  const parts = [tile.friendly_name];
  if (tile.load) parts.push(bytes(tile.load.memory));
  if (fill != null) parts.push(`${Math.round(fill * 100)}% of its limit`);
  if (tile.container) parts.push(tile.container.state);
  return parts.join(' · ');
}

/** The app's own colour, only ever a plain hex — it lands in a style attribute. */
function appColor(tile) {
  const c = String(tile.color || (tile.module.theme && tile.module.theme.color) || '');
  return /^#[0-9a-f]{6}$/i.test(c) ? c : '#64748b';
}

/** The line under a tile's name: how it is, in words. */
function appStateLine(tile) {
  if (tile.module.id === 'qbittorrent') {
    const speeds = qbitSpeeds();
    if (speeds && tile.container && tile.container.state !== 'stopped') return speeds;
  }
  const st = tile.container ? tile.container.state : null;
  if (!tile.container) return 'Link';
  if (st === 'stopped') return 'Stopped';
  if (st === 'unhealthy') return 'Unhealthy';
  if (st === 'starting') return 'Starting…';
  const fill = appFill(tile);
  if (fill != null && fill >= 0.8) return `${bytes(tile.load.memory)} of ${bytes(tile.load.limit)}`;
  const up = (upFor(tile.container.status) || '').replace(/^up /, 'Up ');
  return [up, tile.load ? bytes(tile.load.memory) : ''].filter(Boolean).join(' · ') || st || '';
}

function appTiles(tiles) {
  const items = tiles.map((t) => {
    const key = tileKey(t.module.id, t.name);
    const mark = appMark(t);
    // The tile opens the app, as a real link; a stopped app has nothing to
    // open, so its tile opens the sheet. The sheet is otherwise behind the "...".
    const url = t.url && !(t.container && t.container.state === 'stopped') ? t.url : '';
    const body = `<span class="ha-ic">${appArtOf(t)}</span>
      <span class="ha-txt"><b>${escapeHtml(t.friendly_name)}</b><small${t.module.id === 'qbittorrent' ? ' data-live="qbit"' : ''}>${escapeHtml(appStateLine(t))}</small></span>`;
    return `<div class="ha-app${state.picked === key ? ' is-on' : ''}" data-pick="${escapeHtml(key)}"
      data-level="${mark}" data-fam="${appFamily(t)}" data-name="${escapeHtml(t.friendly_name.toLowerCase())}" style="--app:${appColor(t)}" title="${escapeHtml(appTitle(t))}">
      ${url ? `<a class="ha-open" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${body}</a>` : `<button type="button" class="ha-open">${body}</button>`}
      ${t.container ? `<button type="button" class="ha-more" aria-label="${escapeHtml(t.friendly_name)} details" title="Details"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg></button>` : ''}
    </div>`;
  });
  // Grouped by what the apps are for; the header's chips and search filter
  // these in place, so typing never waits for a redraw.
  const byFam = (k) => items.filter((it) => it.includes(`data-fam="${k}"`));
  ensureAppsHead(tiles);
  return APP_FAMILIES.map(([k, label]) => {
    const list = byFam(k);
    return list.length ? `<section class="fam" data-fam-sec="${k}"><h3 class="fam-h">${label}<i>${list.length}</i></h3><div class="pic pic-tiles">${list.join('')}</div></section>` : '';
  }).join('');
}

/**
 * One app's details, only when asked for, in a sheet over the page: what it
 * is, how it is, and the four things you do to it. The log lives on the Logs
 * page.
 */
function renderDetail(tile) {
  const el = $('#detail');
  if (!el) return;
  el.hidden = !tile;
  // A sheet is fixed to the WINDOW, and a transformed ancestor (the panels
  // animate in with one) would pin it to the panel instead. So it lives on body.
  if (el.parentElement !== document.body) document.body.appendChild(el);
  if (!tile) { el.innerHTML = ''; return; }
  const key = tileKey(tile.module.id, tile.name);
  const st = tile.container ? tile.container.state : null;
  const down = st === 'stopped' || st === 'unhealthy';
  const fill = appFill(tile);
  const name = tile.container ? tile.container.name : null;
  const up = tile.container && !down ? (upFor(tile.container.status) || '').replace(/^up /, '') : '';
  const mem = tile.load ? (fill != null ? `${bytes(tile.load.memory)} of ${bytes(tile.load.limit)}` : bytes(tile.load.memory)) : '';
  const stats = [
    ['State', st || 'link', st === 'unhealthy' ? 'bad' : st === 'stopped' ? 'off' : ''],
    ['Up', up || '—', ''],
    ['Memory', mem || '—', fill != null && fill >= 0.8 ? 'warn' : ''],
  ];
  const links = [];
  if (tile.module.docs) links.push(`<a class="dt-link" href="${escapeHtml(tile.module.docs)}" target="_blank" rel="noopener noreferrer">Docs</a>`);
  if (tile.module.source) links.push(`<a class="dt-link" href="${escapeHtml(tile.module.source)}" target="_blank" rel="noopener noreferrer">Source</a>`);
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', tile.friendly_name);
  el.innerHTML = `
    <div class="dc-head">
      <span class="dt-art" style="--app:${appColor(tile)}">${appArtOf(tile)}</span>
      <div class="dc-title">
        <p class="dt-name">${escapeHtml(tile.friendly_name)}</p>
        <p class="dc-facts">${escapeHtml(tile.description || tile.module.description || '')}</p>
      </div>
      <button type="button" class="dc-x" data-pick="${escapeHtml(key)}" aria-label="Close">
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18"/></svg>
      </button>
    </div>
    <div class="dc-stats">
      ${stats.map(([k, v, level]) => `<div><span>${k}</span><b data-level="${level}">${escapeHtml(v)}</b></div>`).join('')}
    </div>
    <div class="dc-acts">
      <span class="dc-links">${links.join('')}</span>
      ${name ? `<button type="button" class="button is-small" data-log-for="${escapeHtml(name)}">Logs</button>
      <button type="button" class="button is-small" data-container="${escapeHtml(name)}" data-caction="restart">Restart</button>
      <button type="button" class="button is-small${down ? '' : ' is-danger'}" data-container="${escapeHtml(name)}" data-caction="${down ? 'start' : 'stop'}">${down ? 'Start' : 'Stop'}</button>` : ''}
      ${st === 'stopped' ? '' : `<a class="button is-primary is-small" href="${escapeHtml(tile.url)}" target="_blank" rel="noopener noreferrer">Open</a>`}
    </div>`;
  const x = $('.dc-x', el);
  if (x && !el.contains(document.activeElement)) x.focus({ preventScroll: true });
}

// The sheet closes the way sheets do: Escape, or a click outside it.
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !state.picked) return;
  state.picked = null;
  renderLauncher(state.modules);
});

/**
 * A curve through the points, not a run of straight segments.
 *
 * Catmull-Rom converted to cubic beziers: each control point is derived from
 * the neighbours, so the curve passes THROUGH every sample rather than near
 * it. That matters here — a smoothing that misses the points would round a
 * spike away, and a spike is the one thing on this chart worth seeing.
 */
function smoothPath(pts) {
  if (pts.length < 3) return `M ${pts.map((p) => p.map((n) => n.toFixed(1)).join(',')).join(' L ')}`;
  const d = [`M ${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`];
  for (let i = 0; i < pts.length - 1; i += 1) {
    const p0 = pts[i - 1] || pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] || p2;
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    const c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    const c2y = p2[1] - (p3[1] - p1[1]) / 6;
    d.push(`C ${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`);
  }
  return d.join(' ');
}

/** Memory and CPU summed over a set of containers; nulls when none reported. */
function appLoad(containers) {
  const live = (containers || []).filter((c) => c && c.memory != null);
  if (!live.length) return null;
  return {
    memory: live.reduce((sum, c) => sum + c.memory, 0),
    cpu: live.some((c) => c.cpu != null) ? live.reduce((sum, c) => sum + (c.cpu || 0), 0) : null,
    // Only a limit on EVERY container is a limit for the app: one unbounded
    // container means the app as a whole has none.
    limit: live.every((c) => c.memoryLimit) ? live.reduce((sum, c) => sum + c.memoryLimit, 0) : null,
  };
}

/**
 * "Up 3 days" -> "up 3d". Docker's own words, shortened to fit a 190px tile.
 *
 * The string is what `docker ps` prints, and it is not a number: it can be
 * "Up About an hour", "Up 25 minutes (healthy)", "Up Less than a second".
 * Anything this does not recognise returns nothing rather than a guess, and
 * the tile falls back to saying Running.
 */
function upFor(status) {
  const m = /^Up\s+(.+?)(?:\s*\(.*\))?$/.exec(String(status || '').trim());
  if (!m) return null;
  const said = m[1].replace(/^About\s+(an?|one)\s+/i, '1 ').trim();
  if (/^Less than/i.test(said)) return 'up just now';
  const n = /^(\d+)\s+(second|minute|hour|day|week|month|year)s?$/i.exec(said);
  if (!n) return `up ${said.toLowerCase()}`;
  const unit = { second: 's', minute: 'm', hour: 'h', day: 'd', week: 'w', month: 'mo', year: 'y' };
  return `up ${n[1]}${unit[n[2].toLowerCase()]}`;
}

/* ------------------------------------------------- network & maintenance */

/** A hex brand colour as a low-opacity tint, for the icon's backing square. */
function tint(color) {
  const hex = String(color).replace('#', '');
  if (hex.length !== 6) return 'rgba(255,255,255,0.06)';
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.substring(i, i + 2), 16));
  return `rgba(${r},${g},${b},0.12)`;
}

function containerActions(container, on) {
  const id = escapeHtml(container.name);
  if (!on) {
    return `<button type="button" class="button is-small is-primary" data-container="${id}" data-caction="start">Start</button>`;
  }
  // A plain stop, not Docker's pause: pause freezes a process that still holds
  // its ports, which is not what anyone wants from this button.
  return `<button type="button" class="button is-small" data-log-for="${id}">Logs</button>
    <button type="button" class="button is-small" data-container="${id}" data-caction="restart">Restart</button>
    <button type="button" class="button is-small" data-container="${id}" data-caction="stop"
      title="Its data stays; start it again any time">Stop</button>`;
}

/* --------------------------------------------------- the tile action menu */

/** Logs / Restart / Stop / Start on one container, from the Overview list. */
async function runContainerAction(name, action) {
  if (action === 'stop') {
    const ok = await confirmDialog({
      title: `Stop ${name}?`,
      body: 'The container stops. Nothing is deleted, and Start runs it again.',
      confirmLabel: 'Stop',
    });
    if (!ok) return;
  }
  const buttons = $$(`[data-container="${CSS.escape(name)}"]`);
  buttons.forEach((b) => { b.disabled = true; });
  const done = { restart: 'restarted', stop: 'stopped', start: 'started' }[action] || action;
  try {
    const res = await fetch(`api/containers/${encodeURIComponent(name)}/${encodeURIComponent(action)}`, { method: 'POST' });
    const data = await res.json();
    if (!data.ok) toast(`${action} failed: ${data.error}`, 'error', 8000);
    else toast(`${name} ${done}.`, 'success');
  } catch (err) {
    toast(`${action} failed: ${err.message}`, 'error', 8000);
  } finally {
    await loadModules(true);
  }
}

/**
 * The Backups tile at the top of the Overview: when, how many, and where.
 *
 * It used to be half of a Backups panel lower on the page that said the same
 * things at more length; the tile is what is left of it. The detail — next
 * run, the NAS folder — is in its tooltip, and all of it in Settings → Backups.
 */
function renderBackupTile(summary) {
  const b = summary.backups || {};
  let level;
  if (!b.hasKey) level = 'bad';
  else if (!b.latest || Date.now() - b.latest.created > 7 * 86400000) level = 'warn';
  else level = 'good';
  // Recent archives that only exist on this disk are fine until the disk is
  // not; a copy that stopped reaching the NAS is a warning even when the local
  // side looks healthy.
  const copy = b.copy || {};
  const copyFailing = copy.configured && copy.ok === false;
  if (copyFailing && level === 'good') level = 'warn';
  const where = !copy.configured ? 'this box only'
    : copyFailing ? 'NAS copy failing'
      : copy.ok ? 'on the NAS too' : 'NAS copy on the next backup';

  const tile = $('#stat-backup');
  if (!tile) return;
  tile.dataset.level = level;
  $('#stat-backup-value').textContent = !b.hasKey ? 'No key'
    : !b.latest ? 'Never' : `${ago(b.latest.created)} ago`;
  $('#stat-backup-note').textContent = !b.hasKey ? 'backups cannot run'
    : b.count ? `${b.count} archive${b.count === 1 ? '' : 's'} · ${where}`
      : 'no archive yet';
  tile.title = [
    copyFailing ? `Not reaching ${copy.dir}` : copy.ok ? `Copied to ${copy.dir}` : null,
    b.scheduled
      ? (b.nextRun ? `Next automatic run in ${duration(Math.max(0, Math.round((b.nextRun - Date.now()) / 1000)))}` : 'On a schedule')
      : 'No schedule',
  ].filter(Boolean).join(' · ');
}

/** A label over a value, in the Settings fact grids. */
function factHtml(label, value) {
  return `<div class="fact">
      <div class="fact-key">${escapeHtml(label)}</div>
      <div class="fact-val mono">${escapeHtml(value)}</div>
    </div>`;
}

/**
 * Docker events, told as things that happened to APPS.
 *
 * Raw, one update of Immich is six lines: four containers destroyed, four
 * created, four started, in an order nobody can read. All six describe one
 * act. Entries are grouped by app and by a short window, and the group is
 * summarised by what it amounts to — updated, restarted, installed, crashed.
 *
 * The container-level detail is not lost: it is what Live logs and the
 * activity API still hold. This is the overview.
 */
const GROUP_WINDOW_MS = 3 * 60 * 1000;

function groupActivity(entries) {
  const groups = [];
  for (const e of entries) {
    const key = e.module || e.name;
    const last = groups[groups.length - 1];
    if (last && last.key === key && Math.abs(last.time - e.time) < GROUP_WINDOW_MS) {
      last.entries.push(e);
      last.time = Math.max(last.time, e.time);
      continue;
    }
    groups.push({ key, time: e.time, entries: [e] });
  }
  return groups;
}

function groupSummary(group) {
  const actions = group.entries.map((e) => e.action);
  const has = (a) => actions.includes(a);
  const names = new Set(group.entries.map((e) => e.name));
  const many = names.size > 1 ? ` — ${names.size} containers` : '';
  const crash = group.entries.find((e) => e.action === 'die' && e.exitCode);

  if (has('install')) return { text: 'was installed', level: 'info' };
  if (has('remove') || (has('destroy') && !has('create'))) return { text: 'was removed', level: 'info' };
  if (has('update')) return { text: `was updated${many}`, level: 'info' };
  if (crash) {
    return has('start')
      ? { text: `restarted after exiting with code ${crash.exitCode}`, level: 'warn' }
      : { text: `stopped unexpectedly (code ${crash.exitCode})`, level: 'error' };
  }
  if (has('oom')) return { text: 'ran out of memory', level: 'error' };
  if (has('create') && has('start')) return { text: `was recreated${many}`, level: 'info' };
  if (has('start') && has('die')) return { text: `restarted${many}`, level: 'info' };
  if (has('start')) return { text: names.size > 1 ? `started${many}` : 'started', level: 'info' };
  if (has('stop') || has('die')) return { text: 'was stopped', level: 'info' };
  return { text: actionText(group.entries[0]), level: group.entries[0].level };
}

function renderActivity(entries) {
  const list = $('#feed-list');
  if (!entries.length) {
    list.innerHTML = '<li class="empty">Nothing yet. Installs, updates and apps stopping appear here.</li>';
    return;
  }
  const groups = groupActivity(entries).slice(0, 12);
  list.innerHTML = groups.map((g) => {
    const summary = groupSummary(g);
    // state.modules is a LIST, so the module's own title comes from a lookup
    // by id; a container that belongs to no module keeps its own name.
    const mod = state.modules.find((m) => m.id === g.key);
    const title = mod ? mod.title : g.key;
    return `
    <li class="feed-item" data-level="${escapeHtml(summary.level)}">
      <span class="feed-mark" data-action="${escapeHtml(g.entries[0].action)}"></span>
      <span class="feed-who">${escapeHtml(title)}</span>
      <span class="feed-what">${escapeHtml(summary.text)}</span>
      <span class="feed-when">${escapeHtml(ago(g.time))}</span>
    </li>`;
  }).join('');
}

function actionText(entry) {
  if (entry.action === 'die') return entry.exitCode ? `exited with code ${entry.exitCode}` : 'stopped';
  return {
    start: 'started', stop: 'was stopped', restart: 'restarted', create: 'was created',
    destroy: 'was removed', kill: 'was killed', oom: 'ran out of memory',
    pause: 'was paused', unpause: 'was resumed',
    install: 'was installed', update: 'was updated', remove: 'was removed',
  }[entry.action] || entry.action;
}

/* ------------------------------------------------------------- apps page */

// Line glyphs for the category tiles, drawn on a 24-unit grid. A category the
// list does not know gets the generic box rather than nothing.
const CATEGORY_GLYPHS = {
  all: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>',
  installed: '<rect x="3.5" y="3.5" width="17" height="17" rx="4"/><path d="m8 12 2.7 2.7L16.5 9"/>',
  'media-set': '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/><path d="m10.5 7.5 4 2.5-4 2.5z"/>',
  core: '<path d="M12 3 20 7.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5 12 12l8-4.5M12 12v9"/>',
  media: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="m10 9 5 3-5 3z"/>',
  photos: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><circle cx="9" cy="10" r="1.8"/><path d="m21 16-5-5-9 8"/>',
  files: '<path d="M3.5 7a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
  security: '<path d="M12 3 19 6v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z"/><path d="m9 12 2 2 4-4"/>',
  network: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.5 3.5 5.5 3.5 8.5s-1 6-3.5 8.5c-2.5-2.5-3.5-5.5-3.5-8.5s1-6 3.5-8.5z"/>',
  productivity: '<rect x="4" y="4" width="16" height="17" rx="2"/><path d="M8 3v3M16 3v3M4 9h16M8 13h3M8 17h6"/>',
  system: '<rect x="3.5" y="4" width="17" height="12" rx="2"/><path d="M8 20h8M12 16v4M7 12l3-3 2 2 4-4"/>',
  other: '<circle cx="6" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="18" cy="12" r="1.6"/>',
};

function renderCategories() {
  // Only what this box can be offered. A module that others replaced is left
  // out of the list below unless it is installed, so counting it here would
  // promise an app the page never shows.
  const shown = state.modules.filter(offered);
  const used = new Set(shown.map((m) => m.category));
  const tiles = [
    { id: 'all', label: 'All' },
    { id: 'installed', label: 'Installed' },
    // The media apps as one set, installed together (renderMediaSet).
    ...(mediaSetAvailable() ? [{ id: 'media-set', label: 'Home Cinema' }] : []),
    ...state.categories.filter((c) => used.has(c.id)),
  ];
  $('#category-chips').innerHTML = tiles.map((c) => {
    const mods = c.id === 'all'
      ? shown
      : c.id === 'installed'
        ? shown.filter((m) => m.installed)
        : c.id === 'media-set'
          ? mediaSetModules()
          : shown.filter((m) => m.category === c.id);
    const installed = mods.filter((m) => m.installed).length;
    const on = state.category === c.id;
    const count = c.id === 'installed'
      ? `<b>${mods.length} installed</b>`
      : `${mods.length} app${mods.length === 1 ? '' : 's'}${installed ? ` · <b>${installed} on</b>` : ''}`;
    return `<button type="button" class="category-tile${on ? ' is-on' : ''}" data-category="${escapeHtml(c.id)}" aria-pressed="${on}">
      <svg viewBox="0 0 24 24" aria-hidden="true">${CATEGORY_GLYPHS[c.id] || CATEGORY_GLYPHS.core}</svg>
      <span class="category-tile-name">${escapeHtml(c.label)}</span>
      <span class="category-tile-count">${count}</span>
    </button>`;
  }).join('');
}

function matchesQuery(mod, query) {
  if (!query) return true;
  return [mod.title, mod.tagline, mod.description, mod.id, ...mod.services.map((s) => `${s.friendly_name} ${s.name}`)]
    .join(' ').toLowerCase().includes(query);
}

/** "~1.2GB" → bytes, so estimates can be summed and compared to real RAM. */
function parseRam(text) {
  const m = /([\d.]+)\s*(TB|GB|MB|KB)/i.exec(String(text || ''));
  if (!m) return 0;
  const scale = { KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };
  return Number(m[1]) * scale[m[2].toUpperCase()];
}

/**
 * The estimate bar. It sums the `ram` figures the modules declare rather than
 * measuring containers, on purpose: the question it answers is "can this box
 * take the thing I am about to install", and that has to be answerable before
 * anything is running.
 */
function renderStoreStats() {
  const installed = state.modules.filter((m) => m.installed);
  const estimate = installed.reduce((sum, m) => sum + parseRam(m.ram), 0);
  const total = state.summary && state.summary.metrics ? state.summary.metrics.memory.total : null;
  const percent = total ? Math.min(100, Math.round((estimate / total) * 100)) : 0;

  $('#store-summary').textContent =
    `${installed.length} installed · ${state.modules.filter(offered).length} available · ${bytes(estimate)} planned memory`;
  renderMemoryPlan(installed, estimate, total, percent);
}

/**
 * The memory plan: 100 squares, one per percent of the box's memory, filled
 * in the colour of the app that asks for it, largest first. A bar says how
 * full; this also says who. Anything past 100% is reported in the text, since
 * a square cannot be more than full.
 */
function renderMemoryPlan(installed, estimate, total, percent) {
  const grid = $('#memory-grid');
  if (!grid) return;
  const apps = installed
    .map((m) => ({ title: m.title, ram: parseRam(m.ram), color: (m.theme && m.theme.color) || null }))
    .filter((a) => a.ram > 0)
    .sort((a, b) => b.ram - a.ram);

  const cells = [];
  if (total) {
    let used = 0;
    for (const app of apps) {
      // At least one square per app that asks for anything, so a small app
      // is still visible; the rounding is corrected by the running total.
      const want = Math.max(1, Math.round(((used + app.ram) / total) * 100) - cells.length);
      for (let i = 0; i < want && cells.length < 100; i += 1) cells.push(app);
      used += app.ram;
    }
  }
  const plan = $('#memory-plan');
  const lv = level(percent);
  if (lv) plan.dataset.level = lv;
  else delete plan.dataset.level;

  grid.innerHTML = Array.from({ length: 100 }, (_, i) => {
    const app = cells[i];
    if (!app) return '<i></i>';
    const style = app.color ? ` style="background:${escapeHtml(app.color)}"` : '';
    return `<i class="is-used"${style} title="${escapeHtml(app.title)} · ${escapeHtml(bytes(app.ram))}"></i>`;
  }).join('');

  $('#memory-figure').textContent = total ? `${percent}%` : bytes(estimate);
  $('#memory-sub').textContent = total
    ? `${bytes(estimate)} of ${bytes(total)}${estimate > total ? ' — more than the box has' : ''}`
    : 'The box has not reported its memory yet';
  $('#memory-legend').innerHTML = apps.slice(0, 4).map((a) => `
    <li><span class="swatch"${a.color ? ` style="background:${escapeHtml(a.color)}"` : ''}></span>${escapeHtml(a.title)}<b>${escapeHtml(bytes(a.ram))}</b></li>`).join('')
    + (apps.length > 4 ? `<li class="is-more">and ${apps.length - 4} more</li>` : '');
}

const SORTS = {
  name: (a, b) => a.title.localeCompare(b.title),
  category: (a, b) => {
    const order = state.categories.map((category) => category.id);
    const rank = (id) => {
      const index = order.indexOf(id);
      return index < 0 ? Number.MAX_SAFE_INTEGER : index;
    };
    return (rank(a.category) - rank(b.category)) || a.title.localeCompare(b.title);
  },
  status: (a, b) => (Number(b.installed) - Number(a.installed)) || a.title.localeCompare(b.title),
};

/** The card's one button, in whichever state the module is actually in. */
/**
 * The Media Stack became six modules in 0.10.9. A box that already runs it
 * keeps it, and the six cannot go in beside it (same container names); a box
 * that does not is not offered the old one at all. Same rule as the server's
 * installBlocker() in lib/modules.js, which is the one that actually refuses.
 */
function offered(m) {
  return !(m.replaced_by && m.replaced_by.length && !m.installed);
}

/** The installed module this one cannot run beside, or null. */
function blockedBy(m) {
  if (m.installed || !m.conflicts || !m.conflicts.length) return null;
  return state.modules.find((o) => m.conflicts.includes(o.id) && o.installed) || null;
}

function appActionButton(mod) {
  const id = escapeHtml(mod.id);
  if (state.busy.has(mod.id)) {
    return '<span class="module-toggle is-busy" aria-live="polite"><span class="spinner"></span>working</span>';
  }
  if (mod.required) {
    return '<span class="module-toggle is-locked" title="The rest of Podhouse depends on it">Base system</span>';
  }
  const holder = blockedBy(mod);
  if (holder) {
    return `<span class="module-toggle is-locked" title="Already running on this box as part of ${escapeHtml(holder.title)}">In ${escapeHtml(holder.title)}</span>`;
  }
  // Chosen but not applied yet. Clicking again takes the choice back.
  if (state.pending.has(mod.id)) {
    const install = state.pending.get(mod.id);
    return `<button type="button" class="module-toggle ${install ? 'is-queued-add' : 'is-queued-remove'}"
      data-queue="${id}" title="Not applied yet — click to take it back">${install ? 'Will install' : 'Will remove'}</button>`;
  }
  if (!mod.installed) {
    return `<button type="button" class="module-toggle" data-queue="${id}">Add</button>`;
  }
  // Shows "Installed"; on hover or focus it offers removal instead.
  return `<button type="button" class="module-toggle is-installed" data-queue="${id}"
    title="Click to choose removal. Settings and data are kept unless you say otherwise."><span class="when-idle">Installed</span><span class="when-hover">Remove</span></button>`;
}

/**
 * The status line under the name on an installed card. Counts, not just a
 * word: "2/6 running" is the difference between a module that is fine and one
 * that is half up, and the single dot cannot say which.
 */
function cardStatusLabel(m) {
  const { total = 0, running = 0, unhealthy = 0 } = m.counts || {};
  if (unhealthy) return unhealthy === 1 ? '1 service unhealthy' : `${unhealthy} services unhealthy`;
  if (m.status === 'running') return 'Running';
  if (m.status === 'stopped') return 'Stopped';
  return `${running}/${total} running`;
}

/**
 * What a module actually runs, listed on its card.
 *
 * A module is often several containers — the media stack is six, on six
 * ports — and the card should say so. A running service with a web page is a
 * link; one that is not running shows its port instead.
 */
function renderIncludedServices(m) {
  if (!m.services || !m.services.length) return '';
  const rows = m.services.map((svc) => {
    // A container with a healthcheck reports 'healthy' rather than 'running',
    // so "up" means anything but stopped or unhealthy.
    const st = svc.container && svc.container.state;
    const live = !!st && st !== 'stopped' && st !== 'unhealthy';
    const end = m.installed && svc.url && live
      ? `<a href="${escapeHtml(svc.url)}" target="_blank" rel="noopener noreferrer" class="button is-small module-app-open"
           title="Open ${escapeHtml(svc.friendly_name)}">Open</a>`
      : (svc.port ? `<span class="module-app-port mono">:${escapeHtml(String(svc.port))}</span>` : '');
    const art = iconArt(svc.icon || (m.theme && m.theme.emoji), monogram(svc.friendly_name));
    return `<li class="module-app"${svc.description ? ` title="${escapeHtml(svc.description)}"` : ''}>
      <span class="module-app-art">${art}</span>
      <span class="module-app-name">${escapeHtml(svc.friendly_name)}</span>
      ${m.installed ? `<span class="dot ${live ? 'is-on' : 'is-off'}"></span>` : ''}${end}
    </li>`;
  }).join('');
  return `<ul class="module-apps" aria-label="Runs">${rows}</ul>`;
}

/** The setup notes a module declares in `tips:`, folded until asked for. */
function renderTips(m) {
  if (!m.tips || !m.tips.length) return '';
  const count = m.tips.length === 1 ? '1 setup note' : `${m.tips.length} setup notes`;
  return `<details class="module-notes" data-notes="${escapeHtml(m.id)}"${state.openNotes.has(m.id) ? ' open' : ''}>
    <summary>${count}</summary>
    <ul>${m.tips.map((t) => `<li>${escapeHtml(t)}</li>`).join('')}</ul>
  </details>`;
}

/**
 * A tagline longer than its card runs sideways instead of being cut off.
 *
 * The projects' own one-liners are longer than the ones written for these
 * cards, and "…" hides exactly the half that says what the app does. Only a
 * line that really overflows moves, and only while the card is hovered or
 * focused — sixty cards scrolling at once would be a page nobody can read. The
 * distance is measured, not guessed, so it stops at the last word.
 */
function fitTaglines(root) {
  if (!root) return;
  requestAnimationFrame(() => {
    for (const line of root.querySelectorAll('.module-tagline')) {
      const text = line.firstElementChild;
      // Zero wide means not laid out (a hidden page): measuring now would
      // flag every line as too long. show('apps') measures again.
      if (!text || !line.clientWidth) continue;
      const over = text.scrollWidth - line.clientWidth;
      line.classList.toggle('is-long', over > 4);
      line.style.setProperty('--run', `${-Math.ceil(over)}px`);
      // Slow enough to read: about 40px a second, and never under 3s.
      line.style.setProperty('--run-time', `${Math.max(3, over / 40).toFixed(1)}s`);
    }
  });
}
window.addEventListener('resize', () => fitTaglines($('#catalog-grid')));

/* ------------------------------------------- "Home Cinema" */

/**
 * The media apps as one set, laid out as the path a request takes: asked for
 * in Seerr, tracked by Radarr/Sonarr, searched by Prowlarr, downloaded by
 * qBittorrent, watched in Jellyfin. Installing goes through the ordinary
 * queue below, so the review dialog and the progress log are the same ones;
 * what this adds is the "connecting" step after it, read from the server's
 * media wiring (lib/media-wire.js).

 *
 * FlareSolverr is not in the set: it only helps once an indexer sits behind
 * Cloudflare, so it stays an ordinary app in the library below.
 */
const MEDIA_SET = [
  { step: 'Ask', apps: [['seerr', 'Requests from home']] },
  { step: 'Keep track', apps: [['radarr', 'Films'], ['sonarr', 'Series']] },
  { step: 'Search', apps: [['prowlarr', 'Your indexers']] },
  { step: 'Download', apps: [['qbittorrent', 'Downloads']] },
  { step: 'Watch', apps: [['jellyfin', 'On every screen']] },
];
const MEDIA_EXTRAS = [['bazarr', 'Subtitles — Hebrew, then English']];
const MEDIA_SET_IDS = [...MEDIA_SET.flatMap((s) => s.apps), ...MEDIA_EXTRAS].map(([id]) => id);
const mediaSetOff = new Set();

function mediaSetModules() {
  const byId = new Map(state.modules.map((m) => [m.id, m]));
  return MEDIA_SET_IDS.map((id) => byId.get(id)).filter(Boolean);
}

/** All of the set's apps exist here, and the old all-in-one Media Stack is not installed. */
function mediaSetAvailable() {
  const legacy = state.modules.find((m) => m.id === 'media' && m.installed);
  return !legacy && mediaSetModules().length === MEDIA_SET_IDS.length;
}

function renderMediaSet() {
  const box = $('#media-set');
  if (!box) return;
  const mods = mediaSetModules();
  const show = mediaSetAvailable() && !state.appQuery.trim() && state.category === 'media-set';
  box.hidden = !show;
  if (!show) return;

  const byId = new Map(mods.map((m) => [m.id, m]));
  const chosen = mods.filter((m) => !m.installed && !mediaSetOff.has(m.id));
  const have = mods.filter((m) => m.installed);
  const ram = [...chosen, ...have].reduce((sum, m) => sum + parseRam(m.ram), 0);
  const total = state.summary && state.summary.metrics ? state.summary.metrics.memory.total : null;

  const tile = ([id, role]) => {
    const m = byId.get(id);
    const cls = m.installed ? 'is-have' : (mediaSetOff.has(id) ? 'is-off' : 'is-on');
    return `<button type="button" class="ms-app ${cls}" data-ms-app="${escapeHtml(id)}"${m.installed ? ' aria-disabled="true"' : ` aria-pressed="${cls === 'is-on'}"`}>
      <span class="ms-art">${iconHtml(m.icon, m.title, m.theme)}</span>
      <span><span class="ms-n">${escapeHtml(m.title)}</span><br><span class="ms-r">${escapeHtml(role)}</span></span>
      <span class="ms-ck"></span>
    </button>`;
  };

  const all = have.length === mods.length;
  const action = all
    ? '<button type="button" class="button" id="ms-connections">Show connections</button>'
    : `<button type="button" class="button is-primary" id="ms-go"${chosen.length ? '' : ' disabled'}>Install ${chosen.length} app${chosen.length === 1 ? '' : 's'}</button>`;
  const haveNote = have.length && !all
    ? ` <b>${escapeHtml(have.map((m) => m.title).join(', '))} ${have.length === 1 ? 'is' : 'are'} already installed</b> — connected, not reinstalled.`
    : '';

  box.innerHTML = `
    <div class="ms-head">
      <div>
        <div class="ms-kicker">A ready-made set</div>
        <div class="ms-title">Home Cinema</div>
        <p class="ms-sub">Ask for a film on your phone and it turns up on the TV. Podhouse installs these apps together and connects them to each other — you don't copy a single key between them.</p>
      </div>
      <div class="ms-total"><b>${escapeHtml(bytes(ram))}</b><span>${chosen.length + have.length} apps${total ? ` · of ${escapeHtml(bytes(total))} on this box` : ''}</span></div>
    </div>
    <div class="ms-flow">
      ${MEDIA_SET.map((s, i) => `<div class="ms-step"><div class="ms-step-label">${i + 1} · ${escapeHtml(s.step)}</div>${s.apps.map(tile).join('')}</div>`).join('')}
    </div>
    <div class="ms-extras"><div class="ms-step-label">Alongside</div>${MEDIA_EXTRAS.map(tile).join('')}</div>
    <div class="ms-foot">
      <p class="ms-note">${all ? 'All installed and connected.' : 'Click an app to leave it out.'}${haveNote} Indexers and subtitle providers are not chosen for you.</p>
      ${action}
    </div>`;
}

/**
 * The set's own window, from the first install to "ready": a row per app as
 * it installs (compose's output folded under Details), then each connection
 * as the server makes it, then what is left to the user. The ordinary
 * progress dialog is a log; this is the step-by-step the card promises.
 */
function mediaDialog() {
  const layer = document.createElement('div');
  layer.className = 'dialog-layer';
  layer.innerHTML = `
    <div class="dialog is-wide" role="dialog" aria-modal="true" aria-labelledby="ms-dlg-title">
      <h3 class="dialog-title" id="ms-dlg-title">Home Cinema</h3>
      <div class="dialog-body is-markup" id="ms-dlg-body"><p class="ms-sub">Asking the apps…</p></div>
      <details class="ms-details" id="ms-dlg-details" hidden>
        <summary>Details</summary>
        <div id="ms-dlg-steps" hidden></div>
        <pre class="stream" id="ms-dlg-log" tabindex="0"></pre>
      </details>
      <div class="dialog-actions" id="ms-dlg-actions">
        <button type="button" class="button" data-ms-close>Close</button>
      </div>
    </div>`;
  document.body.appendChild(layer);
  // Closing only hides the window: the installs and the connecting go on.
  layer.addEventListener('click', (e) => { if (e.target.closest('[data-ms-close]')) layer.remove(); });
  return layer;
}

async function installMediaSet() {
  const ids = mediaSetModules().filter((m) => !m.installed && !mediaSetOff.has(m.id)).map((m) => m.id);
  if (!ids.length) return;
  // The same review as any batch: what will run, which ports, how much.
  if (!(await installDisclosure(ids, []))) return;

  const layer = mediaDialog();
  const body = layer.querySelector('#ms-dlg-body');
  const details = layer.querySelector('#ms-dlg-details');
  details.hidden = false;
  const byId = new Map(state.modules.map((m) => [m.id, m]));
  const rows = ids.map((id) => ({ id, st: 'waiting' }));
  const mark = { waiting: '<span class="muted">·</span>', busy: '<span class="ms-spin" aria-label="installing"></span>', done: '<span class="ms-ok">✓</span>', failed: '<span class="ms-bad">!</span>' };
  const word = { waiting: 'waiting', busy: 'installing…', done: 'installed', failed: 'failed' };
  const draw = () => {
    const n = rows.filter((r) => r.st === 'done').length;
    body.innerHTML = `<p class="ms-sub">Installing ${rows.length} app${rows.length === 1 ? '' : 's'}, one after another — ${n} of ${rows.length} done.</p>
      <div class="ms-phase"><span class="is-now">Install</span><span>Connect</span><span>Ready</span></div>
      <ul class="ms-links">${rows.map((r) => {
        const m = byId.get(r.id);
        return `<li>${mark[r.st]}<span class="ms-pair"><span class="ms-art">${iconHtml(m.icon, m.title, m.theme)}</span></span>
          <span class="ms-what">${escapeHtml(m.title)}</span>
          <span class="ms-st${r.st === 'done' ? ' ms-ok' : ''}${r.st === 'failed' ? ' ms-bad' : ''}">${word[r.st]}</span></li>`;
      }).join('')}</ul>
      <p class="ms-note" style="margin-top:0.75rem">The first install of each app downloads it, which can take a few minutes. It carries on on the server if you close this.</p>`;
  };
  draw();

  // runActionStreamed writes through the shared progress handle; point it at
  // this window's folded log instead of opening the plain progress dialog.
  progress = { overlay: layer, log: layer.querySelector('#ms-dlg-log'), steps: layer.querySelector('#ms-dlg-steps'), stuck: false };
  let ok = true;
  for (const r of rows) {
    r.st = 'busy';
    draw();
    r.st = (await runActionStreamed(r.id, 'install')) ? 'done' : 'failed';
    if (r.st === 'failed') ok = false;
    draw();
  }
  progress = null;
  loadModules(true);

  if (!ok) {
    const failed = rows.filter((r) => r.st === 'failed').map((r) => byId.get(r.id).title);
    body.insertAdjacentHTML('afterbegin', `<p class="ms-sub ms-bad">${escapeHtml(failed.join(', '))} did not install. Details below says why; the others carry on.</p>`);
    details.open = true;
  }
  details.open = !ok;
  openMediaConnect(layer);
}

/**
 * The step after installing: each link the server makes, as it is made.
 * Polls /api/media/wiring, which also nudges the next pass, until every link
 * is done, then says what is still the user's to choose. Opened on its own by
 * "Show connections", or carrying on in the install window.
 */
function openMediaConnect(layer = mediaDialog()) {
  let timer = null;
  const close = () => { clearTimeout(timer); layer.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  layer.addEventListener('click', (e) => { if (e.target.closest('[data-ms-close]')) close(); });

  const byIdNow = () => new Map(state.modules.map((m) => [m.id, m]));
  let byId = byIdNow();
  const art = (id) => {
    const m = byId.get(id);
    return m ? `<span class="ms-art">${iconHtml(m.icon, m.title, m.theme)}</span>` : '';
  };
  const pair = (needs) => needs.map(art).join('<span class="muted">→</span>');

  const render = (links) => {
    byId = byIdNow();
    const body = layer.querySelector('#ms-dlg-body');
    const left = links.filter((l) => l.state === 'waiting');
    const stuck = links.filter((l) => l.state === 'stuck');
    if (!links.length) {
      body.innerHTML = '<p class="ms-sub">None of the media apps are running yet.</p>';
      return false;
    }
    const mark = { done: '<span class="ms-ok">✓</span>', stuck: '<span class="ms-bad">!</span>', waiting: '<span class="ms-spin" aria-label="waiting"></span>' };
    const word = { done: 'done', stuck: 'needs you', waiting: 'waiting…' };
    const list = `<ul class="ms-links">${links.map((l) => `<li>
        ${mark[l.state] || mark.waiting}
        <span class="ms-pair">${pair(l.needs)}</span>
        <span class="ms-what">${escapeHtml(l.label)}${l.state === 'stuck' && l.note ? `<br><span class="ms-why">${escapeHtml(l.note)}</span>` : ''}</span>
        <span class="ms-st${l.state === 'done' ? ' ms-ok' : ''}${l.state === 'stuck' ? ' ms-bad' : ''}"${l.note ? ` title="${escapeHtml(l.note)}"` : ''}>${word[l.state] || word.waiting}</span>
      </li>`).join('')}</ul>`;

    if (stuck.length && !left.length) {
      body.innerHTML = `<p class="ms-sub">${links.length - stuck.length} of ${links.length} connections made. ${stuck.length === 1 ? 'One needs' : `${stuck.length} need`} you — the reason is under ${stuck.length === 1 ? 'it' : 'each'}.</p>
        <div class="ms-phase"><span class="is-done">✓ Install</span><span class="is-now">Connect</span><span>Ready</span></div>
        ${list}
        <p class="ms-note" style="margin-top:0.75rem">Fix it and this carries on by itself: Podhouse keeps trying every few minutes.</p>`;
      timer = setTimeout(poll, 15000);
      return true;
    }
    if (left.length) {
      body.innerHTML = `<p class="ms-sub">The apps are in. Now they are being introduced to each other — ${links.length - left.length} of ${links.length} done.</p>
        <div class="ms-phase"><span class="is-done">✓ Install</span><span class="is-now">Connect</span><span>Ready</span></div>
        ${list}
        <p class="ms-note" style="margin-top:0.75rem">The first time takes a few minutes: each app has to start before it can be connected. You can close this — it carries on.</p>`;
      return false;
    }

    const open = (id, label, primary) => {
      const url = appUrl(id);
      return url ? `<a class="button is-small${primary ? ' is-primary' : ''}" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>` : '';
    };
    const yours = [];
    if (byId.get('prowlarr') && byId.get('prowlarr').installed) {
      yours.push(`<div>${art('prowlarr')}<p><b>Add an indexer in Prowlarr</b>Until you do, requests wait. Whatever you add reaches Radarr and Sonarr by itself.</p>${open('prowlarr', 'Open Prowlarr', true)}</div>`);
    }
    if (byId.get('bazarr') && byId.get('bazarr').installed) {
      yours.push(`<div>${art('bazarr')}<p><b>Pick a subtitle provider in Bazarr</b>Hebrew first, English while there is none — it only needs to know where to look.</p>${open('bazarr', 'Open Bazarr')}</div>`);
    }
    const jf = byId.get('jellyfin') && byId.get('jellyfin').installed;
    body.innerHTML = `<p class="ms-sub">All ${links.length} connections made.${yours.length ? ' What is left is yours to choose, on purpose: Podhouse does not pick where content comes from.' : ''}</p>
      <div class="ms-phase"><span class="is-done">✓ Install</span><span class="is-done">✓ Connect</span><span class="is-now">Ready</span></div>
      ${yours.length ? `<div class="ms-yours">${yours.join('')}</div>` : ''}
      ${jf ? '<p class="ms-login">Sign in to Jellyfin and Seerr with the Jellyfin admin account — Settings › Passwords has it. Everyone else at home gets their own Jellyfin account.</p>' : ''}`;
    // Ready: the install log has said what it had to.
    const details = layer.querySelector('#ms-dlg-details');
    if (details && !details.open) details.hidden = true;
    const actions = layer.querySelector('#ms-dlg-actions');
    const seerr = appUrl('seerr');
    actions.innerHTML = `<button type="button" class="button" data-ms-close>Close</button>${seerr ? `<a class="button is-primary" href="${escapeHtml(seerr)}" target="_blank" rel="noopener noreferrer">Open Seerr</a>` : ''}`;
    return true;
  };

  const poll = async () => {
    if (!layer.isConnected) return;
    try {
      const res = await fetch('api/media/wiring');
      if (res.ok && render((await res.json()).links || [])) return;
    } catch { /* the next poll tries again */ }
    timer = setTimeout(poll, 3000);
  };
  poll();
}

function renderApps() {
  renderMediaSet();
  const query = state.appQuery.trim().toLowerCase();
  const list = state.modules
    .filter(offered)
    .filter((m) => state.category === 'all'
      || (state.category === 'installed' ? m.installed
        : state.category === 'media-set' ? MEDIA_SET_IDS.includes(m.id)
          : m.category === state.category))
    .filter((m) => matchesQuery(m, query))
    .sort(SORTS[state.appSort] || SORTS.name);

  $('#catalog-grid').innerHTML = list.map((m) => {
    const art = iconArt(m.icon || (m.theme && m.theme.emoji), monogram(m.title, m.theme && m.theme.color));
    const queued = state.pending.has(m.id)
      ? (state.pending.get(m.id) ? ' is-queued-add' : ' is-queued-remove') : '';
    // Two columns: a rail with everything you glance at (icon, state, memory,
    // category, the button), and the reading on the right.
    return `<article class="module-card${m.installed ? ' is-installed' : ''}${queued}">
      <div class="module-rail">
        <span class="module-art" data-module="${escapeHtml(m.id)}" role="button" tabindex="0"
              title="Details for ${escapeHtml(m.title)}">${art}</span>
        ${m.installed
          ? `<span class="module-state" data-status="${escapeHtml(m.status)}"><span class="dot ${m.status === 'running' ? 'is-on' : 'is-off'}"></span>${escapeHtml(cardStatusLabel(m))}</span>`
          : '<span class="module-state is-idle">Not installed</span>'}
        ${m.ram ? `<span class="module-fact"><span>Memory</span>${escapeHtml(m.ram)}</span>` : ''}
        <span class="badge">${escapeHtml(m.category)}</span>
        ${m.required ? '<span class="badge badge-core">base system</span>' : ''}
        ${appActionButton(m)}
      </div>
      <div class="module-body">
        <h3 class="module-title" data-module="${escapeHtml(m.id)}" role="button" tabindex="0">${escapeHtml(m.title)}</h3>
        ${m.tagline ? `<p class="module-tagline" title="${escapeHtml(m.tagline)}"><span>${escapeHtml(m.tagline)}</span></p>` : ''}
        <p class="module-text">${escapeHtml(m.description)}</p>
        ${m.source ? `<p class="module-credit">From <a href="${escapeHtml(m.source)}" target="_blank" rel="noopener noreferrer">${escapeHtml(m.source.replace(/^https:\/\/(www\.)?github\.com\//, ''))} ↗</a>${m.license ? ` · ${escapeHtml(m.license)}` : ''}</p>` : ''}
        ${renderIncludedServices(m)}
        ${renderTips(m)}
      </div>
    </article>`;
  }).join('') || '<p class="empty">No app matches that.</p>';
  fitTaglines($('#catalog-grid'));

  renderStoreStats();

  // `state.unclaimed` is still read — it is how the Logs page knows about the
  // containers Podhouse did not create. It just no longer has a panel of its
  // own on this page; see index.html.
}

/* ------------------------------------------------------------- logs page */

// Split and rejoin on a real newline without an escape sequence in the
// source, so the character survives every tool that rewrites this file.
const NL = String.fromCharCode(10);
let logText = '';
let logTz = null;

async function loadLogs(name) {
  const picker = $('#log-picker');
  if (name) picker.value = name;
  if (!picker.value) return;
  const view = $('#log-view');
  view.textContent = 'Loading…';
  try {
    const res = await fetch(`api/logs?name=${encodeURIComponent(picker.value)}&tail=${encodeURIComponent($('#log-tail').value)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    logText = data.text.trim() || '(no output)';
    logTz = data.timezone || null;
    renderLogs();
  } catch (err) {
    logText = '';
    view.textContent = `Could not read logs: ${err.message}`;
  }
}

/**
 * Filtering keeps only matching lines and highlights the match. Done here
 * rather than server-side so changing the filter is instant and does not
 * re-read the container.
 */
/**
 * One row per physical line — the only way that leaves every log's own shape
 * alone.
 *
 * 0.4.12 folded lines that did not look like the start of an entry into the
 * entry above. It fixed Uptime Kuma's multi-line ping reports and destroyed
 * everything drawn in lines: the linuxserver.io banner every LSIO image prints
 * on boot is ASCII art, none of its lines look like an entry, and it was
 * smeared into one row of box-drawing characters glued to
 * "[migrations] no migrations found". A picture is only a picture as lines.
 *
 * What makes a multi-line message readable instead is the Docker timestamp,
 * now requested on every line: a fragment of a ping report gets the same
 * prefix as a real entry, so it reads as a row, not as debris. It is drawn
 * dimmed, because the app usually prints a timestamp of its own and two at
 * full strength are noise.
 */
const DOCKER_TS = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) /;

/**
 * Docker's timestamp is UTC, always — the API has no other mode, and a
 * container's TZ does not touch it. Left as-is it sits beside the app's own
 * "+03:00" stamp three hours apart, which reads as two clocks disagreeing.
 *
 * Converted here, in the box's timezone — the one Podhouse runs with, sent
 * alongside the logs — not the browser's: a phone abroad should still show
 * the same wall-clock time the apps printed. The exact UTC instant stays on
 * the element as a tooltip.
 *
 * One formatter per zone, built once. An unknown zone makes Intl throw a
 * RangeError, and a missing one means the logs arrived without it; both fall
 * back to the raw stamp rather than silently showing some other zone.
 */
const LOG_TS_FORMATS = new Map();

function logTimeFormat(zone) {
  if (!zone) return null;
  if (LOG_TS_FORMATS.has(zone)) return LOG_TS_FORMATS.get(zone);
  let fmt = null;
  try {
    fmt = new Intl.DateTimeFormat('sv-SE', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    fmt = null;
  }
  LOG_TS_FORMATS.set(zone, fmt);
  return fmt;
}

function logTimestamp(utc) {
  const fmt = logTimeFormat(logTz);
  const when = new Date(utc);
  if (!fmt || Number.isNaN(when.getTime())) return utc;
  return fmt.format(when);
}

/**
 * Logs are drawn as a story: lines grouped where time passes, each group
 * read as one event, and repeats of the same event folded together. The
 * alternative that was compared against it — the same groups drawn in full,
 * one after another — was faithful to the clock and useless on a Sonarr that
 * logs the same RSS sync every fifteen minutes: forty-nine identical blocks.
 */

/** Lines closer together than this are one moment. */
const LOG_GAP_MS = 2 * 60 * 1000;

/**
 * The level an app printed, or 'info'.
 *
 * Read ONLY from where apps put it — the first few dozen characters, as a
 * bracketed or delimited token, or `level=` — and never from the message.
 * "RSS Sync Completed. 0 errors" is not an error, and a log view that paints
 * it red teaches people to ignore red. An app that prints no level at all is
 * info, which is the honest reading of silence.
 */
const LOG_LEVEL_TOKEN = /(?:^|[\s[|(<])(trace|debug|dbug|dbg|info|inf|notice|warn|warning|wrn|error|err|eror|fatal|crit|critical|panic)(?=[\]|):>\s]|$)/i;
const LOG_LEVEL_KV = /\blevel=["']?(\w+)/i;

function logLevel(body) {
  const head = body.replace(APP_STAMP, '').slice(0, 64);
  const kv = LOG_LEVEL_KV.exec(body);
  const word = ((kv && kv[1]) || (LOG_LEVEL_TOKEN.exec(head) || [])[1] || '').toLowerCase();
  if (/^(error|err|eror|fatal|crit|critical|panic)$/.test(word)) return 'err';
  if (/^(warn|warning|wrn)$/.test(word)) return 'warn';
  if (/^(trace|debug|dbug|dbg)$/.test(word)) return 'dbg';
  return 'info';
}

/** The app's own leading timestamp — the Docker one already says when. */
const APP_STAMP = /^\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\]?\s*/;
/** `[Info] ` and friends, at the start. Kept for anything but info. */
const LEAD_LEVEL = /^\[(trace|debug|dbg|info|inf|notice|warn|warning|wrn|error|err|fatal|crit|critical)\]\s*/i;
/** `DownloadDecisionMaker: ` — the part of the line that says who spoke. */
const LEAD_SOURCE = /^([A-Za-z][\w.]{2,60}):\s+/;

/**
 * One raw line into what the page draws.
 *
 * The raw text is kept, untouched, for the filter and for "show the line as
 * the app wrote it"; everything else is presentation.
 */
function parseLogLine(raw) {
  const m = DOCKER_TS.exec(raw);
  const t = m ? new Date(m[1]) : null;
  let body = m ? raw.slice(m[0].length) : raw;
  const level = logLevel(body);
  body = body.replace(APP_STAMP, '').replace(LEAD_LEVEL, '');
  const s = LEAD_SOURCE.exec(body);
  return {
    raw,
    t: t && !Number.isNaN(t.getTime()) ? t : null,
    level,
    src: s ? s[1] : '',
    msg: s ? body.slice(s[0].length) : body,
  };
}

/** Consecutive lines split wherever the clock jumps. */
function logBursts(entries) {
  const out = [];
  let cur = null;
  for (const e of entries) {
    if (!cur || (e.t && cur.end && e.t - cur.end > LOG_GAP_MS)) {
      cur = { start: e.t, end: e.t, lines: [] };
      out.push(cur);
    }
    cur.lines.push(e);
    if (e.t) { cur.end = e.t; if (!cur.start) cur.start = e.t; }
  }
  return out;
}

/** The box's calendar day for an instant, so "yesterday" means the box's yesterday. */
function logDay(t) {
  const fmt = logTimeFormat(logTz);
  return fmt ? fmt.format(t).slice(0, 10) : t.toISOString().slice(0, 10);
}

function logWhen(t) {
  if (!t) return { time: '', day: '' };
  const fmt = logTimeFormat(logTz);
  const stamp = fmt ? fmt.format(t) : t.toISOString().replace('T', ' ');
  const today = logDay(new Date());
  const yest = logDay(new Date(Date.now() - 86400000));
  const d = stamp.slice(0, 10);
  const day = d === today ? 'today' : d === yest ? 'yesterday'
    : new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  return { time: stamp.slice(11, 16), day };
}

function logLineRow(e, needle) {
  const text = (v) => (needle ? highlight(v, needle) : escapeHtml(v));
  const tag = e.level === 'warn' ? '<span class="lg-tag is-warn">WARN</span>'
    : e.level === 'err' ? '<span class="lg-tag is-err">ERROR</span>' : '';
  return `<div class="lg-ln is-${e.level}">${tag}${e.src ? `<span class="lg-src">${text(e.src)}</span>` : ''}${text(e.msg)}</div>`;
}

/* --------------------------------------------------------------- story */

/**
 * What a group of lines was, in words, or null when it cannot honestly say.
 *
 * These are patterns that hold across the apps Podhouse ships — .NET hosts,
 * linuxserver images, anything that prints "listening on" — not rules for one
 * app. A group that matches none of them is titled by its own first line
 * rather than by a guess, because a confident wrong summary is worse than no
 * summary.
 */
const STORY_KINDS = [
  { kind: 'start', icon: 'play', test: /(listening on|application started|server started|started on port|ls\.io-init\] done|startup complete)/i, title: 'Started' },
  { kind: 'migrate', icon: 'db', test: /migrat/i, title: 'Updated its database' },
  { kind: 'house', icon: 'broom', test: /(housekeep|vacuum|clean ?up|compress|prun)/i, title: 'Housekeeping' },
  { kind: 'sync', icon: 'sync', test: /(rss sync|sync(ing|ed)?\b|refresh(ing)?\b|scan(ning)?\b)/i, title: 'Checked for new things' },
  { kind: 'stop', icon: 'stop', test: /(shutting down|stopping|shutdown|terminat)/i, title: 'Stopped' },
];

const STORY_ICONS = {
  play: '<circle cx="12" cy="12" r="8.5"/><path d="M10 8.5v7l6-3.5z"/>',
  db: '<path d="M4 7c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z"/><path d="M4 7v10c0 1.7 3.6 3 8 3s8-1.3 8-3V7M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
  broom: '<path d="M3 12a9 9 0 1 0 3-6.7M3 4v5h5"/>',
  sync: '<path d="M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5"/>',
  stop: '<circle cx="12" cy="12" r="8.5"/><rect x="9" y="9" width="6" height="6" rx="1"/>',
  warn: '<path d="M12 3.5 21 19.5H3z"/><path d="M12 10v4M12 17h.01"/>',
  line: '<path d="M5 7h14M5 12h14M5 17h9"/>',
};

/** Numbers, ids and times out, so two runs of the same thing compare equal. */
const storyShape = (lines) => lines.map((l) => `${l.src}|${l.msg.replace(/[0-9a-f]{6,}|\d+([.,:]\d+)*/gi, '#')}`).join('\n');

function logStoryEvents(bursts) {
  const events = [];
  for (const b of bursts) {
    // A warning or an error is never folded into anything: it is its own
    // event, so it cannot end up inside a closed group nobody opens.
    const loud = b.lines.filter((l) => l.level === 'warn' || l.level === 'err');
    const quiet = b.lines.filter((l) => l.level !== 'warn' && l.level !== 'err');
    // Folded with its own repeats, though: on a real Sonarr with no indexer
    // the same "No available indexers" arrives with every RSS sync, 49 times
    // in 200 lines, and 49 identical red events bury the one different line
    // as surely as a closed group would. One event, open, saying how often.
    for (const l of loud) {
      const shape = `loud|${l.level}|${storyShape([l])}`;
      const same = events.find((x) => x.shape === shape);
      if (same) { same.times.push(l.t || b.start); same.lines.push(l); continue; }
      events.push({ kind: 'loud', icon: 'warn', level: l.level, title: l.msg, sub: l.src, times: [l.t || b.start], lines: [l], shape });
    }
    if (!quiet.length) continue;
    const text = quiet.map((l) => `${l.src} ${l.msg}`).join(' ');
    const k = STORY_KINDS.find((x) => x.test.test(text));
    const first = quiet.find((l) => l.msg.trim()) || quiet[0];
    const ev = {
      kind: k ? k.kind : 'other',
      icon: k ? k.icon : 'line',
      title: k ? k.title : first.msg,
      sub: k ? (quiet.find((l) => k.test.test(`${l.src} ${l.msg}`)) || first).msg : (first.src || `${quiet.length} lines`),
      times: [b.start],
      lines: quiet,
      shape: storyShape(quiet),
    };
    // The same thing again — tonight's housekeeping is last night's — folds
    // into the event it repeats, and says how often.
    const same = events.find((x) => x.shape && x.shape === ev.shape);
    if (same) { same.times.push(b.start); same.lines = same.lines.concat(quiet); } else events.push(ev);
  }
  return events;
}

function logStoryHtml(bursts, needle) {
  const events = logStoryEvents(bursts);
  return events.map((ev) => {
    const w = logWhen(ev.times[0]);
    const more = ev.times.length > 1 ? ` · ${ev.times.length} times` : '';
    const last = ev.times.length > 1 ? logWhen(ev.times[ev.times.length - 1]) : null;
    const when = last ? `${w.day} ${w.time} → ${last.day} ${last.time}` : `${w.day} ${w.time}`;
    const cls = ev.level === 'err' ? ' is-err' : ev.level === 'warn' ? ' is-warn' : '';
    return `<div class="lg-ev${cls}${ev.kind === 'loud' ? ' is-open' : ''}">
      <button type="button" class="lg-ev-h" data-log-ev>
        <span class="lg-ev-plate is-${ev.kind}"><svg viewBox="0 0 24 24" aria-hidden="true">${STORY_ICONS[ev.icon]}</svg></span>
        <span class="lg-ev-text"><b>${escapeHtml(ev.title)}</b><small>${escapeHtml(ev.sub || '')}${escapeHtml(more)}</small></span>
        <span class="lg-ev-r"><span>${escapeHtml(when)}</span><span class="mono">${ev.lines.length} ${ev.lines.length === 1 ? 'line' : 'lines'}</span><span class="lg-chev">›</span></span>
      </button>
      <div class="lg-ev-b">${ev.lines.map((l) => logLineRow(l, needle)).join('')}</div>
    </div>`;
  }).join('');
}

/* ---------------------------------------------------------- the band */

/** The app the log belongs to, lit the way the Settings bands are. */
function renderLogBand(entries) {
  const band = $('#log-band');
  if (!band) return;
  const name = $('#log-picker').value;
  if (!name) { band.hidden = true; return; }
  const c = state.containers.find((x) => x.name === name) || { name };
  const entry = logPickerEntry(c);
  const mod = c.project ? state.modules.find((m) => `homebox-${m.id}` === c.project) : null;
  const svc = mod && mod.services ? mod.services.find((x) => x.name === c.service) : null;
  const art = iconArt((svc && svc.icon) || (mod && mod.theme && mod.theme.emoji), monogram(entry.label.replace(/^\S+\s/, ''), mod && mod.theme && mod.theme.color));
  const stamped = entries.filter((e) => e.t);
  const lastT = stamped.length ? stamped[stamped.length - 1].t : null;
  const warns = entries.filter((e) => e.level === 'warn').length;
  const errs = entries.filter((e) => e.level === 'err').length;
  const running = c.state && c.state !== 'stopped';
  band.hidden = false;
  band.innerHTML = `
    <span class="lg-art">${art}</span>
    <div class="lg-id"><p class="cfg-k">Logs</p><h3 class="lg-h"><b>${escapeHtml((svc && svc.friendly_name) || c.name)}</b> ${running ? 'is running' : 'is stopped'}</h3></div>
    <div class="lg-facts">
      <div>Last line<b>${lastT ? `${escapeHtml(ago(lastT.getTime()))} ago` : '—'}</b></div>
      <div>Warnings<b class="${warns ? 'is-warn' : ''}">${warns}</b></div>
      <div>Errors<b class="${errs ? 'is-err' : ''}">${errs}</b></div>
    </div>`;
}

function renderLogs() {
  const view = $('#log-view');
  const filter = $('#log-search').value.trim();
  const entries = String(logText).split(NL).filter((l) => l.length).map(parseLogLine);
  renderLogBand(entries);
  if (!entries.length) { view.innerHTML = '<p class="lg-empty">Nothing to show.</p>'; return; }

  const needle = filter.toLowerCase();
  const shown = needle
    ? entries.filter((e) => `${e.src} ${e.msg}`.toLowerCase().includes(needle))
    : entries;
  if (!shown.length) {
    view.innerHTML = `<p class="lg-empty">No line contains ${escapeHtml(filter)}.</p>`;
    return;
  }
  const bursts = logBursts(shown);
  view.innerHTML = logStoryHtml(bursts, filter);
  if ($('#log-stick').checked) view.scrollTop = view.scrollHeight;
}

function highlight(line, needle) {
  const at = line.toLowerCase().indexOf(needle.toLowerCase());
  if (at === -1) return escapeHtml(line);
  return escapeHtml(line.slice(0, at))
    + `<mark>${escapeHtml(line.slice(at, at + needle.length))}</mark>`
    + escapeHtml(line.slice(at + needle.length));
}

/**
 * Two names for the same container, and both are worth showing.
 *
 * "npm" is what Docker calls it and what every log line is tagged with;
 * "Nginx Proxy Manager" is what a person calls it. A picker that shows only
 * the first makes you translate, and one that shows only the second makes the
 * log lines look like they belong to something else. So: the friendly name,
 * with the container name after it when the two are genuinely different.
 *
 * "Radarr" and "radarr" are not different — comparing them loosely is what
 * keeps this from printing "Radarr (radarr)" on half the list.
 */
function logPickerEntry(c) {
  const mod = c.project ? state.modules.find((m) => `homebox-${m.id}` === c.project) : null;
  const svc = mod && mod.services ? mod.services.find((x) => x.name === c.service) : null;

  // ONLY the emoji, never the icon file: this is an <option>, and a browser
  // renders exactly one thing inside it — text. An <img> would silently
  // vanish and leave a blank column.
  const emoji = (mod && mod.theme && mod.theme.emoji) || '';
  const friendly = (svc && svc.friendly_name) || c.name;

  // "npm" is what Docker calls it and what every log line is tagged with;
  // "Nginx Proxy Manager" is what a person calls it. Showing only the first
  // makes you translate; only the second makes the log lines look like they
  // belong to something else. So both — but "Radarr" and "radarr" are not
  // two names, and comparing them loosely is what keeps this from printing
  // "Radarr (radarr)" down half the list.
  const loose = (v) => String(v).toLowerCase().replace(/[^a-z0-9]/g, '');
  const alias = loose(friendly) === loose(c.name) ? '' : ` (${c.name})`;

  return {
    // Sorted on the NAME, not on the rendered label. Sorting the label puts
    // the emoji first, and emoji sort by codepoint — which groups the list
    // by picture and scatters the alphabet, so somebody hunting for "Radarr"
    // has to read every line.
    sortKey: `${friendly} ${c.name}`.toLowerCase(),
    label: `${emoji ? `${emoji} ` : ''}${friendly}${alias}${c.state === 'stopped' ? ' — stopped' : ''}`,
  };
}

function renderLogPicker() {
  const picker = $('#log-picker');
  const selected = picker.value;
  picker.innerHTML = '<option value="">Choose a container…</option>' + state.containers
    .map((c) => ({ name: c.name, ...logPickerEntry(c) }))
    .sort((a, b) => a.sortKey.localeCompare(b.sortKey))
    .map((e) => `<option value="${escapeHtml(e.name)}">${escapeHtml(e.label)}</option>`)
    .join('');
  if (selected) picker.value = selected;
}

function openLogs(name) {
  location.hash = '#logs';
  show('logs');
  loadModules(true).then(() => loadLogs(name));
}

/**
 * The drawer's control set. The card carries one button by design; the drawer
 * is where the full lifecycle lives, so it needs its own builder.
 */
function actionsFor(mod) {
  if (state.busy.has(mod.id)) {
    return '<span class="button is-busy" aria-live="polite"><span class="spinner"></span>working…</span>';
  }
  const out = [];
  if (!mod.installed) {
    out.push(`<button type="button" class="button is-primary" data-action="install" data-id="${escapeHtml(mod.id)}">Install</button>`);
    return out.join('');
  }
  if (mod.status === 'stopped') {
    out.push(`<button type="button" class="button is-primary" data-action="start" data-id="${escapeHtml(mod.id)}">Start</button>`);
  } else {
    out.push(`<button type="button" class="button" data-action="restart" data-id="${escapeHtml(mod.id)}">Restart</button>`);
    if (!mod.required) {
      out.push(`<button type="button" class="button" data-action="stop" data-id="${escapeHtml(mod.id)}">Stop</button>`);
    }
  }
  return out.join('');
}

/* updatePortainerAction lived here. The link it configured, #open-portainer,
   was taken out of index.html a while ago; the function kept running on every
   module refresh, found nothing and returned. Found by test/dom-refs.test.js,
   which is the whole reason that test exists. */

/* ------------------------------------------------ raw configuration editor */

let configSchema = null;

/**
 * The schema, split the way a person thinks about it.
 *
 * The server returns a group for EVERY module in the catalog — forty of them
 * on a box with sixteen installed — because the variables exist whether or
 * not the app does. Settings for an app you do not have are noise on the
 * page you come to for the ones you do, so they are kept, but out of the way.
 */
function cfgSplit(schema) {
  const installed = new Set(state.modules.filter((m) => m.installed).map((m) => `module-${m.id}`));
  const base = [];
  const apps = [];
  const other = [];
  for (const g of schema.groups) {
    if (!g.id.startsWith('module-')) base.push(g);
    else if (installed.has(g.id)) apps.push(g);
    else other.push(g);
  }
  return { base, apps, other };
}

/** One input. saveConfig collects every one of these that has changed. */
function cfgInput(k, extraClass = '') {
  const id = `cfg-${k.key}`;
  return `<input class="input cfg-in${extraClass ? ` ${extraClass}` : ''}${k.secret ? '' : ' mono'}" id="${escapeHtml(id)}"
    data-config-key="${escapeHtml(k.key)}"
    type="${k.secret ? 'password' : 'text'}"
    value="${escapeHtml(k.value || '')}"
    data-original="${escapeHtml(k.value || '')}"
    placeholder="${escapeHtml(k.placeholder || '')}"
    ${k.readonly ? 'disabled' : ''} autocomplete="off" spellcheck="false">`;
}

/* --------------------------------------------- configuration: grouped lists */

/**
 * A row in a grouped list: what it is on the left, the value in the middle,
 * the verb at the end.
 *
 * The value IS the input — styled to read as text until it has focus — so
 * there is no edit mode to enter and leave. A secret is the exception: it
 * shows dots and offers to be replaced, and only then becomes a field, because
 * a password sitting in an input on a settings page is a password someone can
 * read over your shoulder by clicking Show.
 */
function cfgListRow(k) {
  const id = `cfg-${k.key}`;
  const label = `<span class="cl-l">${escapeHtml(k.label || k.key)}${k.hint ? `<small>${escapeHtml(k.hint)}</small>` : ''}</span>`;
  if (k.readonly) {
    return `<div class="cl-row is-ro">${label}<span class="cl-v mono">${escapeHtml(k.value || '—')}</span><span class="cl-a"></span></div>`;
  }
  if (k.secret) {
    return `<div class="cl-row is-secret" data-cfg-row="${escapeHtml(k.key)}">${label}
      <span class="cl-v"><span class="cl-dots" aria-label="hidden">${k.value ? '••••••••••' : '<em>not set</em>'}</span>${cfgInput(k, 'cl-in')}</span>
      <button type="button" class="cl-a linkish" data-cfg-replace="${escapeHtml(id)}">${k.value ? 'Replace' : 'Set'}</button></div>`;
  }
  return `<div class="cl-row" data-cfg-row="${escapeHtml(k.key)}">${label}
    <span class="cl-v">${cfgInput(k, 'cl-in')}</span>
    <button type="button" class="cl-a linkish" data-cfg-focus="${escapeHtml(id)}">${k.value ? 'Change' : 'Set'}</button></div>`;
}

function cfgListGroup(g) {
  return `<section class="cl-group" data-cfg-group="${escapeHtml(g.id)}">
    <p class="cl-t">${escapeHtml(g.title)}${g.dangerous ? ' <span class="cl-warn">holds security keys</span>' : ''}</p>
    <div class="cl">${g.keys.map(cfgListRow).join('')}</div>
    ${g.description && !g.id.startsWith('module-') ? `<p class="cl-desc">${escapeHtml(g.description)}</p>` : ''}
  </section>`;
}

function cfgIdentityView(split) {
  return `
    ${split.base.map(cfgListGroup).join('')}
    ${split.apps.length ? `<h3 class="cl-h">Your apps</h3>${split.apps.map(cfgListGroup).join('')}` : ''}
    ${split.other.length ? `<details class="cl-other"><summary>Settings for apps you have not installed <span class="mono">${split.other.length}</span></summary>
      ${split.other.map(cfgListGroup).join('')}</details>` : ''}`;
}

/* ----------------------------------------------------------- the page */

/**
 * The icons the Settings band draws. Stroke paths on a 24-unit grid, the same
 * weight as the sidebar's — no icon font, because this box works offline and
 * a font that fails to load leaves a row of empty squares.
 */
const BAND_ICONS = {
  // one per tab, drawn large and faint on the right of the band
  general: '<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"/>',
  quick: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  launcher: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>',
  catalog: '<path d="M4 7.5 12 3l8 4.5v9L12 21l-8-4.5z"/><path d="M4 7.5 12 12l8-4.5M12 12v9"/>',
  server: '<rect x="3.5" y="4" width="17" height="6" rx="1.5"/><rect x="3.5" y="14" width="17" height="6" rx="1.5"/><path d="M7 7h.01M7 17h.01"/>',
  network: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.4 2.6 3.5 5.4 3.5 8.5s-1.1 5.9-3.5 8.5c-2.4-2.6-3.5-5.4-3.5-8.5s1.1-5.9 3.5-8.5z"/>',
  backup: '<path d="M4 7c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z"/><path d="M4 7v10c0 1.7 3.6 3 8 3s8-1.3 8-3V7M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
  passwords: '<rect x="4.5" y="10.5" width="15" height="10" rx="2"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3M12 14.5v2.5"/>',
  monitoring: '<path d="M3 12h4l2.5-6 3 12 2.5-6h6"/>',
  tools: '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3.5 17.5l3 3 5.8-5.8a4 4 0 0 0 5.4-5.4l-2.4 2.4-2.6-.6-.6-2.6z"/>',
  // one per fact
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  plug: '<path d="M9 3.5v4M15 3.5v4M6.5 7.5h11v3a5.5 5.5 0 0 1-11 0zM12 16v4.5"/>',
  cube: '<path d="M4 7.5 12 3l8 4.5v9L12 21l-8-4.5z"/><path d="M4 7.5 12 12l8-4.5M12 12v9"/>',
  grid: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>',
  moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>',
  drop: '<path d="M12 3.5s6 6.2 6 10.5a6 6 0 0 1-12 0c0-4.3 6-10.5 6-10.5z"/>',
  tag: '<path d="M3.5 12.5V4.5a1 1 0 0 1 1-1h8l8 8-9 9z"/><path d="M8 8h.01"/>',
  eyeoff: '<path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c5 0 8.5 4.5 9.5 7a14 14 0 0 1-3 4.2M6.6 6.6A13.6 13.6 0 0 0 2.5 12c1 2.5 4.5 7 9.5 7a9.7 9.7 0 0 0 4.4-1"/>',
  pencil: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
  check: '<circle cx="12" cy="12" r="8.5"/><path d="M8 12.5l2.7 2.7L16 9.8"/>',
  host: '<rect x="3.5" y="4.5" width="17" height="11" rx="1.5"/><path d="M8 20h8M12 15.5V20"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l8.5-8.5M16 7l2.5 2.5M14 9l2 2"/>',
  stack: '<path d="M4 7c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z"/><path d="M4 7v10c0 1.7 3.6 3 8 3s8-1.3 8-3V7"/>',
  calendar: '<rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
  play: '<circle cx="12" cy="12" r="8.5"/><path d="M10 8.5v7l6-3.5z"/>',
  lock: '<rect x="4.5" y="10.5" width="15" height="10" rx="2"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>',
};

const bandIcon = (name, cls = 'band-ic') => (BAND_ICONS[name]
  ? `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${BAND_ICONS[name]}</svg>` : '');

/**
 * The band across the top of Settings, one per tab.
 *
 * It started on Configuration alone, and a tab that looked unlike the nine
 * beside it read as a different product. So every tab has one — but NOT the
 * same one: "This box" ten times over would be the same sentence ten times.
 * Each says the single thing its tab is about.
 *
 * Every figure carries an icon, and the tab carries a large one of its own on
 * the right. The icons are labels, not decoration: the one on the right is the
 * same glyph the tab is known by, and each small one says what KIND of thing
 * the figure beside it is before you read the word.
 *
 * Everything here is read from data the page already holds. A tab whose data
 * has not arrived yet gets its sentence without the number rather than a
 * spinner in a banner.
 */
function renderTabBand(tab = state.settingsTab) {
  const band = $('#tab-band');
  if (!band) return;
  const s = state.summary || {};
  const c = s.config || {};
  const counts = s.counts || {};
  const b = s.backups || {};

  let kicker = '';
  let head = '';
  let facts = [];
  switch (tab) {
    case 'general': {
      const p = state.prefs || {};
      const cap = (v) => (v ? v[0].toUpperCase() + v.slice(1) : v);
      kicker = 'General';
      head = `Podhouse <b>v${escapeHtml(s.version || '')}</b>`;
      facts = [['moon', 'Theme', cap(p.theme)], ['drop', 'Accent', cap(p.accent)], ['grid', 'Apps', counts.installed != null ? `${counts.installed} installed` : '']];
      break;
    }
    case 'quick': {
      const links = state.bookmarks || [];
      const groups = new Set(links.map((l) => (l.subtitle || '').trim() || 'Other'));
      kicker = 'Links';
      head = links.length ? `<b>${links.length}</b> ${links.length === 1 ? 'link' : 'links'} on the Overview` : 'No links yet';
      if (links.length) facts = [['tag', 'Groups', String(groups.size)]];
      break;
    }
    case 'launcher': {
      const lp = state.launcherPrefs || {};
      kicker = 'Your apps';
      head = 'What the Overview lists, and what it calls them';
      facts = [
        ['grid', 'On the Overview', counts.installed != null ? String(Math.max(0, counts.installed - (lp.hidden || []).length)) : ''],
        ['eyeoff', 'Hidden', String((lp.hidden || []).length)],
        ['pencil', 'Renamed', String(Object.keys(lp.overrides || {}).length)],
      ];
      break;
    }
    case 'catalog':
      kicker = 'Catalog';
      head = counts.modules ? `<b>${counts.modules}</b> apps you can install` : 'Apps you can install';
      if (counts.modules) facts = [['check', 'Installed', String(counts.installed || 0)], ['cube', 'Not yet', String(Math.max(0, counts.modules - (counts.installed || 0)))]];
      break;
    case 'server':
      kicker = 'This box';
      head = `Installed in <b class="mono">${escapeHtml(c.root || '—')}</b>`;
      facts = [
        ['clock', 'Timezone', c.timezone],
        ['plug', 'Dashboard', c.port ? `port ${c.port}` : ''],
        // "unreachable" only once the server has said so, not before it has said anything.
        ['cube', 'Docker', s.docker ? s.docker.version : (state.summary ? 'unreachable' : '')],
        ['grid', 'Apps', counts.installed != null ? `${counts.installed} installed` : ''],
      ];
      break;
    case 'network':
      kicker = 'Network';
      head = s.host && s.host.address ? `Reachable at <b class="mono">${escapeHtml(s.host.address)}</b>` : 'How this box is reached';
      facts = [['host', 'Name', s.host && s.host.name], ['plug', 'Dashboard', c.port ? `port ${c.port}` : '']];
      break;
    case 'backup':
      kicker = 'Backups';
      head = !s.backups ? 'Copies of this box, kept safe'
        : !b.hasKey ? 'No backup key is set yet'
        : !b.latest ? 'Nothing has been backed up yet'
          : `Last backed up <b>${escapeHtml(ago(b.latest.created))} ago</b>`;
      // Nothing until the server has answered: before then "Key: not set" and
      // "Automatic: off" are not facts about this box, they are the defaults
      // of an empty object, and they read exactly like a problem.
      if (s.backups) {
        facts = [
          ['stack', 'Kept', b.count != null ? `${b.count} ${b.count === 1 ? 'archive' : 'archives'}` : ''],
          ['calendar', 'Automatic', b.scheduled ? 'on' : 'off'],
          ['key', 'Key', b.hasKey ? 'set' : 'not set'],
        ];
      }
      break;
    case 'passwords':
      kicker = 'Passwords';
      head = 'The accounts Podhouse made for you';
      facts = [['lock', 'Stored in', '.env, mode 600']];
      break;
    case 'monitoring':
      kicker = 'Health';
      head = s.health ? `<b>${escapeHtml(s.health.title)}</b>` : 'How the box is doing';
      facts = [
        ['play', 'Running', counts.containers != null ? `${counts.running} of ${counts.containers}` : ''],
        ['grid', 'Apps', counts.installed != null ? `${counts.installed} installed` : ''],
      ];
      break;
    case 'tools':
      kicker = 'Tools';
      head = 'Clean up, and get back in';
      break;
    default:
      band.hidden = true;
      return;
  }

  const shown = facts.filter(([, , v]) => v !== undefined && v !== null && v !== '');
  band.hidden = false;
  band.innerHTML = `
    ${bandIcon(tab, 'band-mark')}
    <p class="cfg-k">${escapeHtml(kicker)}</p>
    <h3 class="cfg-h">${head}</h3>
    ${shown.length ? `<div class="cfg-row">${shown.map(([ic, k, v]) => `
      <div class="band-fact">
        <span class="band-plate">${bandIcon(ic)}</span>
        <span>${escapeHtml(k)}<b>${escapeHtml(String(v))}</b></span>
      </div>`).join('')}</div>` : ''}`;
  band.classList.toggle('has-facts', shown.length > 0);
}

/**
 * Every panel on Settings as a label over a surface.
 *
 * That is the look the Configuration tab was given and liked, and the other
 * tabs had framed cards with the title inside the frame. Rather than rewrite
 * twenty-three panels' markup by hand, each panel's content is moved into one
 * body element once, at startup: the nodes are MOVED, not copied, so every id
 * and every listener already attached comes along unchanged.
 */
function settingsPanelsAsGroups() {
  $$('#screen-settings .subpage .panel').forEach((panel) => {
    const head = panel.querySelector(':scope > .panel-head');
    if (!head || panel.querySelector(':scope > .panel-body')) return;
    const body = document.createElement('div');
    body.className = 'panel-body';
    while (head.nextSibling) body.appendChild(head.nextSibling);
    panel.appendChild(body);
    panel.classList.add('is-group');
  });
}

async function loadConfig() {
  const root = $('#config-groups');
  if (!root) return;
  try {
    configSchema = await (await fetch('api/config')).json();
  } catch {
    return;
  }
  const split = cfgSplit(configSchema);
  root.innerHTML = cfgIdentityView(split);
  cfgDirty();
}

/**
 * The save bar: how many values differ from the file, and the two ways out.
 *
 * It exists only while something has changed. A Save button that is always
 * there is a button people press to find out whether it does anything.
 */
function cfgDirty() {
  const changed = $$('#config-groups [data-config-key]').filter((i) => !i.disabled && i.value !== i.dataset.original);
  const bar = $('#cfg-bar');
  if (bar) {
    bar.hidden = !changed.length;
    $('#cfg-bar-count').textContent = `${changed.length} change${changed.length === 1 ? '' : 's'}`;
  }
  // Mark the row, and in the editor the group it belongs to, so a change made
  // three groups ago is still findable.
  $$('#config-groups [data-cfg-row]').forEach((row) => {
    const input = row.querySelector('[data-config-key]');
    row.classList.toggle('is-changed', !!input && input.value !== input.dataset.original);
  });
  $$('#config-groups [data-cfg-mark]').forEach((mark) => {
    const pane = $(`#config-groups [data-cfg-group="${mark.dataset.cfgMark}"]`);
    mark.classList.toggle('is-changed', !!pane && !!pane.querySelector('.is-changed'));
  });
}

function cfgDiscard() {
  $$('#config-groups [data-config-key]').forEach((i) => { i.value = i.dataset.original; });
  $$('#config-groups .is-replacing').forEach((row) => row.classList.remove('is-replacing'));
  cfgDirty();
}

async function saveConfig() {
  const changes = {};
  for (const input of $$('#config-groups [data-config-key]')) {
    if (input.disabled) continue;
    if (input.value !== input.dataset.original) changes[input.dataset.configKey] = input.value;
  }
  const status = $('#config-save-status');
  const keys = Object.keys(changes);
  if (!keys.length) {
    toast('Nothing has changed.', 'info');
    status.textContent = 'Nothing has changed.';
    return;
  }

  // Say up front what this will do to running apps. A settings save that
  // silently replaces containers is worse than one that does nothing.
  const ok = await confirmDialog({
    title: 'Save settings?',
    body: `This rewrites ${keys.length} value${keys.length === 1 ? '' : 's'} in .env:\n${keys.join(', ')}\n\n`
      + 'A container keeps the paths it was created with, so Podhouse will recreate any installed '
      + 'app that uses one of these — briefly interrupting it.',
    confirmLabel: 'Save and apply',
  });
  if (!ok) return;

  const button = $('#config-save');
  button.disabled = true;
  button.classList.add('is-busy');
  status.textContent = 'Saving…';
  try {
    const res = await fetch('api/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ changes }),
    });
    const data = await res.json();
    if (!data.ok) {
      toast(data.error, 'error', 8000);
      status.textContent = `Failed: ${data.error}`;
      return;
    }

    const saved = `Saved ${data.applied.length} value${data.applied.length === 1 ? '' : 's'}.`;
    const restarting = data.restarting || [];
    const failed = data.failed || [];
    const manual = data.manual || [];

    // Report what the server actually did, not what the key list implies.
    // Telling someone to restart something that has already been restarted is
    // how a save reads as "did nothing".
    if (failed.length) {
      toast(`${saved} ${failed.map((f) => `${f.id}: ${f.error}`).join(' · ')}`, 'error', 14000);
    } else if (restarting.length) {
      // The dashboard recreates itself a moment after answering, so the page
      // is about to lose its connection. Saying so beats a live dot going red
      // for no visible reason directly after a save.
      const self = restarting.includes('dashboard');
      toast(`${saved} Recreated ${restarting.join(', ')} so the new values actually take effect.`
        + (self ? ' The dashboard restarts itself in a moment — this page will reconnect on its own.' : '')
        + (manual.length ? ` ${manual.join(', ')} needs a manual restart.` : ''), 'info', self ? 12000 : 9000);
    } else if (manual.length) {
      toast(`${saved} ${manual.join(', ')} uses these values but was left alone — restart it yourself.`, 'warning', 10000);
    } else {
      toast(`${saved} Nothing installed uses them yet.`, 'success');
    }
    status.textContent = restarting.length ? `Recreated ${restarting.join(', ')}.` : saved;
    await loadConfig();
    if (restarting.length) loadModules();
  } catch (err) {
    toast(err.message, 'error', 8000);
    status.textContent = `Failed: ${err.message}`;
  } finally {
    button.disabled = false;
    button.classList.remove('is-busy');
  }
}

/* --------------------------------------------------------- backup center */

let backupState = null;

/**
 * Save the NAS folder from the Backups page. It is an ordinary .env value, so
 * it goes through the same endpoint and the same checks as the Configuration
 * editor — a relative path, a space or a folder inside Podhouse is refused
 * there with the reason, and that reason is what is shown here.
 */
async function submitCopyDir(event) {
  event.preventDefault();
  const button = $('#backup-copy-save');
  const dir = $('#backup-copy-dir').value.trim();
  button.disabled = true;
  try {
    const res = await fetch('api/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ changes: { HB_BACKUP_COPY_DIR: dir } }),
    });
    const data = await res.json();
    if (!data.ok) {
      toast(data.error, 'error', 9000);
      return;
    }
    toast(dir ? `Saved. The next backup is also copied to ${dir}.` : 'Saved. Backups stay on this box only.');
    configSchema = null;
    await loadBackups();
  } catch (err) {
    toast(`Could not save: ${err.message}`, 'error');
  } finally {
    button.disabled = false;
  }
}

/* --------------------------------------------------- putting a backup back */

/**
 * Four steps, and the middle two are the point: get the archive here, READ it,
 * CHOOSE what comes back, then apply. The page never offers "restore
 * everything" — a restore writes over live databases, and the only defence
 * that works is making the person look at the list first.
 */
let restorePlan = null;
let restoreBusy = false;

function restoreStatus(text, warn = false) {
  const el = $('#restore-status');
  if (!el) return;
  el.hidden = !text;
  el.textContent = text || '';
  el.classList.toggle('is-warn', !!warn);
}

function restoreLog(line) {
  const box = $('#restore-log');
  if (!box) return;
  box.hidden = false;
  box.textContent += `${line}\n`;
  box.scrollTop = box.scrollHeight;
}

/**
 * An archive staged by an earlier visit.
 *
 * Staging keeps the uploaded file and, after a restore, the settings it
 * replaced — which is the way back. A page reload forgets them, so they are
 * listed here rather than left to sit on the disk unmentioned.
 */
async function renderStagedRestores() {
  const box = $('#restore-plan');
  if (!box || restorePlan) return;
  let staged = [];
  try {
    staged = (await (await fetch('api/restore')).json()).staged || [];
  } catch {
    return;
  }
  if (!staged.length) { box.innerHTML = ''; return; }
  box.innerHTML = staged.map((s) => `<p class="help">
      <b>${escapeHtml(s.fileName || 'An archive')}</b> is staged${s.size ? ` (${bytes(s.size)})` : ''}${s.appliedAt ? `, restored ${ago(s.appliedAt)} ago — the settings it replaced are still here` : ''}.
      <button type="button" class="linkish" data-restore-open="${escapeHtml(s.id)}">Open it</button> ·
      <button type="button" class="linkish" data-restore-drop="${escapeHtml(s.id)}">Discard</button>
    </p>`).join('');
}

/** The archives already on this box, newest first. */
function renderRestorePicker() {
  const select = $('#restore-existing');
  if (!select || !backupState) return;
  const options = (backupState.backups || []).map((b) =>
    `<option value="${escapeHtml(b.name)}">${escapeHtml(b.name)} — ${bytes(b.size)}, ${ago(b.created)} ago</option>`);
  select.innerHTML = options.length ? options.join('') : '<option value="">No archive on this box</option>';
  select.disabled = !options.length;
  $('#restore-read').disabled = !options.length;
}

async function restoreCall(action, body) {
  const res = await fetch(`api/restore/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(data.hint ? `${data.error} — ${data.hint}` : data.error || 'that did not work');
  return data;
}

async function readArchive(id) {
  restoreStatus('Opening the archive and checking it…');
  try {
    const { plan } = await restoreCall('inspect', { id });
    restorePlan = plan;
    restoreStatus('');
    renderRestorePlan();
  } catch (err) {
    restorePlan = null;
    renderRestorePlan();
    restoreStatus(err.message, true);
  }
}

async function stageExistingArchive() {
  const name = $('#restore-existing').value;
  if (!name) return;
  restoreStatus(`Reading ${name}…`);
  try {
    const { id } = await restoreCall('from-archive', { name });
    await readArchive(id);
  } catch (err) {
    restoreStatus(err.message, true);
  }
}

/**
 * An upload goes straight into the request body rather than a form: it is one
 * file, it can be hundreds of megabytes, and the server streams it to disk.
 */
async function uploadArchive(file) {
  if (!file) return;
  restoreStatus(`Uploading ${file.name} (${bytes(file.size)})… this can take a minute.`);
  try {
    const res = await fetch(`api/restore/upload?name=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: file,
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || 'the upload did not finish');
    await readArchive(data.id);
  } catch (err) {
    restoreStatus(err.message, true);
  }
}

function renderRestorePlan() {
  const box = $('#restore-plan');
  if (!box) return;
  if (!restorePlan) { box.innerHTML = ''; $('#restore-note').textContent = ''; return; }

  const p = restorePlan;
  const titleOf = (id) => (state.modules.find((m) => m.id === id) || {}).title || id;
  const rows = p.apps.map((a) => {
    const what = a.effect === 'replace'
      ? `replaces ${a.liveFiles} file${a.liveFiles === 1 ? '' : 's'} (${bytes(a.liveBytes)})${a.liveNewestAt ? `, newest ${ago(a.liveNewestAt)} ago` : ''}`
      : 'nothing of this app is on the box now';
    return `<li class="restore-row" data-effect="${escapeHtml(a.effect)}">
      <label>
        <input type="checkbox" data-restore-app="${escapeHtml(a.id)}">
        <span class="restore-name">${escapeHtml(titleOf(a.id))}</span>
        <span class="restore-what">${escapeHtml(`${a.files} file${a.files === 1 ? '' : 's'} (${bytes(a.bytes)}) — ${what}`)}</span>
      </label>
    </li>`;
  }).join('');

  $('#restore-note').textContent = p.fileName || '';
  box.innerHTML = `
    <p class="help">From <b>${escapeHtml(p.fileName || 'this archive')}</b>${p.skippedData ? ' · the media pool in it is not restored from here' : ''}.</p>
    <ul class="restore-list">${rows || '<li class="restore-row"><span class="restore-what">No app settings in this archive.</span></li>'}</ul>
    ${p.apps.length > 1 ? '<button type="button" class="linkish" id="restore-all">Choose every app</button>' : ''}
    <ul class="restore-list restore-extras">
      ${p.env.present ? `<li class="restore-row" data-effect="replace"><label>
        <input type="checkbox" id="restore-env">
        <span class="restore-name">Settings and secrets (.env)</span>
        <span class="restore-what">Every generated password becomes the one in the backup. Apps keep running on their current values until they are recreated.</span>
      </label></li>` : ''}
      ${p.state.present ? `<li class="restore-row" data-effect="replace"><label>
        <input type="checkbox" id="restore-state">
        <span class="restore-name">Podhouse's own state</span>
        <span class="restore-what">${escapeHtml(`${p.state.files} files — the app list, appearance, activity AND the dashboard login. After this you sign in with the password from the backup.`)}</span>
      </label></li>` : ''}
    </ul>
    <div class="row-actions">
      <button type="button" class="button is-danger-solid" id="restore-apply">Restore what I chose…</button>
      <button type="button" class="button" id="restore-discard">Discard this archive</button>
    </div>`;
}

function restoreChoice() {
  return {
    id: restorePlan.id,
    apps: $$('[data-restore-app]').filter((el) => el.checked).map((el) => el.dataset.restoreApp),
    env: !!($('#restore-env') && $('#restore-env').checked),
    state: !!($('#restore-state') && $('#restore-state').checked),
  };
}

async function applyRestore() {
  if (!restorePlan || restoreBusy) return;
  const choice = restoreChoice();
  const parts = [
    ...choice.apps.map((id) => (state.modules.find((m) => m.id === id) || {}).title || id),
    choice.env ? 'settings and secrets' : null,
    choice.state ? 'Podhouse\'s own state (including the login)' : null,
  ].filter(Boolean);
  if (!parts.length) { restoreStatus('Tick what should come back first.', true); return; }

  // Typed, not clicked. This is the action in Podhouse that writes over data
  // a box depends on, and a stray click must not be able to reach it.
  const ok = await confirmDialog({
    title: 'Write this backup over the box?',
    danger: true,
    confirmLabel: 'Restore',
    requireText: 'restore',
    bodyHtml: `<p>This replaces <b>${escapeHtml(parts.join(', '))}</b>.</p>
      <p>Each app it touches is stopped, replaced and started again. A backup of the box
      as it is right now is taken first, and what gets replaced is kept on the box until
      you discard this archive.</p>`,
  });
  if (!ok) { restoreStatus('Nothing was changed.'); return; }

  restoreBusy = true;
  $('#restore-apply').disabled = true;
  $('#restore-log').textContent = '';
  restoreStatus('Restoring…');
  try {
    const res = await fetch('api/restore/apply/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(choice),
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let result = null;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.line) restoreLog(msg.line);
        if (msg.done) result = msg;
      }
    }
    if (result && result.ok) {
      restoreStatus(`Restored. The settings that were replaced are kept on the box until you discard this archive, and ${result.backup} is the backup taken before it.`);
      toast('Restore finished');
    } else {
      restoreStatus((result && (result.hint ? `${result.error} — ${result.hint}` : result.error)) || 'the restore stopped', true);
    }
    await loadBackups();
    // The apps were stopped and started again, so the live picture is stale.
    await loadModules(true).catch(() => {});
  } catch (err) {
    restoreStatus(`The restore stopped: ${err.message}`, true);
  } finally {
    restoreBusy = false;
    const button = $('#restore-apply');
    if (button) button.disabled = false;
  }
}

async function discardRestore() {
  if (!restorePlan) return;
  try {
    await restoreCall('discard', { id: restorePlan.id });
  } catch { /* already gone */ }
  restorePlan = null;
  renderRestorePlan();
  $('#restore-log').hidden = true;
  $('#restore-log').textContent = '';
  restoreStatus('');
}

async function loadBackups() {
  try {
    backupState = await (await fetch('api/backup')).json();
  } catch {
    backupState = null;
  }
  renderBackups();
}

function renderBackups() {
  const b = backupState;
  if (!b || !$('#archive-list')) return;
  renderRestorePicker();
  renderStagedRestores();

  $('#backup-summary').textContent = b.count
    ? `${b.count} archive${b.count === 1 ? '' : 's'} · ${bytes(b.totalSize)}`
    : 'none yet';

  // Without a key nothing can be written, so say so where the button is
  // rather than failing when it is pressed.
  const noKey = $('#backup-no-key');
  noKey.hidden = b.hasKey;
  if (!b.hasKey) {
    noKey.innerHTML = '<strong>No encryption key.</strong>'
      + '<p class="help">An archive contains <code class="mono">.env</code>, so Podhouse will not write one unencrypted. '
      + 'Add <code class="mono">HB_BACKUP_KEY</code> to <code class="mono">/opt/podhouse/.env</code> (or re-run <code class="mono">install.sh</code>) and restart the dashboard.</p>';
  }
  $('#backup-now').disabled = !b.hasKey || b.running;
  $('#key-reveal').disabled = !b.hasKey;
  // Where the archives live, said every time: the local directory covers a
  // mistake, only a copy on another machine covers the disk dying — or the
  // whole Podhouse folder being deleted, which is how this line came to be.
  const copy = b.copy || {};
  const copyNote = $('#backup-copy-note');
  // Not while someone is typing in it: a refresh would put the old value back.
  const copyInput = $('#backup-copy-dir');
  if (copyInput && document.activeElement !== copyInput) copyInput.value = copy.dir || '';
  copyNote.classList.toggle('is-warn', !!(copy.configured && copy.problem));
  if (!copy.configured) {
    copyNote.textContent = (b.sameDisk
      ? 'These archives are on the disk they protect. They cover a mistake, not a failed drive or a deleted folder. '
      : 'These archives are only on this box. ')
      + 'To keep a copy on a NAS, set the folder below.';
  } else if (copy.problem) {
    copyNote.textContent = `Copies are not reaching ${copy.dir}: ${copy.problem}`;
  } else if (!copy.tried) {
    copyNote.textContent = `Archives will also be copied to ${copy.dir}. None has been yet — "Back up now" makes the first one and shows whether it worked.`;
  } else {
    copyNote.textContent = `Every archive is also copied to ${copy.dir} and checked there`
      + ` — ${copy.count} there now${copy.lastOk ? `, the last ${ago(copy.lastOk)} ago` : ''}.`;
  }

  $('#backup-latest').textContent = b.latest
    ? `Newest: ${b.latest.name} — ${bytes(b.latest.size)}, ${ago(b.latest.created)} ago.`
    : 'Nothing has been backed up yet.';
  $('#backup-kind-note').textContent = $('#backup-kind').value === 'full'
    ? 'Everything, including the data pool. Can be very large.'
    : 'Module config, state and .env. Small and quick.';

  $('#archive-list').innerHTML = b.backups.map((item) => `
    <div class="archive">
      <span class="archive-main">
        <span class="archive-name">${escapeHtml(item.name)}<span class="lock-tag">encrypted</span></span>
        <span class="archive-meta">${bytes(item.size)} · ${escapeHtml(item.kind)} · ${escapeHtml(new Date(item.created).toLocaleString())}</span>
      </span>
      <span class="archive-actions">
        <a class="button is-small" href="api/backup/download/${encodeURIComponent(item.name)}">Download</a>
        <button type="button" class="button is-small" data-backup-verify="${escapeHtml(item.name)}">Verify</button>
        <button type="button" class="button is-small is-danger" data-backup-delete="${escapeHtml(item.name)}">Delete</button>
      </span>
    </div>`).join('') || '<p class="empty">No archives yet.</p>';

  // --- schedule ---
  const sch = b.schedule;
  $('#schedule-on').checked = sch.enabled;
  $('#schedule-options').hidden = !sch.enabled;
  $('#schedule-keep').value = sch.retention;
  const preset = $('#schedule-every');
  preset.innerHTML = Object.entries(sch.presets)
    .map(([id, p]) => `<option value="${escapeHtml(id)}"${id === sch.preset ? ' selected' : ''}>${escapeHtml(p.label)}</option>`)
    .join('');
  $('#schedule-state').textContent = sch.enabled
    ? (sch.nextRun ? `Next run in about ${duration(Math.max(0, Math.round((sch.nextRun - Date.now()) / 1000)))}. Keeping the newest ${sch.retention}.` : '')
    : 'Automatic backups are off.';
}

async function createBackup() {
  const button = $('#backup-now');
  const original = button.textContent;
  button.disabled = true;
  button.textContent = 'Working…';
  const quiesce = !!($('#backup-quiesce') && $('#backup-quiesce').checked);
  const log = $('#backup-log');
  if (log) { log.textContent = ''; log.hidden = !quiesce; }
  try {
    // The exact copy stops apps, so it reports each step as it happens; the
    // ordinary one is quick enough to answer once, at the end.
    const res = await fetch(`api/backup/create${quiesce ? '/stream' : ''}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: $('#backup-kind').value, quiesce }),
    });
    let data;
    if (quiesce && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const accept = (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.line && log) { log.textContent += `${msg.line}\n`; log.scrollTop = log.scrollHeight; }
        if (msg.done || msg.error) data = msg;
      };
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) accept(line);
      }
      // A normal JSON error response (for example, an expired session) has no
      // trailing newline. The streaming path must still surface its message.
      buffer += decoder.decode();
      accept(buffer);
    } else {
      data = await res.json();
    }
    if (!data || !data.ok) toast(`Backup failed: ${(data && data.error) || 'no answer'}${data && data.hint ? ` — ${data.hint}` : ''}`, 'error', 12000);
    else toast(`Backup written: ${data.name || 'archive created'}. Keep the encryption key somewhere else.`, 'success', 7000);
  } catch (err) {
    toast(`Backup failed: ${err.message}`, 'error', 8000);
  } finally {
    button.textContent = original;
    await loadBackups();
  }
}

async function backupCall(path, body, onOk) {
  try {
    const res = await fetch(`api/backup/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const data = await res.json();
    if (!res.ok || data.error) {
      toast(`${data.error}${data.hint ? ` — ${data.hint}` : ''}`, 'error', 12000);
      return null;
    }
    if (onOk) onOk(data);
    return data;
  } catch (err) {
    toast(err.message, 'error', 8000);
    return null;
  }
}

/* ------------------------------------------------------------------- auth */

/**
 * Nothing on the page is real until the server says who you are.
 *
 * Two states beyond "signed in": a box that has never been claimed asks for
 * the installer's one-time token plus a new password, and a claimed box asks
 * for the password. The dashboard markup stays in the document either way —
 * it holds no data, because every value on it comes from an API call the
 * server refuses without a session.
 */
let authState = { authenticated: false, firstRun: false, minPassword: 8 };

async function checkAuth() {
  try {
    authState = await (await fetch('api/auth/status')).json();
  } catch {
    authState = { authenticated: false, firstRun: false, minPassword: 8 };
  }
  if (authState.authenticated) showDashboard();
  else showLogin();
  return authState.authenticated;
}

function showLogin() {
  const first = authState.firstRun;
  $('#gate').hidden = false;
  $('#frame').hidden = true;

  $('#gate-title').textContent = first ? 'Claim this Podhouse' : 'Podhouse';
  $('#gate-text').textContent = first
    ? `Paste the bootstrap token the installer printed, then pick a password (${authState.minPassword}+ characters).`
    : 'Sign in to manage this server.';
  $('#gate-token-field').hidden = !first;
  $('#gate-confirm-field').hidden = !first;
  $('#gate-hint').hidden = !first;
  $('#gate-password-label').textContent = first ? 'New password' : 'Password';
  $('#gate-password').setAttribute('autocomplete', first ? 'new-password' : 'current-password');
  $('#gate-submit').textContent = first ? 'Claim' : 'Sign in';
  // Whatever was typed before a bounce back here is not this person's.
  $('#gate-password').value = '';
  $('#gate-confirm').value = '';
  $('#gate-error').hidden = true;
  (first ? $('#gate-token') : $('#gate-password')).focus();
}

function showDashboard() {
  $('#gate').hidden = true;
  $('#frame').hidden = false;
}

function loginError(message) {
  const box = $('#gate-error');
  box.textContent = message;
  box.hidden = false;
}

async function submitLogin(event) {
  event.preventDefault();
  const first = authState.firstRun;
  const password = $('#gate-password').value;
  const button = $('#gate-submit');

  if (first && password !== $('#gate-confirm').value) {
    loginError('The two passwords do not match.');
    return;
  }
  button.disabled = true;
  button.classList.add('is-busy');
  $('#gate-error').hidden = true;
  try {
    const res = await fetch(first ? 'api/auth/claim' : 'api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(first ? { token: $('#gate-token').value, password } : { password }),
    });
    const data = await res.json();
    if (!data.ok) { loginError(data.error || 'That did not work.'); return; }
    // The only moment this token is ever handed out.
    writeToken.set(data.token);
    authState.authenticated = true;
    authState.firstRun = false;
    showDashboard();
    await init();
    toast(first ? 'Claimed. This box is yours.' : 'Signed in.', 'success');
  } catch (err) {
    loginError(err.message);
  } finally {
    button.disabled = false;
    button.classList.remove('is-busy');
  }
}

async function signOut() {
  try { await fetch('api/auth/logout', { method: 'POST' }); } catch { /* leaving anyway */ }
  writeToken.clear();
  authState = { authenticated: false, firstRun: false, minPassword: 8 };
  showLogin();
}

/**
 * A session can end while the page is open — it expired, or somebody changed
 * the password. Every fetch goes through here so that lands on the login
 * screen rather than as a wall of failed requests.
 */
/**
 * The half of the session that stays on this origin.
 *
 * The cookie goes to every app on this host, because cookies ignore ports. This
 * token does not: localStorage belongs to this origin and this port. The server
 * requires it on everything that changes the box, so a cookie picked up by an
 * app on another port cannot install or delete anything.
 *
 * It is written once, from the login response, and read on every write below.
 */
const TOKEN_KEY = 'hb_write_token';
const writeToken = {
  get() { try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; } },
  set(value) { try { localStorage.setItem(TOKEN_KEY, value || ''); } catch { /* private mode */ } },
  clear() { try { localStorage.removeItem(TOKEN_KEY); } catch { /* nothing to do */ } },
};

const rawFetch = window.fetch.bind(window);
window.fetch = async (input, opts) => {
  const url = String(typeof input === 'string' ? input : input.url || '');
  const options = opts || {};
  const method = String(options.method || 'GET').toUpperCase();
  // Attach it to our own writes only — never to a request leaving this origin.
  if (url.includes('api/') && !url.includes('api/auth/') && method !== 'GET' && method !== 'HEAD') {
    const token = writeToken.get();
    if (token) options.headers = { ...(options.headers || {}), 'x-hb-token': token };
  }
  const res = await rawFetch(input, options);
  if (res.status === 401 && url.includes('api/') && !url.includes('api/auth/')) {
    if (authState.authenticated) {
      authState.authenticated = false;
      showLogin();
      loginError('Your session ended. Sign in again.');
    }
  }
  // A session from before this existed, or a browser that lost its storage:
  // the cookie is still good for reading, so the server says so rather than
  // pretending the session is gone.
  if (res.status === 403 && url.includes('api/')) {
    const copy = res.clone();
    copy.json().then((body) => {
      if (body && body.code === 'stale-session') {
        writeToken.clear();
        authState.authenticated = false;
        showLogin();
        loginError('Sign in again to make changes on this device.');
      }
    }).catch(() => {});
  }
  return res;
};

/**
 * Change the dashboard password. Validated here as well as on the server so a
 * typo in the confirmation costs nothing, but the server is the one that
 * decides: it re-checks the current password and the minimum length, because
 * this form is not the only thing that can POST here.
 */
async function submitPasswordChange(event) {
  event.preventDefault();
  const current = $('#pw-old').value;
  const next = $('#pw-next').value;
  const status = $('#pw-status');
  const button = $('#pw-submit');

  if (next !== $('#pw-again').value) {
    status.textContent = 'The new passwords do not match.';
    toast('The new passwords do not match.', 'error');
    return;
  }
  button.disabled = true;
  button.classList.add('is-busy');
  status.textContent = 'Changing…';
  try {
    const res = await fetch('api/auth/password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ current, next }),
    });
    const data = await res.json();
    if (!data.ok) {
      status.textContent = data.error;
      toast(data.error, 'error', 8000);
      return;
    }
    // The change issued a fresh session, and with it a fresh write token.
    writeToken.set(data.token);
    const others = Number(data.otherSessionsSignedOut) || 0;
    toast(others
      ? `Password changed. ${others} other device${others === 1 ? '' : 's'} signed out.`
      : 'Password changed.', 'success', 7000);
    status.textContent = '';
    $('#pw-old').value = '';
    $('#pw-next').value = '';
    $('#pw-again').value = '';
  } catch (err) {
    status.textContent = err.message;
    toast(err.message, 'error', 8000);
  } finally {
    button.disabled = false;
    button.classList.remove('is-busy');
  }
}

/* --------------------------------------------------- quick access (server) */

/**
 * Links to things that are NOT on this box.
 *
 * Kept on the server, unlike the Launcher's custom items. The two look
 * similar and are not: hiding a launcher tile is one browser's view of the
 * apps here, while a bookmark to a tracker is a fact about the setup and
 * belongs on the phone too.
 */
async function loadBookmarks() {
  try {
    state.bookmarks = (await (await fetch('api/bookmarks')).json()).items || [];
  } catch {
    state.bookmarks = [];
  }
  renderQuickAccess();
  renderQuickEditor();
}

function renderQuickAccess() {
  const card = $('#links-panel');
  const row = $('#links-row');
  if (!card || !row) return;
  const items = state.bookmarks || [];

  // Hidden rather than empty: a card that says "no bookmarks" is a card
  // asking to be tidied away, on the page someone looks at every day.
  card.hidden = items.length === 0;
  if (!items.length) return;

  // The subtitle is the group. It was being printed under every name, which
  // made "Private Tracker" appear five times and said nothing about any one
  // of them; as a tab it is written once and does some work. What goes under
  // the name instead is the address, which is different for every link — and
  // is the only way to tell PVE-Best from PVE-Master.
  const groups = [];
  for (const b of items) {
    const label = (b.subtitle || '').trim() || 'Other';
    let g = groups.find((x) => x.label === label);
    if (!g) groups.push((g = { label, items: [] }));
    g.items.push(b);
  }

  const tabs = $('#links-tabs');
  const many = groups.length > 1;
  // One group is not a choice, so it gets no tabs and the total goes back in
  // the head. With tabs, each says its own count and the sum is arithmetic.
  tabs.hidden = !many;
  $('#links-count').textContent = many ? '' : `${items.length}`;
  if (!groups.some((g) => g.label === state.linkTab)) state.linkTab = groups[0].label;

  tabs.innerHTML = !many ? '' : groups.map((g) => `
    <button type="button" role="tab" class="link-tab${g.label === state.linkTab ? ' is-on' : ''}"
      aria-selected="${g.label === state.linkTab}" data-link-tab="${escapeHtml(g.label)}">
      ${escapeHtml(g.label)}<b class="mono">${g.items.length}</b></button>`).join('');

  const shown = (groups.find((g) => g.label === state.linkTab) || groups[0]).items;
  row.innerHTML = shown.map((b) => `<a class="link-card" href="${escapeHtml(b.url)}" target="_blank" rel="noopener noreferrer"
        title="${escapeHtml(b.url)}">
        <span class="link-art">${iconArt(b.icon, monogram(b.name))}</span>
        <span class="link-text">
          <span class="link-name">${escapeHtml(b.name)}</span>
          <span class="link-sub mono">${escapeHtml(hostOf(b.url))}</span>
        </span>
      </a>`).join('');
}

/** The part of a link's address worth showing: the host, and a port if it has one. */
function hostOf(url) {
  try {
    const u = new URL(String(url), location.href);
    return u.port ? `${u.hostname}:${u.port}` : u.hostname;
  } catch (err) {
    return String(url || '').replace(/^https?:\/\//, '').split('/')[0];
  }
}

function renderQuickEditor() {
  const list = $('#quick-editor-list');
  if (!list) return;
  const items = state.bookmarks || [];
  $('#quick-editor-summary').textContent = items.length ? `${items.length} of ${state.bookmarkMax || 60}` : 'none yet';

  list.innerHTML = items.map((b, i) => `
    <div class="list-row">
      ${editorIcon(b.icon, b.name)}
      <span class="list-main">
        <span class="list-name">${escapeHtml(b.name)}${b.subtitle ? `<span class="list-badge">${escapeHtml(b.subtitle)}</span>` : ''}</span>
        <span class="list-meta">${escapeHtml(b.url)}</span>
      </span>
      <span class="list-actions">
        <button type="button" class="button is-small" data-quick-up="${escapeHtml(b.id)}"${i === 0 ? ' disabled' : ''} title="Move up">↑</button>
        <button type="button" class="button is-small" data-quick-down="${escapeHtml(b.id)}"${i === items.length - 1 ? ' disabled' : ''} title="Move down">↓</button>
        <button type="button" class="button is-small" data-quick-edit="${escapeHtml(b.id)}">Edit</button>
        <button type="button" class="button is-small is-danger" data-quick-delete="${escapeHtml(b.id)}">Delete</button>
      </span>
    </div>`).join('') || '<p class="empty">No links yet — add one below.</p>';
}

function quickFormMode(item) {
  const form = $('#quick-form');
  form.reset();
  form.elements.id.value = item ? item.id : '';
  form.elements.name.value = item ? item.name : '';
  form.elements.subtitle.value = item ? item.subtitle || '' : '';
  form.elements.url.value = item ? item.url : '';
  form.elements.icon.value = item ? item.icon || '' : '';
  $('#quick-form-title').textContent = item ? `Edit ${item.name}` : 'Add a link';
  $('#quick-save').textContent = item ? 'Save' : 'Add link';
  $('#quick-cancel').hidden = !item;
  $('#quick-status').textContent = '';
}

async function quickCall(path, body, okMessage) {
  const status = $('#quick-status');
  status.textContent = 'Saving…';
  try {
    const res = await fetch(`api/bookmarks${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!data.ok) {
      toast(data.error, 'error', 10000);
      status.textContent = data.error;
      return false;
    }
    if (okMessage) toast(okMessage, 'success');
    status.textContent = '';
    await loadBookmarks();
    return true;
  } catch (err) {
    toast(err.message, 'error', 8000);
    status.textContent = err.message;
    return false;
  }
}

async function submitQuickForm(event) {
  event.preventDefault();
  const form = $('#quick-form');
  const body = Object.fromEntries(new FormData(form).entries());
  const editing = !!body.id;
  if (await quickCall('', body, editing ? `${body.name} updated.` : `${body.name} added to Quick access.`)) {
    quickFormMode(null);
  }
}

/** Swap a bookmark with its neighbour and persist the whole order. */
function moveBookmark(id, delta) {
  const items = [...(state.bookmarks || [])];
  const at = items.findIndex((b) => b.id === id);
  const to = at + delta;
  if (at === -1 || to < 0 || to >= items.length) return undefined;
  [items[at], items[to]] = [items[to], items[at]];
  // Render immediately so the list does not appear to lag the click, then
  // persist; loadBookmarks() re-reads the server's answer either way.
  state.bookmarks = items;
  renderQuickEditor();
  renderQuickAccess();
  return quickCall('/reorder', { ids: items.map((b) => b.id) }, null);
}

/* ------------------------------------------------- launcher contents (local) */

/**
 * What the Launcher shows is a VIEW preference, so it lives in this browser.
 *
 * Hiding an app does not stop it, and a personal link to a router is not a
 * fact about this box -- neither belongs in server state that every device
 * and every backup then carries. The App Library editor is the opposite case
 * and is stored on the server.
 */
const LAUNCHER_KEY = 'homebox-launcher-v1';
const EMPTY_LAUNCHER_PREFS = { hidden: [], custom: [], overrides: {} };

function readLauncherPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(LAUNCHER_KEY) || '{}');
    return {
      hidden: Array.isArray(raw.hidden) ? raw.hidden.filter((k) => typeof k === 'string') : [],
      custom: Array.isArray(raw.custom) ? raw.custom.filter((c) => c && c.name && c.url) : [],
      overrides: raw.overrides && typeof raw.overrides === 'object' ? raw.overrides : {},
    };
  } catch {
    // A private window, cleared site data, or storage the browser refuses to
    // open. The Launcher must still render, just without customisation.
    return { ...EMPTY_LAUNCHER_PREFS };
  }
}

function writeLauncherPrefs(prefs) {
  state.launcherPrefs = prefs;
  try {
    localStorage.setItem(LAUNCHER_KEY, JSON.stringify(prefs));
  } catch {
    toast('This browser will not let the page save settings, so the change is only until reload.', 'warning', 8000);
  }
  renderLauncher(state.modules);
  renderLauncherEditor();
}

/** Stable key for a detected tile: a service name is only unique per module. */
const tileKey = (moduleId, serviceName) => `${moduleId}:${serviceName}`;

function renderLauncherEditor() {
  const list = $('#launcher-editor-list');
  if (!list) return;
  const prefs = state.launcherPrefs;
  const hidden = new Set(prefs.hidden);

  const detected = [];
  for (const mod of state.modules) {
    if (!mod.installed) continue;
    for (const svc of mod.services) {
      if (svc.internal || !svc.url) continue;
      const key = tileKey(mod.id, svc.name);
      const over = prefs.overrides[key] || {};
      detected.push({
        key,
        name: over.name || svc.friendly_name,
        url: svc.url,
        // The same order the Launcher itself resolves: a per-browser override
        // first, then the service's own icon, then the module's emoji.
        icon: over.icon || svc.icon || (mod.theme && mod.theme.emoji),
        hidden: hidden.has(key),
        edited: !!(over.name || over.icon),
        custom: false,
      });
    }
  }
  const custom = prefs.custom.map((c) => ({ ...c, key: c.id, custom: true, hidden: false, edited: false }));
  const rows = [...detected, ...custom];

  $('#launcher-editor-summary').textContent = rows.length
    ? `${rows.length - hidden.size} shown · ${custom.length} custom`
    : 'nothing installed yet';

  if (!rows.length) {
    list.innerHTML = '<p class="empty">Nothing to show yet — install an app, or add a link below.</p>';
    return;
  }

  list.innerHTML = rows.map((r) => {
    const source = r.custom ? 'Custom link'
      : r.hidden ? 'Hidden from Launcher'
        : r.edited ? 'Renamed here' : 'Detected automatically';
    const actions = r.custom
      ? `<button type="button" class="button is-small" data-launcher-edit="${escapeHtml(r.key)}">Edit</button>
         <button type="button" class="button is-small is-danger" data-launcher-delete="${escapeHtml(r.key)}">Delete</button>`
      : `<button type="button" class="button is-small" data-launcher-rename="${escapeHtml(r.key)}">Rename</button>
         <button type="button" class="button is-small" data-launcher-toggle="${escapeHtml(r.key)}">${r.hidden ? 'Restore' : 'Hide'}</button>`;
    return `<div class="list-row${r.hidden ? ' is-off' : ''}">
      ${editorIcon(r.icon, r.name)}
      <span class="list-main">
        <span class="list-name">${escapeHtml(r.name)}</span>
        <span class="list-meta">${escapeHtml(source)} · ${escapeHtml(r.url)}</span>
      </span>
      <span class="list-actions">${actions}</span>
    </div>`;
  }).join('');
}

/** Put the form into "edit this one" mode, or back to "add a new one". */
function launcherFormMode(item) {
  $('#launcher-form-title').textContent = item ? `Edit ${item.name}` : 'Add a custom item';
  $('#launcher-submit').textContent = item ? 'Save' : 'Add to Launcher';
  $('#launcher-cancel').hidden = !item;
  $('#launcher-add-form').dataset.editing = item ? item.key : '';
  $('#launcher-name').value = item ? item.name || '' : '';
  $('#launcher-address').value = item ? item.url || '' : '';
  $('#launcher-icon').value = item ? item.icon || '' : '';
  // A rename targets a detected app, whose address belongs to the module.
  $('#launcher-address').disabled = !!(item && item.detected);
  $('#launcher-editor-status').textContent = '';
}

function submitLauncherForm(event) {
  event.preventDefault();
  const prefs = state.launcherPrefs;
  const editing = $('#launcher-add-form').dataset.editing;
  const name = $('#launcher-name').value.trim();
  const url = $('#launcher-address').value.trim();
  const icon = $('#launcher-icon').value.trim();
  if (!name) return;

  if (editing && editing.includes(':')) {
    prefs.overrides[editing] = { name, icon };
  } else if (editing) {
    const item = prefs.custom.find((c) => c.id === editing);
    if (item) Object.assign(item, { name, url, icon });
  } else {
    if (!url) return;
    prefs.custom.push({ id: `custom-${Date.now().toString(36)}`, name, url, icon });
  }
  writeLauncherPrefs(prefs);
  launcherFormMode(null);
  toast(editing ? 'Launcher updated.' : `${name} added to the Launcher.`, 'success');
}

/* ------------------------------------------------ app store contents (server) */

async function loadCatalog() {
  try {
    state.catalog = await (await fetch('api/catalog')).json();
  } catch {
    state.catalog = { overrides: {} };
  }
  renderCatalogEditor();
}

function renderCatalogEditor() {
  const list = $('#catalog-editor-list');
  if (!list || !state.catalog) return;
  const overrides = state.catalog.overrides || {};

  list.innerHTML = state.modules.map((m) => {
    const edited = !!overrides[m.id];
    const badge = m.user_created ? '<span class="list-badge">Added here</span>'
      : edited ? '<span class="list-badge is-edited">Edited</span>' : '';
    return `<div class="list-row">
      ${editorIcon(m.icon || (m.theme && m.theme.emoji), m.title)}
      <span class="list-main">
        <span class="list-name">${escapeHtml(m.title)}${badge}</span>
        <span class="list-meta">${escapeHtml(m.tagline || m.id)}</span>
      </span>
      <span class="list-actions">
        <button type="button" class="button is-small" data-catalog-edit="${escapeHtml(m.id)}">Edit</button>
        ${edited ? `<button type="button" class="button is-small" data-catalog-reset="${escapeHtml(m.id)}">Reset</button>` : ''}
        ${m.user_created ? `<button type="button" class="button is-small is-danger" data-catalog-delete="${escapeHtml(m.id)}">Delete</button>` : ''}
      </span>
    </div>`;
  }).join('') || '<p class="empty">No modules found.</p>';
}

/**
 * Open the form. With a module, it edits text only: image and ports are what
 * the compose file already runs, and changing them here would describe an app
 * that is not the one installed.
 */
function catalogFormMode(mod) {
  const form = $('#catalog-form');
  // Filled from the live list rather than hard-coded: free text here is what
  // let "Network" be saved instead of "network", which put the app in no
  // group at all. A picker cannot produce a category that does not exist.
  $('#catalog-category').innerHTML = state.categories
    .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.label)}</option>`).join('');
  form.hidden = false;
  form.reset();
  form.elements.id.value = mod ? mod.id : '';
  $('#catalog-form-title').textContent = mod ? `Edit ${mod.title}` : 'Add an application';
  $('#catalog-save').textContent = mod ? 'Save changes' : 'Add application';
  form.querySelector('.only-new').hidden = !!mod;
  for (const el of form.querySelectorAll('.only-new input')) el.required = !mod;

  if (mod) {
    form.elements.name.value = mod.title || '';
    form.elements.tagline.value = mod.tagline || '';
    form.elements.description.value = mod.description || '';
    form.elements.category.value = mod.category || '';
    form.elements.ramMb.value = parseInt(String(mod.ram || '').replace(/[^0-9]/g, ''), 10) || 256;
    form.elements.tips.value = (mod.tips || []).join('\n');
    form.elements.icon.value = mod.icon || (mod.theme && mod.theme.emoji) || '';
  }
  $('#catalog-status').textContent = '';
  form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function submitCatalogForm(event) {
  event.preventDefault();
  const form = $('#catalog-form');
  const body = Object.fromEntries(new FormData(form).entries());
  const editing = !!body.id;
  const button = $('#catalog-save');
  button.disabled = true;
  $('#catalog-status').textContent = 'Saving…';
  try {
    const res = await fetch(editing ? 'api/catalog/override' : 'api/catalog/app', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!data.ok) {
      toast(data.error, 'error', 10000);
      $('#catalog-status').textContent = data.error;
      return;
    }
    toast(editing ? `${body.name} updated — it reads that way everywhere now.`
      : `${body.name} added. Install it from the App Library.`, 'success', 7000);
    form.hidden = true;
    await loadModules();
    await loadCatalog();
  } catch (err) {
    toast(err.message, 'error', 8000);
  } finally {
    button.disabled = false;
    $('#catalog-status').textContent = '';
  }
}

async function catalogCall(path, id, okMessage) {
  try {
    const res = await fetch(`api/catalog/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    const data = await res.json();
    if (!data.ok) { toast(data.error, 'error', 10000); return; }
    toast(okMessage, 'success');
    await loadModules();
    await loadCatalog();
  } catch (err) {
    toast(err.message, 'error', 8000);
  }
}

/* ------------------------------------------------------------- settings */

function showSettingsTab(tab) {
  state.settingsTab = tab;
  $$('.subnav-item').forEach((b) => b.classList.toggle('is-current', b.dataset.stab === tab));
  $$('.subpage').forEach((p) => p.classList.toggle('is-shown', p.dataset.stabPanel === tab));
  renderTabBand(tab);
}

/**
 * Everything below renders from data already on the page — the live summary
 * and the module list. No panel makes its own request, so switching tabs is
 * instant and nothing here can be stale in a way the rest of the UI is not.
 */
function renderSettings() {
  const summary = state.summary;
  if (!summary) return;
  const cfg = summary.config || {};
  const host = summary.host.address;

  // --- Configuration ---
  // The Paths list and the ASCII tree that used to be drawn here said every
  // folder twice. What is left is the band at the top of the identity design;
  // the editor carries the same facts under its group list.
  renderTabBand();

  // --- Network ---
  const netGrid = $('#settings-net-facts');
  if (netGrid) {
    const n = summary.network || {};
    netGrid.innerHTML = [
      ['Hostname', summary.host.name],
      ['Dashboard', n.dashboard],
      ['Proxy', n.proxy],
      ['Docker networks', n.networks],
    ].map(([label, value]) => factHtml(label, value == null ? '—' : value)).join('');
  }

  const portsBody = $('#ports-body');
  if (portsBody) {
    const rows = [];
    for (const mod of state.modules) {
      for (const c of mod.containers) {
        const svc = mod.services.find((x) => x.name === c.service);
        for (const port of c.ports) rows.push({ port, app: svc ? svc.friendly_name : mod.title, container: c.name });
      }
    }
    rows.sort((a, b) => a.port - b.port);
    $('#ports-meta').textContent = `${rows.length} published`;
    portsBody.innerHTML = rows.map((r) => `
      <tr>
        <td class="cell-strong mono"><a class="linkish" href="http://${escapeHtml(host)}:${r.port}" target="_blank" rel="noopener noreferrer">${r.port}</a></td>
        <td>${escapeHtml(r.app)}</td>
        <td class="cell-muted">${escapeHtml(r.container)}</td>
      </tr>`).join('') || '<tr><td colspan="3" class="cell-muted">Nothing published yet.</td></tr>';
  }

  // --- Passwords ---
  const secretsBody = $('#secrets-body');
  if (secretsBody) {
    // One row per VALUE, not per app that reads one.
    //
    // .env is a single file for the whole box, so a key declared by six
    // modules is six rows for one password. PUID was listed six times and
    // HB_QBIT_PASS twice — once for the old Media Stack and once for the
    // qBittorrent module that replaced it — which read as duplicates rather
    // than as what it is: apps sharing a value.
    //
    // Only what is installed, and only what the module calls a secret. An app
    // that was never installed has nothing in .env to show, and a user ID or
    // a URL is a setting; Configuration edits those.
    const byKey = new Map();
    for (const mod of state.modules) {
      if (!mod.installed) continue;
      for (const v of mod.envVarDetails || []) {
        if (v.type !== 'secret') continue;
        if (!byKey.has(v.name)) byKey.set(v.name, { name: v.name, owner: mod.id, apps: [] });
        byKey.get(v.name).apps.push(mod.title);
      }
    }
    const rows = [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
    const shared = rows.filter((r) => r.apps.length > 1).length;
    $('#secrets-meta').textContent = rows.length
      ? `${rows.length} password${rows.length === 1 ? '' : 's'}${shared ? `, ${shared} shared` : ''}`
      : '';
    // The value, not a command to go and run. This page used to list the
    // names and tell you to SSH in — which meant the answer to "what is my
    // qBittorrent password" was never on the screen showing your passwords.
    // /api/config already returns these behind the same session gate.
    secretsBody.innerHTML = rows.map((r) => `
      <tr>
        <td class="cell-strong mono">${escapeHtml(r.name)}</td>
        <td class="cell-muted">${escapeHtml(r.apps.join(', '))}</td>
        <td class="cell-muted">
          <span class="masked" data-secret="${escapeHtml(r.owner)}:${escapeHtml(r.name)}">
            <span class="masked-dots">••••••••</span>
            <button type="button" class="button is-small reveal">Show</button>
          </span>
        </td>
      </tr>`).join('') || '<tr><td colspan="3" class="cell-muted">No installed app has a generated password.</td></tr>';
  }

  // --- Monitoring ---
  const m = summary.metrics;
  const monHost = $('#monitoring-host');
  if (monHost) {
    monHost.innerHTML = kvRows([
      ['CPU', m.cpu == null ? '-' : `${m.cpu}% of ${m.cores} cores`],
      ['Memory', `${bytes(m.memory.used)} of ${bytes(m.memory.total)} (${m.memory.percent}%)`],
      ['Disk', m.disk.percent == null ? '-' : `${bytes(m.disk.used)} of ${bytes(m.disk.total)} (${m.disk.percent}%)`],
      ['Uptime', duration(m.uptime)],
      ['Load', m.load.join('  ')],
    ]);
  }
  const monHealth = $('#monitoring-health');
  if (monHealth) {
    const all = state.modules.flatMap((x) => x.containers);
    const count = (fn) => all.filter(fn).length;
    $('#monitoring-meta').textContent = `${all.length} containers`;
    monHealth.innerHTML = `
      ${statRow('Healthy', count((c) => c.state === 'healthy'), 'good')}
      ${statRow('Running (no health check)', count((c) => c.state === 'running'))}
      ${statRow('Starting', count((c) => c.state === 'starting'), 'warn')}
      ${statRow('Unhealthy', count((c) => c.state === 'unhealthy'), count((c) => c.state === 'unhealthy') ? 'warn' : '')}
      ${statRow('Stopped', count((c) => c.state === 'stopped'))}`;
  }
  const monModule = $('#monitoring-module');
  if (monModule) {
    const mon = state.modules.find((x) => x.id === 'monitoring');
    if (!mon) {
      monModule.innerHTML = '';
    } else if (mon.installed) {
      const svc = mon.services.find((x) => x.url);
      monModule.innerHTML = `<p class="help">Uptime Kuma is installed. It is what warns you when something goes down while this page is closed.</p>
        ${svc ? `<div class="action-row"><a class="button is-primary" href="${escapeHtml(svc.url)}" target="_blank" rel="noopener noreferrer">Open Uptime Kuma</a></div>` : ''}`;
    } else {
      monModule.innerHTML = `<p class="help">No alerts are set up. This page shows a problem only while you have it open; the Monitoring module can notify you instead.</p>
        <div class="action-row"><button type="button" class="button is-primary" data-action="install" data-id="monitoring">Install Monitoring</button></div>`;
    }
  }

}

function kvRows(pairs) {
  return pairs.map(([label, value]) => `
    <dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value == null ? '-' : String(value))}</dd>`).join('');
}

/** A label and a value on one line, with an optional good/warn colour. */
function statRow(label, value, level) {
  return `<div class="stat-row">
    <span class="stat-key">${escapeHtml(label)}</span>
    <span class="stat-val"${level ? ` data-level="${escapeHtml(level)}"` : ''}>${escapeHtml(String(value))}</span>
  </div>`;
}

/* ---------------------------------------------------------------- sheet */

/**
 * Where an app comes from, under its description: the project, its own docs,
 * its licence. The description above is theirs, so this is the credit for it
 * — and the docs link is how to use the app, which the project explains
 * better and keeps more current than a note here would.
 */
function sheetSource(mod) {
  const link = (href, label) => `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)} ↗</a>`;
  const parts = [
    mod.source ? link(mod.source, 'Project') : '',
    mod.docs ? link(mod.docs, 'Docs') : '',
    mod.license ? `${escapeHtml(mod.license)} licence` : '',
  ].filter(Boolean);
  return parts.length ? `<p class="sheet-source">${parts.join(' · ')}</p>` : '';
}

function openModule(id) {
  const mod = state.modules.find((m) => m.id === id);
  if (!mod) return;
  $('#sheet-body').innerHTML = `
    <div class="sheet-head">
      <span class="sheet-art">${iconArt(mod.icon || (mod.theme && mod.theme.emoji), monogram(mod.title, mod.theme && mod.theme.color))}</span>
      <div>
        <h2>${escapeHtml(mod.title)}</h2>
        <p class="sheet-tagline">${escapeHtml(mod.tagline)}</p>
      </div>
    </div>
    <div class="sheet-badges">
      <span class="badge" data-status="${escapeHtml(mod.status)}">${escapeHtml(STATUS_LABEL[mod.status] || mod.status)}</span>
      ${mod.ram ? `<span class="badge">${escapeHtml(mod.ram)} memory</span>` : ''}
      ${mod.required ? '<span class="badge badge-core">base system</span>' : ''}
    </div>
    <p class="text">${escapeHtml(mod.description)}</p>
    ${sheetSource(mod)}

    <div class="action-row" id="sheet-actions">${actionsFor(mod)}
      ${mod.installed ? `<button type="button" class="button" data-action="update" data-id="${escapeHtml(mod.id)}">Pull updates</button>` : ''}
    </div>

    ${mod.installed && !mod.required ? `
      <h3>Removing it</h3>
      <p class="help">Removing deletes the containers and keeps this app's settings and data in
        <code class="mono">${escapeHtml(mod.dir)}/config</code>, so a reinstall continues where it stopped.
        Removing and erasing deletes that folder too. That cannot be undone.</p>
      <div class="action-row">
        <button type="button" class="button is-danger" data-action="remove" data-id="${escapeHtml(mod.id)}">Remove</button>
        <button type="button" class="button is-danger-solid" data-action="purge" data-id="${escapeHtml(mod.id)}">Remove and erase data</button>
      </div>` : ''}

    <h3>What it runs</h3>
    ${mod.services.map((s) => `
      <div class="sheet-row">
        <span class="sheet-row-art">${iconHtml(s.icon || mod.icon, s.friendly_name, mod.theme)}</span>
        <span class="sheet-row-main">
          <span class="sheet-row-name">${escapeHtml(s.friendly_name)}</span>
          <span class="sheet-row-desc">${escapeHtml(s.description || (s.internal ? 'internal service' : s.name))}</span>
        </span>
        ${s.container ? `<span class="state-pill" data-state="${escapeHtml(s.container.state)}">${escapeHtml(s.container.state)}</span>` : ''}
        ${s.url ? `<a class="button is-small module-app-open" href="${escapeHtml(s.url)}" target="_blank"
          rel="noopener noreferrer" title="Open ${escapeHtml(s.friendly_name)}">Open</a>` : ''}
      </div>
      ${s.first_login ? `<p class="sheet-note">${escapeHtml(s.first_login)}</p>` : ''}
    `).join('')}

    ${mod.installed ? `
      <h3>Containers</h3>
      ${mod.containers.map((c) => `
        <div class="sheet-row">
          <span class="sheet-row-main">
            <span class="sheet-row-name mono">${escapeHtml(c.name)}</span>
            <span class="sheet-row-desc">${escapeHtml(c.status)}</span>
          </span>
          <span class="state-pill" data-state="${escapeHtml(c.state)}">${escapeHtml(c.state)}</span>
        </div>
        <div class="sheet-row-actions">${containerActions(c, c.state !== 'stopped')}</div>`).join('')}` : ''}

    ${mod.tips.length ? `<h3>${mod.docs ? 'On Podhouse' : 'Setup notes'}</h3><ul class="sheet-tips">${mod.tips.map((t) => `<li>${escapeHtml(t)}</li>`).join('')}</ul>` : ''}

    <h3>Files</h3>
    <dl class="kv">
      <dt>Module</dt><dd>${escapeHtml(mod.dir)}</dd>
      <dt>Category</dt><dd>${escapeHtml(mod.category)}</dd>
      ${mod.hostname ? `<dt>Hostname</dt><dd>${escapeHtml(mod.hostname)}.home</dd>` : ''}
      ${mod.env_vars.length ? `<dt>Secrets</dt><dd>${escapeHtml(mod.env_vars.join(', '))}<br><span class="help">homebox secrets ${escapeHtml(mod.id)}</span></dd>` : ''}
    </dl>

    <div class="run-output" id="run-output" hidden></div>`;
  $('#sheet').hidden = false;
  $('#sheet-backdrop').hidden = false;
  // Not data-module: the document click handler opens a module for anything
  // inside [data-module], so the drawer marked that way swallowed its own
  // close button and reopened itself.
  $('#sheet').dataset.openModule = mod.id;
}

function closeSheet() {
  $('#sheet').hidden = true;
  $('#sheet-backdrop').hidden = true;
  delete $('#sheet').dataset.openModule;
}

/* ---------------------------------------------------------------- actions */

/**
 * "Remove" asks WHICH removal, instead of quietly picking one.
 *
 * Keeping the config directory is the right default — reinstalling then picks
 * up your library, indexers and settings where you left them. But it is also
 * how a broken app stays broken across a reinstall: a bad account, a config
 * pointing at a database that is not there, a half-migrated restore. Someone
 * removing an app to start over got the same app back, and nothing on screen
 * had said the settings survived.
 *
 * Both readings of "remove" are legitimate, so the dialog asks rather than
 * guesses. Unchecked keeps the safe default; checked is one click, and says
 * exactly which directory goes.
 *
 * Resolves to 'remove', 'purge', or null if cancelled.
 */
async function removeDialog(title, id) {
  // Cleared every time, or a box ticked once would silently erase the NEXT
  // app someone removes.
  removeDialog.erase = false;
  const ok = await confirmDialog({
    title: `Remove ${title}?`,
    bodyHtml: `
      <p>Its containers are deleted.</p>
      <label class="erase-option">
        <input type="checkbox" id="remove-erase-box">
        <span>
          <strong>Also erase its settings and data</strong>
          <small>Deletes <code class="mono">modules/${escapeHtml(id)}/config</code> — the app's database,
          its accounts and everything it has learned. Installing it again gives you a brand new app.
          Leave this off and a reinstall picks up exactly where you left off.</small>
        </span>
      </label>`,
    confirmLabel: 'Remove',
    danger: true,
    wide: true,
  });
  if (!ok) return null;
  // Read inside the dialog's lifetime — confirmDialog removes the node before
  // it resolves, so a lookup after this point finds nothing.
  return removeDialog.erase ? 'purge' : 'remove';
}

// The checkbox lives inside a dialog that is gone by the time the promise
// settles, so its state is captured on change.
// Every keystroke in a setting updates the save bar, so the count is right
// before the field loses focus rather than after.
document.addEventListener('input', (event) => {
  if (event.target.closest('#config-groups [data-config-key]')) cfgDirty();
});

document.addEventListener('change', (event) => {
  if (event.target.id === 'remove-erase-box') removeDialog.erase = event.target.checked;
  // One checkbox, one save. The page changes before the round trip finishes,
  // because the checkbox is a claim about the page and it should be true by
  // the time the eye moves back to it.
  const section = event.target.closest('[data-home-section]');
  if (section) {
    const home = { ...((state.prefs && state.prefs.home) || {}) };
    home[section.dataset.homeSection] = section.checked;
    savePrefs({ home });
    if (section.dataset.homeSection === 'weather' && section.checked) loadWeather();
  }
  // Picking a file IS the upload: there is no second "go" button to forget.
  if (event.target.id === 'restore-file') {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';                       // so the same file can be picked again
    uploadArchive(file);
  }
});

async function runAction(id, action) {
  if (state.busy.has(id)) return;
  const mod = state.modules.find((m) => m.id === id);
  const title = mod ? mod.title : id;
  // Confirmation scales with the damage: stopping is reversible, uninstalling
  // loses the containers, erasing loses the data and cannot be undone.
  if (action === 'stop') {
    const ok = await confirmDialog({ title: `Stop ${title}?`, body: 'It stops running. Nothing is deleted.', confirmLabel: 'Stop' });
    if (!ok) return;
  }
  if (action === 'remove') {
    const choice = await removeDialog(title, id);
    if (!choice) return;
    action = choice;   // 'remove' keeps the config directory, 'purge' erases it
  }
  if (action === 'purge') {
    const typed = prompt(`This deletes ${title} AND all of its data. There is no undo.

Type the module name to confirm:`);
    if (typed !== id) return;
  }

  // A pull takes minutes, so the long actions get the live log — the same
  // dialog the Apply-changes flow opens. Without this, installing from the
  // drawer froze a button and said nothing until it was over, which is the
  // exact silence the dialog exists to remove. Start/stop/restart take
  // seconds and stay on the toast path, where a modal would just be noise.
  const LONG_VERB = { install: 'Installing', update: 'Updating', remove: 'Removing', purge: 'Erasing' };
  if (LONG_VERB[action]) {
    closeSheet();
    openProgress(`${LONG_VERB[action]} ${title}…`);
    const ok = await runActionStreamed(id, action);
    closeProgress(ok, ok ? 'Done' : 'Something went wrong');
    if (ok) toast(`${title}: ${action} finished.`, 'success');
    else toast(`${title}: ${action} failed — the log in the dialog says why.`, 'error', 12000);
    await loadModules(true);
    return;
  }

  state.busy.add(id);
  renderApps();
  if ($('#sheet').dataset.openModule === id) openModule(id);

  const out = $('#run-output');
  if (out) {
    out.hidden = false;
    out.textContent = `${action}…`;
  }

  try {
    const res = await fetch(`api/modules/${encodeURIComponent(id)}/${encodeURIComponent(action)}`, { method: 'POST' });
    const data = await res.json();
    if (out) {
      out.textContent = data.ok
        ? `${action} finished in ${data.seconds}s\n\n${(data.output || '').trim()}`
        : `${action} failed: ${data.error}\n\n${(data.output || '').trim()}`;
    }
    // The drawer's transcript is the detail; the toast is what someone sees
    // when the action was fired from a card and the drawer is not open.
    if (data.ok) toast(`${title}: ${action} finished in ${data.seconds}s.`, 'success');
    else toast(`${title}: ${action} failed — ${data.error}`, 'error', 12000);
  } catch (err) {
    if (out) out.textContent = `${action} failed: ${err.message}`;
    toast(`${title}: ${action} failed — ${err.message}`, 'error', 8000);
  } finally {
    state.busy.delete(id);
    await loadModules(true);
    if ($('#sheet').dataset.openModule === id) {
      const keep = out ? out.textContent : null;
      openModule(id);
      if (keep) {
        const fresh = $('#run-output');
        fresh.hidden = false;
        fresh.textContent = keep;
      }
    }
  }
}

/* ----------------------------------------------------------------- data */

let modulesPromise = null;
let modulesLoadedAt = 0;

function loadModules(force = false) {
  if (!force && modulesPromise && Date.now() - modulesLoadedAt < 8000) return modulesPromise;
  modulesLoadedAt = Date.now();
  modulesPromise = fetch('api/modules')
    .then((r) => r.json())
    .then((data) => {
      state.modules = data.modules || [];
      state.unclaimed = data.unclaimed || [];
      state.categories = data.categories || [];
      state.host = data.host || state.host;
      state.containers = state.modules.flatMap((m) => m.containers).concat(state.unclaimed);
      // The sidebar's strip has one cell per installed app, and this is the
      // list it counts; without the redraw it sits empty until the next summary.
      if (state.summary) renderSideHero(state.summary);
      renderCategories();
      renderApps();
      renderLogPicker();
      renderLauncher(state.modules);
      renderModuleErrors(data.errors || []);
      renderSettings();
      // The two content editors list modules too, and they follow the same
      // rule as the rest of Settings: rendered from data already on the page,
      // so switching sub-tabs is instant and no panel can be stale on its own.
      renderLauncherEditor();
      renderCatalogEditor();
      return data;
    })
    .catch((err) => {
      // Said in the console, not swallowed: a render that throws here leaves
      // half the page empty, and without this there is no trace of why.
      console.error('[homebox] module list could not be shown:', err);
      return null;
    });
  return modulesPromise;
}

function renderModuleErrors(errors) {
  const card = $('#module-errors-card');
  if (!errors.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  $('#module-errors').innerHTML = errors
    .map((e) => `<li><strong>${escapeHtml(e.module || 'modules')}</strong>: ${escapeHtml(e.error)}</li>`).join('');
}

function applySummary(summary) {
  state.summary = summary;
  // The server is the authority on what is mid-install: a page opened after
  // an install started should still show it as busy.
  state.busy = new Set(summary.busy || []);
  renderSideMeters(summary);
  renderTopbar(summary);
  renderHealth(summary);
  renderSayStatus(summary);
  renderNeeds(summary.needs);
  if (state.modules.length) renderStoreStats();
  renderSettings();
  renderBackupTile(summary);
  renderInstallInfo(summary);
}

/* ----------------------------------------------------------- customize */

/**
 * The sections of this page a person can switch off, in the order Customize
 * lists them. The names match HOME_SECTIONS in server.js; anything else the
 * server drops on the way in, so a typo here fails quietly rather than
 * writing a preference nothing reads.
 *
 * Status is not on the list. A page that can be emptied is a page someone can
 * hide the answer to "is my server OK" behind, and that answer is the reason
 * this dashboard exists.
 */
const HOME_SECTIONS = [
  { id: 'welcome', label: 'Welcome' },
  { id: 'weather', label: 'Weather' },
  { id: 'apps', label: 'Your apps' },
  { id: 'links', label: 'Links' },
  { id: 'pulse', label: 'Right now' },
];

/** Which sections the stored preferences switch off, as one attribute. */
function applyHomeSections() {
  const screen = $('#screen-home');
  if (!screen) return;
  const home = (state.prefs && state.prefs.home) || {};
  const off = HOME_SECTIONS.filter((s) => home[s.id] === false).map((s) => s.id);
  if (off.length) screen.dataset.off = off.join(' ');
  else delete screen.dataset.off;

  const list = $('#customize-list');
  if (!list) return;
  list.innerHTML = HOME_SECTIONS.map((s) => `
    <label class="cust-row">
      <input type="checkbox" data-home-section="${escapeHtml(s.id)}"${home[s.id] === false ? '' : ' checked'}>
      <span>${escapeHtml(s.label)}</span>
    </label>`).join('');
}

/** Open or shut the Customize panel. */
function customizeOpen(open) {
  const button = $('#customize-open');
  const pop = $('#customize-pop');
  if (!button || !pop) return;
  pop.hidden = !open;
  button.setAttribute('aria-expanded', open ? 'true' : 'false');
}

/* The greeting is written in index.html and never changes, so nothing
   renders it any more. It used to carry the status sentence and two rows of
   figures; every one of those facts is repeated in the tiles below it, in the
   sidebar meters, or on Reports, and a fault has the Status tile — which owns
   both the words and the button that fixes it. */

function renderInstallInfo(summary) {
  $('#install-info').innerHTML = `
    <dt>Podhouse</dt><dd>v${escapeHtml(summary.version)}</dd>
    <dt>Host</dt><dd>${escapeHtml(summary.host.name)} (${escapeHtml(summary.host.address)})</dd>
    <dt>Docker</dt><dd>${summary.docker ? escapeHtml(`${summary.docker.version} · API ${summary.docker.apiVersion}`) : 'socket unreachable'}</dd>
    <dt>Apps</dt><dd>${summary.counts.installed} installed of ${summary.counts.modules} available</dd>
    <dt>Containers</dt><dd>${summary.counts.running} running of ${summary.counts.containers}</dd>`;
}

function connect() {
  const source = new EventSource('api/events');
  const dot = $('#conn');

  source.addEventListener('summary', (event) => {
    // A live connection is the normal case, and saying so costs a word and a
    // dot in the corner of every page. It shows itself by going away.
    dot.dataset.state = 'up';
    dot.hidden = true;
    $('.conn-text', dot).textContent = 'connected';
    applySummary(JSON.parse(event.data));
  });

  source.addEventListener('activity', () => {
    // The feed is small and the server keeps the tail; re-fetching is simpler
    // than merging one event into a list that may have scrolled.
    fetch('api/activity?limit=80').then((r) => r.json()).then((d) => renderActivity(d.entries)).catch(() => {});
  });

  source.onerror = () => {
    dot.dataset.state = 'down';
    dot.hidden = false;
    $('.conn-text', dot).textContent = 'reconnecting';
  };
}

/* ------------------------------------------------------------ preferences */

/* The Appearance choices. Each id has a matching [data-theme] or
   [data-accent] block in css/homebox.css, and server.js accepts only these. */
const THEMES = [
  { id: 'dark', label: 'Dark' },
  { id: 'midnight', label: 'Midnight' },
  { id: 'dim', label: 'Dim' },
  { id: 'light', label: 'Light' },
];

const ACCENTS = [
  { id: 'orange', label: 'Orange' },
  { id: 'blue', label: 'Blue' },
  { id: 'violet', label: 'Violet' },
  { id: 'teal', label: 'Teal' },
  { id: 'green', label: 'Green' },
  { id: 'amber', label: 'Amber' },
  { id: 'rose', label: 'Rose' },
];

/* Photos behind the page. Each id has a file in public/backgrounds and a
   [data-bg] block in css/homebox.css; server.js accepts only these. */
const BACKGROUNDS = [
  { id: 'none', label: 'None' },
  { id: 'milky-way', label: 'Milky Way' },
  { id: 'fog', label: 'Fog' },
  { id: 'aurora', label: 'Aurora' },
];

function applyPrefs(prefs) {
  state.prefs = prefs;
  document.documentElement.dataset.theme = prefs.theme;
  document.documentElement.dataset.accent = prefs.accent;
  document.documentElement.dataset.bg = prefs.background || 'none';
  // Remembered in this browser too, so the sign-in screen — shown before the
  // server will hand out prefs — can wear the same picture.
  try { localStorage.setItem('hb-bg', document.documentElement.dataset.bg); } catch { /* private window */ }
  renderChoices();
  renderInsightToggles();
  applyHomeSections();
  applyHomeLayout();
  // A panel that was just switched off should leave the card now, not at the
  // next poll — the checkbox is a claim about the page and it should be true
  // by the time the eye moves back to it.
  if (insightsData) renderInsights(insightsData);
  else if (insightsOn()) loadInsights();
}

/** The Settings checkboxes, from whatever the server actually stored. */
function renderInsightToggles() {
  const i = (state.prefs && state.prefs.insights) || {};
  const set = (sel, value) => { const el = $(sel); if (el) el.checked = value !== false; };
  set('#live-enabled', i.enabled);
}

function saveInsightPrefs() {
  savePrefs({ insights: { enabled: $('#live-enabled').checked } });
}

/**
 * The Appearance buttons. Each preview carries its own data-theme or
 * data-accent attribute, so the same CSS that colours the page colours the
 * preview — there is no second copy of the palette to drift.
 */
function renderChoices() {
  const themeBox = $('#theme-choices');
  const accentBox = $('#accent-choices');
  if (!themeBox || !accentBox) return;

  const choice = (kind, item, current) => `
    <button type="button" class="choice${item.id === current ? ' is-chosen' : ''}"
      data-${kind}-value="${escapeHtml(item.id)}" aria-pressed="${item.id === current}">
      <span class="choice-preview" data-${kind}="${escapeHtml(item.id)}"><i></i><i></i></span>
      <span class="choice-name">${escapeHtml(item.label)}</span>
    </button>`;

  themeBox.innerHTML = THEMES.map((t) => choice('theme', t, state.prefs.theme)).join('');
  accentBox.innerHTML = ACCENTS.map((a) => choice('accent', a, state.prefs.accent)).join('');

  const bgBox = $('#bg-choices');
  if (bgBox) {
    const current = state.prefs.background || 'none';
    bgBox.innerHTML = BACKGROUNDS.map((b) => `
      <button type="button" class="choice${b.id === current ? ' is-chosen' : ''}"
        data-bg-value="${escapeHtml(b.id)}" aria-pressed="${b.id === current}">
        <span class="choice-preview bg-preview" data-bg-thumb="${escapeHtml(b.id)}"></span>
        <span class="choice-name">${escapeHtml(b.label)}</span>
      </button>`).join('');
  }
}

async function savePrefs(patch) {
  const next = { ...state.prefs, ...patch };
  applyPrefs(next); // optimistic: the UI should never wait on a round trip
  try {
    await fetch('api/prefs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(next),
    });
  } catch {
    /* appearance is cosmetic; a failed save is not worth an error banner */
  }
}

/* --------------------------------------------------- reset app login */

/**
 * The way back into an app you are locked out of.
 *
 * Each row is one installed service that declares a strategy lib/reset.js
 * implements. An app whose login is already open says so and offers no
 * button — there is nothing to do, and a button that does nothing is worse
 * than no button.
 */
async function loadResets() {
  const list = $('#reset-list');
  if (!list) return;
  try {
    const { apps } = await (await fetch('api/reset')).json();
    $('#reset-meta').textContent = apps.length ? `${apps.length} apps` : '';
    list.innerHTML = apps.length
      ? apps.map((a) => `
          <div class="unlock-row">
            <span class="unlock-art">${iconArt(a.icon, monogram(a.title))}</span>
            <span class="unlock-main">
              <strong>${escapeHtml(a.title)}</strong>
              <small>${escapeHtml(a.available ? a.label : (a.why || 'nothing to reset'))}</small>
            </span>
            ${a.available
              ? `<button type="button" class="button is-small" data-reset="${escapeHtml(a.module)}:${escapeHtml(a.service)}">Reset login</button>`
              : '<span class="unlock-open">open</span>'}
          </div>`).join('')
      : '<p class="empty">None of the installed apps declares a login this build can reset.</p>';
  } catch {
    list.innerHTML = '<p class="empty">Could not read which apps can be reset.</p>';
  }
}

async function resetAppLogin(moduleId, service, title) {
  const ok = await confirmDialog({
    title: `Reset the login for ${title}?`,
    body: `${title} will be restarted with its login turned off, so anyone who can reach its port `
      + 'can use it until you set a new password. Its config file is backed up first, and none of '
      + 'its data is touched. Do this only while you are at the keyboard and can finish the job.',
    confirmLabel: 'Reset login',
    danger: true,
  });
  if (!ok) return;

  openProgress(`Resetting ${title}`);
  let success = false;
  let next = '';
  try {
    const res = await fetch('api/reset', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ module: moduleId, service }),
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const raw of lines) {
        if (!raw.trim()) continue;
        let msg;
        try { msg = JSON.parse(raw); } catch { continue; }
        if (msg.done) { success = msg.ok === true; next = msg.next || ''; }
        else if (typeof msg.line === 'string') progressLine(msg.line);
      }
    }
  } catch (err) {
    progressLine(`ERROR: ${err.message}`);
  }
  closeProgress(success, success ? `${title} is open` : 'Could not reset it');
  if (success && next) toast(next, 'info', 14000);
  loadResets();
}

/* ----------------------------------------------------- remote storage */

/**
 * Attaching a NAS from Settings, instead of from an SSH session.
 *
 * The "Check the NAS" step exists because of one specific failure: a box that
 * is not in the server's export list gets a mount that hangs and then dies
 * with "access denied by server", which reads like a credentials problem and
 * is not one. Asking the server what it exports takes a second and turns that
 * into "add 192.168.1.218 on the NAS" while the form is still open.
 */
let storageMounts = [];

/**
 * Warn when the mountpoint in the form is already in use.
 *
 * The field is pre-filled with /mnt/media_disk because that is the right
 * answer on a fresh box — and the wrong one on a box that already has it,
 * where pressing Mount unmounts and remounts a live library. The script
 * handles it safely; the form should still not invite it.
 */
function checkMountpointCollision() {
  const field = $('#storage-mountpoint');
  const note = $('#storage-collision');
  if (!field || !note) return;
  const target = field.value.trim().replace(/\/+$/, '');
  const clash = storageMounts.includes(target);
  note.hidden = !clash;
  if (clash) {
    note.textContent = `${target} is already mounted. Mounting here again unmounts the current share `
      + 'first — fine if you are repointing it at a different export, but not what you want otherwise.';
  }
}

async function loadStorage() {
  const list = $('#storage-list');
  if (!list) return;
  try {
    const data = await (await fetch('api/storage')).json();
    const mounts = data.mounts || [];
    $('#storage-meta').textContent = mounts.length ? `${mounts.length} mounted` : '';
    // Remember them for the collision check below.
    storageMounts = mounts.map((m) => m.target);
    checkMountpointCollision();

    list.innerHTML = mounts.length
      ? mounts.map((m) => `
          <div class="mount">
            <div class="mount-main">
              <div class="mount-target mono">${escapeHtml(m.target)}</div>
              <div class="mount-source mono">${escapeHtml(m.source)} · ${escapeHtml(m.fstype || '')}${
                m.size ? ` · ${escapeHtml(m.used || '?')} of ${escapeHtml(m.size)} used` : ''}</div>
            </div>
            <button type="button" class="button is-small" data-unmount="${escapeHtml(m.target)}">Detach</button>
          </div>`).join('')
      : '<p class="empty">No network share is mounted on this box.</p>';
  } catch {
    list.innerHTML = '<p class="empty">Could not read what is mounted.</p>';
  }
}

function storageKindChanged() {
  const smb = $('#storage-kind').value === 'cifs';
  $$('.storage-smb').forEach((el) => { el.hidden = !smb; });
  $('#storage-server-row').hidden = smb;
  $('#storage-share-label').textContent = smb ? 'Share' : 'Export path';
  $('#storage-share').placeholder = smb ? '//192.168.1.48/media' : '/mnt/media/media_disk';
  // Probing is an NFS thing — SMB has no equivalent of showmount.
  $('#storage-check').hidden = smb;
  $('#storage-probe').innerHTML = '';
}

async function probeStorage() {
  const box = $('#storage-probe');
  const server = $('#storage-server').value.trim();
  if (!server) { box.innerHTML = '<p class="inline-note is-bad">Enter the NAS address first.</p>'; return; }

  const btn = $('#storage-check');
  btn.disabled = true;
  btn.textContent = 'Asking…';
  box.innerHTML = '';
  try {
    const res = await fetch('api/storage/probe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'nfs', server }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'the probe failed');

    if (!data.exports.length) {
      box.innerHTML = `<p class="inline-note is-bad">${escapeHtml(server)} answered, but exports nothing.</p>`;
      return;
    }
    const me = (data.addresses || []).join(', ') || 'this box';
    box.innerHTML = `
      <p class="inline-note">${escapeHtml(server)} exports these. This box is ${escapeHtml(me)}.</p>
      ${data.exports.map((e) => `
        <div class="export ${e.allowed ? 'is-ok' : 'is-bad'}">
          <button type="button" class="export-pick mono" data-export="${escapeHtml(e.path)}">${escapeHtml(e.path)}</button>
          <span class="export-clients">${e.allowed
            ? 'allowed here'
            : `only for ${escapeHtml(e.clients.join(', '))} — add this box on the NAS first`}</span>
        </div>`).join('')}`;
  } catch (err) {
    box.innerHTML = `<p class="inline-note is-bad">${escapeHtml(err.message)}</p>`;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Check the NAS';
  }
}

async function submitStorageForm(event) {
  event.preventDefault();
  const kind = $('#storage-kind').value;
  const body = {
    kind,
    server: $('#storage-server').value.trim(),
    share: $('#storage-share').value.trim(),
    mountpoint: $('#storage-mountpoint').value.trim(),
    user: $('#storage-user').value.trim(),
    password: $('#storage-pass').value,
  };

  const ok = await confirmDialog({
    title: `Mount ${body.share || 'the share'}?`,
    body: 'Podhouse writes a systemd automount on this box and mounts it now. Nothing on the NAS is '
      + 'changed or written to. Afterwards, point Server Config → Media at the mountpoint — the apps '
      + 'keep the bind they were created with, so they are recreated for you when you save that.',
    confirmLabel: 'Mount',
  });
  if (!ok) return;

  openProgress(`Mounting ${body.share}`);
  let success = false;
  try {
    const res = await fetch('api/storage/mount', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const raw of lines) {
        if (!raw.trim()) continue;
        let msg;
        try { msg = JSON.parse(raw); } catch { continue; }
        if (msg.done) success = msg.ok === true;
        else if (typeof msg.line === 'string') progressLine(msg.line);
      }
    }
  } catch (err) {
    progressLine(`ERROR: ${err.message}`);
  }
  closeProgress(success, success ? 'Mounted' : 'Could not mount');
  $('#storage-pass').value = '';
  if (success) toast('Mounted. Now set the Library root under Server Config → Media.', 'success', 9000);
  loadStorage();
}

async function detachStorage(mountpoint) {
  const ok = await confirmDialog({
    title: `Detach ${mountpoint}?`,
    body: 'The share is unmounted and its systemd units removed. Nothing on the NAS is deleted — but '
      + 'any app pointing at this path loses its library until you attach it again.',
    confirmLabel: 'Detach',
    danger: true,
  });
  if (!ok) return;
  try {
    const res = await fetch('api/storage/unmount', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mountpoint }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'could not detach');
    toast(`${mountpoint} detached.`, 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
  loadStorage();
}

/* --------------------------------------------------------- passwords */

/** Every setting a module declares, with its current value. */
async function moduleEnv(moduleId) {
  if (!configSchema) {
    try {
      configSchema = await (await fetch('api/config')).json();
    } catch {
      return [];
    }
  }
  const group = (configSchema.groups || []).find((g) => g.id === `module-${moduleId}`);
  return group ? group.keys : [];
}

/**
 * Reveal one secret on the Passwords tab.
 *
 * One row at a time and never on load: a page that prints every password the
 * moment it opens is a page you cannot show anyone, screen-share, or
 * screenshot for a support question.
 */
document.addEventListener('click', async (event) => {
  const btn = event.target.closest('.reveal');
  if (!btn) return;
  const wrap = btn.closest('.masked');
  const [moduleId, key] = String(wrap.dataset.secret || '').split(':');
  const found = (await moduleEnv(moduleId)).find((c) => c.key === key && c.value);
  if (!found) {
    wrap.querySelector('.masked-dots').textContent = 'not set';
    btn.remove();
    return;
  }
  wrap.innerHTML = `<code class="mono">${escapeHtml(found.value)}</code>`
    + `<button type="button" class="button is-small copy-btn" data-copy="${escapeHtml(found.value)}">Copy</button>`;
});

/** Copy buttons inside the credentials dialog. */
document.addEventListener('click', async (event) => {
  const btn = event.target.closest('.copy-btn');
  if (!btn) return;
  event.preventDefault();
  try {
    await navigator.clipboard.writeText(btn.dataset.copy);
    const was = btn.textContent;
    btn.textContent = 'Copied';
    setTimeout(() => { btn.textContent = was; }, 1200);
  } catch {
    toast('The browser would not let the page copy — select the value and copy it by hand.', 'error');
  }
});

/* ----------------------------------------------------- live activity */

/**
 * The Home card that answers "what are my apps doing right now".
 *
 * The rule throughout: a source that could not be reached SAYS so. Painting a
 * calm `0 B/s` for an app that never answered would send someone looking for
 * a stalled download that is actually fine — so an unreachable app gets a
 * line of plain text explaining itself, and a working one gets numbers.
 *
 * The whole card hides when every panel is empty. A box with no media apps
 * should not carry a permanent invitation to configure something.
 */
let insightsData = null;
let insightsTimer = null;

const insightsOn = () => !state.prefs || !state.prefs.insights || state.prefs.insights.enabled !== false;
function rate(bytesPerSecond) {
  if (!bytesPerSecond) return '0 B/s';
  return `${bytes(bytesPerSecond)}/s`;
}

/** "2h 14m", "3m", "48s" — the shape a person reads, not 8040 seconds. */
function etaText(seconds) {
  if (seconds == null) return null;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h) return `${h}h ${m}m left`;
  if (m) return `${m}m left`;
  return `${seconds}s left`;
}

/** "tonight", "Fri", "in 12 days" — a date only matters relative to today. */
function whenText(iso) {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return '';
  const days = Math.round((then.setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86400000);
  if (days < 0) return 'out now';
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days < 7) return new Date(iso).toLocaleDateString(undefined, { weekday: 'long' });
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}






/* ------------------------------------------ Right now: the marquee view */

/**
 * One thing big, everything else small.
 *
 * What people open this panel for is "what lands next" — the rest is a state
 * of affairs, not a question. So the next episode gets the whole band, lit
 * the way the greeting is lit, and the remaining dates queue up as chips
 * underneath. The transfer figures go in one line at the foot, because when
 * nothing is moving that is all they are worth; when something IS moving,
 * the hero becomes the download instead.
 */
function marqueeView(data) {
  const qb = data.qbittorrent || {};
  const moving = (qb.torrents || []).slice().sort((a, b) => (b.progress || 0) - (a.progress || 0));
  const rows = data.upcoming || [];
  const radarr = data.radarr && data.radarr.installed !== false && !data.radarr.error ? data.radarr : null;
  const sonarr = data.sonarr && data.sonarr.installed !== false && !data.sonarr.error ? data.sonarr : null;
  const appName = (source) => (source === 'radarr' ? 'Radarr' : 'Sonarr');

  let kicker;
  let head;
  let sub = '';
  let why;
  let open = null;
  let art = null;
  if (moving.length) {
    // Something is actually happening, so that is the headline.
    const top = moving[0];
    kicker = 'Downloading now';
    head = top.name;
    const eta = etaText(top.eta);
    why = `${top.progress.toFixed(0)}% done · ${rate(top.downSpeed)}${eta ? ` · ${eta}` : ''}`
      + (moving.length > 1 ? ` · and ${moving.length - 1} more` : '');
    open = 'qbittorrent';
  } else if (rows.length) {
    const next = rows[0];
    // What it is and when, then why it is on this card at all.
    kicker = `${whenText(next.date)} · ${next.source === 'radarr' ? 'film' : 'episode'}`;
    head = next.title;
    sub = next.detail || '';
    // Films come from Radarr and episodes from Sonarr; naming the wrong one
    // sends someone to the wrong app to look.
    why = next.have ? 'Already downloaded — ready to watch' : `Not downloaded yet — ${appName(next.source)} is watching for it`;
    open = next.source;
    // The poster belongs to the series, not the episode: an episode that has
    // not aired has no artwork of its own. Served by this box from the copy
    // the *arr app downloaded when the series was added — never from the
    // internet, which the page's CSP forbids anyway.
    art = next.art ? { service: next.source, id: next.art } : null;
  } else {
    kicker = 'Right now';
    head = 'Nothing on';
    why = 'No downloads, nothing airing in the days ahead';
  }

  const next = (moving.length ? rows : rows.slice(1));
  // One box per day, like a TV guide: two things out on the same day share a
  // box. Films and episodes mix — the list is already one, sorted by date.
  // A poster that fails to load is removed, leaving the title written behind it.
  const days = [];
  for (const r of next.slice(0, 11)) {
    const when = whenText(r.date);
    const last = days[days.length - 1];
    if (last && last.when === when) last.rows.push(r); else days.push({ when, rows: [r] });
  }
  const chips = days.map((d) => `
    <div class="mq-day"><small>${escapeHtml(d.when)}</small><div>${d.rows.map((r) => `
      <figure title="${escapeHtml(`${r.title} ${r.detail || ''}`.trim())}">
        <div class="mq-poster"><span>${escapeHtml(r.title)}</span>${artSrc(r.source, r.art) ? `<img src="${artSrc(r.source, r.art)}" alt="" loading="lazy" data-remove="img">` : ''}</div>
        <figcaption>${r.source === 'radarr' ? `🎬 ${escapeHtml(r.title)}` : escapeHtml((r.detail || '').split(' · ')[0])}</figcaption>
      </figure>`).join('')}</div></div>`).join('');
  const more = Math.max(0, next.length - 11);

  // The four answers the card used to leave out.
  const figs = [];
  if (qb.installed !== false && !qb.error) {
    figs.push(['Downloading', moving.length ? `${moving.length} item${moving.length > 1 ? 's' : ''}` : 'Nothing', `↓ ${rate(qb.downSpeed)} · ↑ ${rate(qb.upSpeed)}`]);
    if (qb.downSession != null) figs.push(['This session', `↓ ${bytes(qb.downSession || 0)}`, `↑ ${bytes(qb.upSession || 0)} uploaded`]);
  }
  if (radarr || sonarr) {
    const films = radarr ? radarr.missing || 0 : 0;
    const eps = sonarr ? sonarr.missing || 0 : 0;
    const main = films ? `${films} film${films === 1 ? '' : 's'}` : eps ? `${eps} episode${eps === 1 ? '' : 's'}` : 'Nothing';
    const rest = films && sonarr ? `${eps} episode${eps === 1 ? '' : 's'}` : !films && radarr ? '0 films' : '';
    figs.push(['Still wanted', main, [rest, films || eps ? 'being looked for' : 'you have it all'].filter(Boolean).join(' · ')]);
    figs.push(['In the queue', String((radarr ? radarr.queue || 0 : 0) + (sonarr ? sonarr.queue || 0 : 0)),
      [radarr ? `Radarr ${radarr.queue || 0}` : '', sonarr ? `Sonarr ${sonarr.queue || 0}` : ''].filter(Boolean).join(' · ')]);
  }
  if (!figs.length && !rows.length && !moving.length) return '';

  const url = open ? appUrl(open) : null;
  // `data-remove` takes the frame away rather than leaving a broken-image glyph:
  // a series added a minute ago has no artwork yet, and that is ordinary.
  const artUrl = art && artSrc(art.service, art.id);
  const poster = artUrl
    ? `<div class="mq-art"><img src="${artUrl}"
         alt="" loading="lazy" data-remove=".mq-art"></div>`
    : '';

  return `<div class="mq-top"><div class="mq${poster ? ' has-art' : ''}">
      ${poster}
      <div class="mq-text">
        <p class="mq-kicker">${escapeHtml(kicker)}</p>
        <h3 class="mq-head">${escapeHtml(head)}${sub ? ` <span class="mq-sub">${escapeHtml(sub)}</span>` : ''}</h3>
        <p class="mq-meta"><i class="mq-dot" aria-hidden="true"></i>${escapeHtml(why)}</p>
        ${url ? `<a class="button is-small mq-open" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Open ${escapeHtml(open === 'qbittorrent' ? 'qBittorrent' : appName(open))}</a>` : ''}
      </div>
    </div>
    ${chips ? `<div class="mq-next"><p class="mq-label">Next up</p><div class="mq-rest">${chips}${more ? `<span class="mq-more">+${more} more</span>` : ''}</div></div>` : ''}</div>
    ${figs.length ? `<div class="mq-figs">${figs.map(([k, v, s]) => `<div><span>${escapeHtml(k)}</span><b>${escapeHtml(v)}</b><small>${escapeHtml(s)}</small></div>`).join('')}</div>` : ''}`;
}

/** The web address of an installed app, by module id — for the card's Open button. */
function appUrl(moduleId) {
  const mod = (state.modules || []).find((m) => m.id === moduleId && m.installed);
  const svc = mod && (mod.services || []).find((s) => s.url && !s.internal);
  return svc ? svc.url : null;
}

function renderInsights(data) {
  insightsData = data;
  paintQbitTile();
  const card = $('#pulse-panel');
  const box = $('#pulse-body');
  if (!card || !box) return;

  if (!insightsOn()) { card.hidden = true; return; }

  const view = marqueeView(data);
  card.hidden = !view;
  if (!view) return;

  box.innerHTML = view;
  box.classList.add('is-marquee');
  // When it was read, not a clock: a clock says nothing about the card.
  $('#pulse-time').textContent = `updated ${new Date(data.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })} ↻`;
}

async function loadInsights({ force = false } = {}) {
  if (!insightsOn()) { const c = $('#pulse-panel'); if (c) c.hidden = true; return; }
  try {
    const res = await fetch('api/insights', force ? { method: 'POST' } : {});
    renderInsights(await res.json());
  } catch {
    /* the card keeps what it had; a poll that missed is not worth a banner */
  }
}

/**
 * Poll only while Home is on screen and the tab is visible.
 *
 * Every tick asks qBittorrent and (past its cache) Radarr and Sonarr for
 * numbers, and doing that to a backgrounded tab for hours is load on the
 * user's own apps in exchange for a card nobody is looking at.
 */
function scheduleInsights() {
  clearInterval(insightsTimer);
  insightsTimer = null;
  if (!insightsOn()) return;
  insightsTimer = setInterval(() => {
    if (document.hidden || currentPage() !== 'home') return;
    loadInsights();
  }, 10000);
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && currentPage() === 'home') loadInsights();
});

/* ----------------------------------------------------------- updates */

/**
 * The Updates page.
 *
 * What it lists is narrower than the word suggests, and the page says so:
 * every module pins an exact image version, so this never offers to move an
 * app to a new release. It offers the thing a pinned version does NOT protect
 * you from — the publisher re-pushing that same version with patched base
 * layers, which only the image digest reveals.
 *
 * The server keeps the last answer, so opening this tab shows something
 * immediately and only goes to the registries when what it has is stale.
 */
let updatesState = { available: [], lastCheck: null, applying: false };

/**
 * The nav dot, refreshed in the background.
 *
 * The server checks every six hours on its own and caches the answer, so this
 * only reads what is already there — no registry traffic, no waiting. Called
 * on boot and then on a timer, because an update you have to go and look for
 * is an update that does not get found.
 *
 * Two kinds, and they are not the same news:
 *   app images  — optional rebuilds, accent dot
 *   Podhouse     — a new release of the thing itself, RED
 */
async function refreshUpdateBadge() {
  try {
    const [apps, self] = await Promise.all([
      fetch('api/updates').then((r) => r.json()).catch(() => ({})),
      fetch('api/platform').then((r) => r.json()).catch(() => ({})),
    ]);
    updateBadge((apps.available || []).length + (apps.newVersions || []).length, self.updateAvailable ? self.latest : null);
  } catch { /* leave the dot as it was */ }
}

// The last Podhouse release the platform check reported. The Updates page
// refreshes the app count on its own and does not know this, so a call
// without it keeps the previous answer instead of clearing it.
let knownPlatformVersion = null;

function updateBadge(count, platformVersion) {
  if (platformVersion === undefined) platformVersion = knownPlatformVersion;
  else knownPlatformVersion = platformVersion;
  // The Overview's Updates number reads the same two facts as the dot.
  const tile = $('#stat-updates');
  if (tile) {
    const waiting = !!(count || platformVersion);
    tile.classList.toggle('is-waiting', waiting);
    // Nothing waiting is a good state, not a blank one, and the plate says so.
    if (waiting) delete tile.dataset.level;
    else tile.dataset.level = 'good';
    $('#stat-updates-value').textContent = platformVersion ? 'Podhouse'
      : count ? `${count} waiting` : 'Up to date';
    $('#stat-updates-note').textContent = platformVersion ? `${platformVersion} is available`
      : count ? `app update${count === 1 ? '' : 's'}` : 'apps and Podhouse';
  }

  // The same news in the top bar, where it is readable from any page. A
  // Podhouse release is named; app rebuilds are counted.
  const chip = $('#top-update');
  if (chip) {
    const label = platformVersion ? `Podhouse ${platformVersion}`
      : count ? `${count} update${count === 1 ? '' : 's'}` : '';
    chip.textContent = label;
    chip.hidden = !label;
  }

  const badge = $('#updates-dot');
  if (!badge) return;

  // A Podhouse release outranks any number of image rebuilds, and says so in a
  // different colour. Rebuilds are housekeeping; this is a new version of the
  // thing the box IS.
  badge.classList.toggle('is-platform', !!platformVersion);
  if (platformVersion) {
    badge.hidden = false;
    badge.title = `Podhouse ${platformVersion} is available`;
    return;
  }
  // A dot, not a number. These are optional rebuilds, and a red "12" reads
  // like twelve things are broken.
  //
  // The `hidden` ATTRIBUTE, not a `.hidden` class: this stylesheet styles
  // `[hidden]` and defines no `.hidden` rule, so a class here is a button
  // that is always on screen no matter what the code thinks it set.
  badge.hidden = !count;
  badge.title = count
    ? `${count} app update${count === 1 ? '' : 's'} waiting`
    : '';
}

/* ---------------------------------------------------- Podhouse itself ---- */

let platformPoll = null;

/**
 * The card for updating Podhouse, as opposed to the apps it runs.
 *
 * Four states, and only one of them has a button: an update is available; the
 * maintainer has paused updates; this box is too old to jump automatically; an
 * update is running or was interrupted.
 */
function renderPlatform(data) {
  const card = $('#platform-card');
  if (!card) return;

  const p = data.progress;
  const running = data.running;
  const interrupted = p && !running && !['done', 'failed'].includes(p.phase);

  // The summary box above the card, which is there even when the card is not.
  if (data.current) {
    $('#updates-homebox').textContent = data.current;
    $('#updates-homebox-note').textContent = running ? `updating to ${p ? p.to : 'a new version'}`
      : data.frozen ? 'updates are paused'
        : data.updateAvailable ? `${data.latest} is available` : 'up to date';
  }

  if (!data.updateAvailable && !data.frozen && !data.reason && !running && !interrupted) {
    card.hidden = true;
    return;
  }
  card.hidden = false;

  const head = (title, sub) => `
    <div class="block-head">
      <div><h2>${escapeHtml(title)}</h2><small>${escapeHtml(sub)}</small></div>
    </div>`;

  if (running || interrupted) {
    const phase = (p && p.phase) || 'starting';
    const msg = (p && p.message) || '';
    card.innerHTML = `${head(
      interrupted ? 'An update was interrupted' : `Updating to ${p ? p.to : ''}`,
      interrupted
        ? `It stopped while ${phase}. This box is still usable — check the History below.`
        : 'The dashboard will restart partway through. This page will pick up where it left off.',
    )}
      <div class="release-phase-row">
        <span class="release-phase mono">${escapeHtml(phase)}</span>
        <span class="release-message">${escapeHtml(msg)}</span>
      </div>`;
    return;
  }

  if (data.frozen) {
    card.innerHTML = `${head('Updates are paused', 'The maintainer has stopped this release from being installed.')}
      <p class="release-reason">${escapeHtml(data.reason || '')}</p>`;
    return;
  }

  if (data.reason) {
    card.innerHTML = `${head(`Podhouse ${data.latest || ''} is available`, 'It cannot be installed from here.')}
      <p class="release-reason">${escapeHtml(data.reason)}</p>`;
    return;
  }

  // Truncate BEFORE escaping. Slicing escaped markup can cut an entity in
  // half and leave `&am` on the page.
  const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
  const notesText = data.notes
    ? [data.notes.name, data.notes.body].filter(Boolean).join('\n\n')
    : '';
  const notes = notesText
    ? `<div class="release-notes-body">${escapeHtml(clip(notesText, 1200))}</div>`
    : '';
  const link = data.notes && data.notes.url
    ? `<a class="release-link" href="${escapeHtml(data.notes.url)}" target="_blank" rel="noopener noreferrer">Full release notes</a>`
    : '';

  // Version-to-version on one line, rather than a sentence.
  //
  // "Podhouse 0.3.5 is available / This box is on 0.3.4" makes you read two
  // lines and hold both numbers to work out the direction. `0.3.4 → 0.3.5`
  // is the same fact in one glance, and it is what every updater worth
  // copying does.
  card.innerHTML = `
    <div class="block-head">
      <div>
        <h2>Podhouse</h2>
        <small class="release-versions">
          Current version <b>${escapeHtml(data.current)}</b>
          <span class="release-arrow">→</span>
          <b class="release-next">${escapeHtml(data.latest)}</b> available
        </small>
      </div>
      <div class="release-actions">
        <button type="button" class="button is-small" id="platform-check">Check</button>
        <button type="button" class="button is-small is-primary" id="platform-go">Update Podhouse</button>
      </div>
    </div>
    <p class="release-reassure">Takes about a minute. Your apps keep running and their data is not touched, and if the new version does not start, this box puts ${escapeHtml(data.current)} back on its own.<br>
    You can close this page — the update runs on the box, not in the browser, and this card picks it up again when you come back.</p>
    ${notes ? `<div class="release-notes">
      <span class="release-notes-label">Changes in ${escapeHtml(data.latest)}</span>
      ${notes}${link}
    </div>` : ''}`;

  $('#platform-go').addEventListener('click', () => startPlatformUpgrade(data));
  $('#platform-check').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true; btn.textContent = 'Checking…';
    try {
      await fetch('api/platform/check', { method: 'POST' });
      await loadPlatform();
    } finally {
      if (document.body.contains(btn)) { btn.disabled = false; btn.textContent = 'Check'; }
    }
  });
}

/* ------------------------------------ Podhouse updating itself, as it happens */

/**
 * The same ring an app upgrade uses, for the one update that is different:
 * Podhouse replacing itself. Same picture on purpose — "an update is running"
 * should look like one thing wherever it happens.
 *
 * Two things only this update has, and both are shown:
 *
 *   - the signature. Every release is signed, and the box refuses one that is
 *     not. "Signature on v0.21.0 checks out" is the line that says this is
 *     really a Podhouse release, so it earns a badge rather than a log line.
 *
 *   - the minute the dashboard is gone. It rebuilds itself partway through, so
 *     the page loses its server — which is the update working, and looked
 *     exactly like it breaking. The sentence says so before it happens and
 *     while it is happening.
 *
 * The phases come from self-update.sh's own log, which writes "phase  message"
 * on every line. `verifying` appears twice — the signature, and waiting for
 * the new dashboard — so the message decides which step that is.
 */
const PF_STEPS = ['backup', 'download', 'install', 'restart'];
// Nouns, not verbs in a tense: "Downloaded" on a chip that is still
// downloading was a small lie, measured on a replay of a real update log.
const PF_LABEL = { backup: 'Backup', download: 'Download', install: 'Install', restart: 'Restart' };

let platformRun = null;

function pfStep(phase, message) {
  if (phase === 'checking' || phase === 'backup') return 'backup';
  if (phase === 'fetching') return 'download';
  if (phase === 'verifying') return /waiting for the dashboard/i.test(message) ? 'restart' : 'download';
  if (phase === 'installing' || phase === 'migrating') return 'install';
  return null;
}

function openPlatformRing(from, to) {
  const layer = document.createElement('div');
  layer.className = 'dialog-layer';
  layer.innerHTML = `
    <div class="dialog is-wide is-upgrade" role="dialog" aria-modal="true" aria-labelledby="pf-title">
      <h3 class="dialog-title up-title" id="pf-title">Updating Podhouse</h3>
      <div class="up-body" id="pf-body"></div>
      <div class="up-foot">
        <span class="up-safe" id="pf-safe">${upSvg('shield')}If ${escapeHtml(to)} does not start, ${escapeHtml(from)} goes back on by itself</span>
        <button type="button" class="linkish" data-act="pf-details">Show details</button>
      </div>
      <pre class="stream up-raw" id="pf-raw" hidden></pre>
      <div class="dialog-actions" id="pf-actions" hidden>
        <button type="button" class="button is-primary" data-act="pf-close">Close</button>
      </div>
    </div>`;
  document.body.appendChild(layer);
  platformRun = { layer, from, to, step: null, phase: null, message: '', signed: false, offline: false, outcome: null, detail: '' };
  layer.querySelector('[data-act="pf-details"]').addEventListener('click', (e) => {
    const raw = layer.querySelector('#pf-raw');
    raw.hidden = !raw.hidden;
    e.currentTarget.textContent = raw.hidden ? 'Show details' : 'Hide details';
    if (!raw.hidden) raw.scrollTop = raw.scrollHeight;
  });
  drawPlatformRing();
}

function platformRingLine(line) {
  const r = platformRun;
  if (!r) return;
  const raw = r.layer.querySelector('#pf-raw');
  raw.appendChild(document.createTextNode(`${line}\n`));
  if (!raw.hidden) raw.scrollTop = raw.scrollHeight;
  const m = /^\s*([a-z]+)\s{2,}(.*)$/.exec(line);
  if (m) {
    r.phase = m[1];
    r.message = m[2];
    const step = pfStep(m[1], m[2]);
    if (step) r.step = step;
    if (/signature on .* checks out/i.test(m[2])) r.signed = true;
    if (/roll(ing|ed)? ?back|putting .* back/i.test(m[2])) r.outcome = r.outcome || 'rolling-back';
  }
  r.offline = false;
  drawPlatformRing();
}

/** A poll failed. During the rebuild that is the update working, and the page says so. */
function platformRingOffline() {
  if (!platformRun || platformRun.offline) return;
  platformRun.offline = true;
  drawPlatformRing();
}

function pfSentence() {
  const r = platformRun;
  const to = escapeHtml(r.to);
  if (r.outcome === 'ok') return `<b>Podhouse is on ${to}.</b> Reloading the page…`;
  if (r.outcome === 'failed') {
    return `${to} did not start, so <b>this box is back on ${escapeHtml(r.from)}</b>.`
      + (r.detail ? ` ${escapeHtml(r.detail)}` : ' Show details says why.');
  }
  if (r.outcome === 'rolling-back') return `Putting ${escapeHtml(r.from)} back…`;
  if (r.offline) return 'The dashboard is restarting on the new version — <b>reconnecting</b>. This is expected and takes about a minute.';
  switch (r.phase) {
    case 'checking': return 'Checking this box is ready to update…';
    case 'backup': return 'Saving your settings before anything changes…';
    case 'fetching': return `Downloading Podhouse ${to}…`;
    case 'verifying':
      return r.step === 'restart'
        ? 'Waiting for the new dashboard to answer…'
        : 'Checking the release is signed by Podhouse…';
    case 'migrating': return 'Running migrations…';
    // The script's own last line. Without these two the sentence fell back to
    // "Starting…" for the second between the run ending and the dialog
    // closing — the last thing on screen before success was the first word.
    case 'done': return `<b>Podhouse is on ${to}.</b>`;
    case 'failed': return `Something went wrong — putting ${escapeHtml(r.from)} back…`;
    case 'installing':
      return /rebuild/i.test(r.message)
        ? 'Rebuilding the dashboard. <b>This page goes quiet for about a minute</b> — that is the update working.'
        : `Switching to ${to}…`;
    default: return 'Starting…';
  }
}

function pfStepState(s) {
  const r = platformRun;
  const i = PF_STEPS.indexOf(s);
  const at = PF_STEPS.indexOf(r.step);
  if (r.outcome === 'ok') return 'done';
  if (r.outcome === 'failed' || r.outcome === 'rolling-back') return i < at ? 'done' : i === at ? 'bad' : 'todo';
  return i < at ? 'done' : i === at ? 'now' : 'todo';
}

function drawPlatformRing() {
  const r = platformRun;
  if (!r) return;
  const at = PF_STEPS.indexOf(r.step);
  const overall = r.outcome === 'ok' ? 1 : at < 0 ? 0.03 : (at + 0.5) / PF_STEPS.length;
  const tone = r.outcome === 'ok' ? ' is-ok' : (r.outcome === 'failed' || r.outcome === 'rolling-back') ? ' is-bad' : '';
  const C = 326.7;
  r.layer.querySelector('#pf-body').innerHTML = `
    <div class="up-ba${tone}${r.offline ? ' is-waiting' : ''}">
      <div class="up-ver is-old"><small>From</small><b class="mono">${escapeHtml(r.from)}</b></div>
      <div class="up-ring">
        <svg viewBox="0 0 120 120" aria-hidden="true"><circle class="up-track" cx="60" cy="60" r="52"/>
          <circle class="up-fill" cx="60" cy="60" r="52" stroke-dasharray="${C}" stroke-dashoffset="${(C * (1 - overall)).toFixed(1)}"/></svg>
        <span class="up-art"><img class="art-img" src="icons/homebox.svg" alt=""></span>
      </div>
      <div class="up-ver"><small>To</small><b class="mono">${escapeHtml(r.to)}</b></div>
    </div>
    <p class="up-say">${pfSentence()}</p>
    <div class="up-chips">${PF_STEPS.map((s) => {
      const st = pfStepState(s);
      return `<span class="up-chip is-${st}">${st === 'done' ? upSvg('done') : ''}${escapeHtml(PF_LABEL[s])}</span>`;
    }).join('')}${r.signed ? `<span class="up-chip is-signed">${upSvg('shield')}Signed release</span>` : ''}</div>`;
}

function closePlatformRing(ok, detail) {
  const r = platformRun;
  if (!r) return;
  r.outcome = ok ? 'ok' : 'failed';
  r.detail = detail || '';
  r.offline = false;
  r.layer.querySelector('#pf-title').textContent = ok ? `Podhouse is on ${r.to}` : 'Podhouse was not updated';
  if (ok) r.layer.querySelector('#pf-safe').hidden = true;
  r.layer.querySelector('#pf-actions').hidden = false;
  drawPlatformRing();
  platformRun = null;
  r.layer.querySelector('[data-act="pf-close"]').addEventListener('click', () => {
    r.layer.remove();
    loadModules(true);
  });
}

async function startPlatformUpgrade(data) {
  const ok = await confirmDialog({
    title: `Update Podhouse to ${data.latest}?`,
    body: 'The dashboard restarts partway through and is unreachable for about a minute. '
      + 'Your apps keep running, and nothing in their data is changed. '
      + 'If the new version fails to start, this box puts itself back on '
      + `${data.current} on its own.`,
    confirmLabel: 'Update Podhouse',
  });
  if (!ok) return;

  try {
    const res = await fetch('api/platform/upgrade', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: data.latest }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || `the server answered ${res.status}`);
    // The same dialog an image upgrade uses. A button that goes quiet for a
    // minute while the page it is on restarts needs to show its work.
    platformShown = 0;
    openPlatformRing(data.current, data.latest);
    pollPlatform();
  } catch (err) {
    toast(`Could not start the update: ${err.message}`, 'error', 8000);
  }
}

// Lines already shown, so a poll only appends what is new. The log is re-read
// whole each time — it is the only thing that survives the restart — and
// replaying it would repeat the entire update every two seconds.
let platformShown = 0;

/**
 * Poll while an update runs — and keep polling THROUGH the restart.
 *
 * The dashboard is rebuilt partway through, so these requests will fail for
 * roughly a minute. That is the expected middle of a successful update, not an
 * error, and reporting it as one would tell the user their update broke at the
 * exact moment it is working. Failures are counted, not shown, and only a long
 * silence gives up.
 */
function pollPlatform() {
  if (platformPoll) clearInterval(platformPoll);
  let missed = 0;
  const started = Date.now();

  platformPoll = setInterval(async () => {
    try {
      const data = await (await fetch('api/platform')).json();
      missed = 0;
      renderPlatform(data);

      // Append only what the dialog has not shown. After the dashboard
      // restarts, this poll returns every line including the ones written
      // while the browser could not reach anything — which is exactly the
      // stretch somebody wants to read.
      const lines = data.log || [];
      for (let i = platformShown; i < lines.length; i += 1) platformRingLine(lines[i]);
      platformShown = lines.length;

      if (!data.running) {
        clearInterval(platformPoll);
        platformPoll = null;
        const last = (data.history || [])[0];
        if (last && last.kind === 'platform') {
          closePlatformRing(last.ok, last.ok ? '' : last.detail);
          // The version changed underneath this page, so its CSS and JS are
          // now the previous release's. Reload rather than leave a mixed page
          // — but only after the dialog has had a moment to be read.
          if (last.ok) { setTimeout(() => location.reload(), 2500); return; }
          toast(`The update did not finish: ${last.detail}`, 'error', 12000);
        } else {
          // No history entry means the run never got far enough to write one
          // — most often it never started at all. The progress file is the
          // only thing that knows why, so say what it says rather than the
          // useless truth that something stopped.
          const why = data.progress && data.progress.message;
          closePlatformRing(false, why || 'The update stopped before it began.');
          if (why) toast(why, 'error', 12000);
        }
        loadUpdates();
      }
    } catch {
      missed += 1;
      // The dashboard is being rebuilt by the update being watched: say so.
      platformRingOffline();
      // Five minutes of silence is a real problem. A minute of it is the
      // dashboard being rebuilt by the very update being watched.
      if (Date.now() - started > 300000 && missed > 3) {
        clearInterval(platformPoll);
        platformPoll = null;
        toast('Lost contact with the box while updating. Refresh in a moment.', 'error', 12000);
      }
    }
  }, 2000);
}

async function loadPlatform() {
  try {
    const data = await (await fetch('api/platform')).json();
    renderPlatform(data);
    if (data.running && !platformPoll) {
      // Rejoining an update already in flight — after a reload, or after the
      // dashboard restarted under the page. Open the dialog and start from the
      // beginning of the log, so what happened while the browser was away is
      // read rather than skipped. Without the dialog, progressLine has nowhere
      // to write and every line is silently dropped.
      platformShown = 0;
      openPlatformRing(data.current, data.progress ? data.progress.to : '');
      pollPlatform();
    }
  } catch { /* the card simply stays hidden */ }
}

async function loadUpdates({ force = false } = {}) {
  const list = $('#update-items');
  if (!list) return;
  try {
    const data = await (await fetch('api/updates')).json();
    // Names and icons come from the module list. Opened straight on this page,
    // the updates can arrive first and every row would be drawn as initials.
    // Waited for briefly only: that list asks Docker, which can hang, and what
    // is waiting must show regardless. Late, it draws the rows again.
    const modules = state.modules.length ? null : loadModules();
    if (modules) await Promise.race([modules, new Promise((done) => { setTimeout(done, 1500); })]);
    renderUpdates(data);
    if (modules && !state.modules.length) modules.then(() => renderUpdates(updatesState));
    // Nothing cached, or cached long enough ago that showing it without
    // saying "this is old" would be misleading. Re-check in the background.
    if ((force || data.stale) && !data.checking && !data.applying) runUpdateCheck({ quiet: true });
  } catch (err) {
    list.innerHTML = `<p class="empty">Could not read the update state: ${escapeHtml(err.message)}</p>`;
  }
}

function renderUpdates(data) {
  updatesState = data;
  const list = $('#update-items');
  const rebuilds = data.available || [];
  const versions = data.newVersions || [];
  const held = data.heldBack || [];
  const count = rebuilds.length + versions.length;

  $('#updates-count').textContent = String(count);
  $('#updates-count-note').textContent = count
    ? [plural(versions.length, 'new version'), plural(rebuilds.length, 'rebuild')].filter(Boolean).join(' · ')
    : 'nothing waiting';
  $('#updates-apps-box').classList.toggle('is-waiting', count > 0);
  $('#updates-held').textContent = String(held.length);
  $('#updates-held-note').textContent = held.length ? 'needs a manual migration' : 'nothing needs a manual step';
  updateBadge(count);

  // Never say "up to date" without a check behind it — that is a claim, and
  // an install that has never checked has no basis for making it.
  if (!data.lastCheck) {
    $('#update-state').textContent = 'No check has run on this box yet.';
  } else {
    const skipped = (data.skipped || []).length;
    $('#update-state').textContent =
      `Last checked ${new Date(data.lastCheck).toLocaleString()} · `
      + `${data.checked} of ${data.containers} containers compared`
      + (skipped ? ` · ${skipped} could not be reached` : '')
      // Say that it is automatic. Without this the page shows a timestamp
      // and a button, which reads as "press this to find out" — and somebody
      // reasonably concluded exactly that. Check now is for impatience, not
      // for operation.
      + ' · Checks again on its own every 6 hours';
  }

  // Rebuilds only. A new version is confirmed one at a time, because it can
  // migrate data; and with a single rebuild the row's own button is the same
  // action, one click closer.
  $('#updates-all').hidden = rebuilds.length < 2;
  // New versions in one go, but only the ones that stay on their major
  // version: a patch or a minor release. A major jump is
  // where migrations live, so it keeps its own button and its own warning.
  const batch = versions.filter(sameMajor);
  $('#upgrade-all').hidden = batch.length < 2;
  $('#upgrade-all').textContent = `Upgrade all (${batch.length})`;

  if (!data.lastCheck) {
    list.innerHTML = '<p class="note-box">Press <strong>Check now</strong> to compare every app against its registry.</p>';
  } else if (!count && !held.length) {
    list.innerHTML = '<p class="note-box"><strong>No updates waiting.</strong> No newer version of any app was found. Numbered rebuilds of the version you already have (-ls64 to -ls65) are not listed; they arrive with the next version.</p>';
  } else {
    // New versions first: they are the news. Rebuilds next, held-back last
    // and without a button — shown, so an old database is not a secret.
    list.innerHTML = [
      ...versions.map((r) => updateRow(r, {
        kind: 'version', label: 'new version',
        title: 'A newer version of this app has been published.',
        detail: `${upShort(r.tag)} → ${upShort(r.newerVersion)}`,
        action: `<button type="button" class="button is-small" data-upgrade="${escapeHtml(r.container)}">Upgrade</button>`,
      })),
      ...rebuilds.map((u) => updateRow(u, {
        kind: 'rebuild', label: 'security rebuild',
        title: 'The publisher rebuilt this same version with new layers — usually security patches underneath.',
        detail: `${upShort(u.tag) || 'same version'} · same version, patched image`,
        action: `<button type="button" class="button is-small" data-update="${escapeHtml(u.container)}">Update</button>`,
      })),
      // A held-back row is NEWS, not a task. There is deliberately no button,
      // and with nothing where the button goes it reads as something stuck
      // waiting for you — which is how it was read.
      ...held.map((h) => updateRow(h, {
        kind: 'held', label: 'held back',
        title: 'Not offered here: this needs a migration, not an image swap.',
        detail: `${heldVersions(h)} · ${h.why}`,
        action: '<span class="update-note">Nothing to do &mdash; this is a notice</span>',
      })),
    ].join('');
  }

  // Whatever could not be checked is shown, not swallowed. A box where the
  // registry was unreachable for half its images must not look like a box
  // that is fully up to date.
  if ((data.skipped || []).length) {
    list.insertAdjacentHTML('beforeend', `
      <div class="skipped-box">
        <strong>Not checked</strong>
        ${data.skipped.map((s) => `<div><span class="mono">${escapeHtml(s.container)}</span> — ${escapeHtml(s.reason)}</div>`).join('')}
      </div>`);
  }

  renderUpdateHistory(data.history || []);
}

function plural(n, word) {
  return n ? `${n} ${word}${n === 1 ? '' : 's'}` : '';
}

/**
 * One row of App updates: the app's own icon and name, what kind of update
 * it is, versions, and the button that kind takes. Names and icons come from
 * the module list, so a row reads "Linkding" rather than a container name.
 */
function updateRow(item, { kind, label, title, detail, action }) {
  const mod = state.modules.find((m) => m.id === item.module);
  const svc = mod && mod.services.find((s) => s.name === item.service);
  const name = (svc && svc.friendly_name) || item.title || item.container;
  const color = (svc && svc.color) || (mod && mod.theme && mod.theme.color) || null;
  const art = iconArt((svc && svc.icon) || (mod && (mod.icon || (mod.theme && mod.theme.emoji))), monogram(name, color));
  return `
    <div class="update-item is-${kind}" data-container="${escapeHtml(item.container)}">
      <span class="update-item-art">${art}</span>
      <div class="update-item-main">
        <div class="update-item-name">${escapeHtml(name)}
          <span class="kind ${kind}" title="${escapeHtml(title)}">${escapeHtml(label)}</span>
        </div>
        <div class="update-item-digest mono">${escapeHtml(detail)}</div>
      </div>
      ${action}
    </div>`;
}

function renderUpdateHistory(history) {
  const el = $('#update-log');
  if (!el) return;
  if (!history.length) {
    el.innerHTML = '<p class="empty">No updates have been applied from this page yet.</p>';
    return;
  }
  el.innerHTML = history.map((h) => {
    const kind = h.success ? 'is-ok' : (h.rolledBack ? 'is-rolled-back' : 'is-failed');
    const label = h.success ? 'Updated' : (h.rolledBack ? 'Rolled back' : 'Failed');
    return `
      <div class="history-row">
        <span class="history-kind ${kind}">${label}</span>
        <span class="history-name mono">${escapeHtml(h.container || h.module || '')}</span>
        <span class="history-time">${escapeHtml(new Date(h.timestamp).toLocaleString())}</span>
        ${h.reason ? `<span class="history-reason">${escapeHtml(h.reason)}</span>` : ''}
      </div>`;
  }).join('');
}

/* ------------------------------------------------ the upgrade, as it happens */

/**
 * An app upgrade drawn as the change itself: the old version, the new one,
 * and the app between them inside a ring that fills as the whole upgrade
 * goes — backup, download, switch, health — with one sentence under it saying
 * what is happening in words. The pull output stays under "Show details".
 */

/** The four things an upgrade does, in order. updates.upgrade() names them. */
const UP_PHASES = ['backup', 'download', 'switch', 'health'];
const UP_LABEL = { backup: 'Backed up', download: 'Downloading', switch: 'Switching', health: 'Health check' };
const UP_ICON = {
  done: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  shield: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/>',
};
const upSvg = (name, cls = 'up-ic') => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${UP_ICON[name]}</svg>`;

/**
 * One line of `docker pull`, as a layer and how much of it has arrived.
 *
 * The pull never says how big a layer is, only how much has come so far, so
 * the sizes come separately — from the manifest, before the pull, in a
 * `layers` event. Measured against a real pull: the ids here are the first
 * twelve characters of each layer digest, and the three extra ids a pull
 * prints are the manifest and config, which are not layers and are not
 * counted.
 */
const PULL_LINE = /^\s*([0-9a-f]{12})\s+(Downloading|Download complete|Verifying Checksum|Extracting|Pull complete|Already exists)(?:\s+([\d.]+)\s*([kKMG]?B))?/;
const UNIT = { B: 1, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9 };

let upgradeRun = null;

/**
 * "v1.6.2-ls373" → "1.6.2", "12.4ubu2604-ls64" → "12.4": the app's version,
 * without the image's build suffixes. Same rule as withoutBuild() in lib/versions.js.
 */
const upShort = (tag) => String(tag || '').replace(/(ubu\d+)?(_v[\d.]+)?-ls\d+$/, '').replace(/^v(?=\d)/, '');

function openUpgrade(container, from, to) {
  const item = ((updatesState && updatesState.newVersions) || []).find((v) => v.container === container) || {};
  const mod = state.modules.find((m) => m.id === item.module);
  const svc = mod && mod.services ? mod.services.find((s) => s.name === item.service) : null;
  const name = (svc && svc.friendly_name) || item.title || container;
  const art = iconArt((svc && svc.icon) || (mod && mod.theme && mod.theme.emoji), monogram(name, mod && mod.theme && mod.theme.color));

  const layer = document.createElement('div');
  layer.className = 'dialog-layer';
  layer.innerHTML = `
    <div class="dialog is-wide is-upgrade" role="dialog" aria-modal="true" aria-labelledby="up-title">
      <h3 class="dialog-title up-title" id="up-title">Upgrading ${escapeHtml(name)}</h3>
      <div class="up-body" id="up-body"></div>
      <div class="up-foot">
        <span class="up-safe" id="up-safe">${upSvg('shield')}If the new version does not come up, ${escapeHtml(upShort(from))} goes back on by itself</span>
        <button type="button" class="linkish" data-act="up-details">Show details</button>
      </div>
      <pre class="stream up-raw" id="up-raw" hidden></pre>
      <div class="dialog-actions" id="up-actions" hidden>
        <button type="button" class="button is-primary" data-act="up-close">Close</button>
      </div>
    </div>`;
  document.body.appendChild(layer);

  upgradeRun = {
    layer, name, art, from, to,
    phase: null, started: {}, ended: {},
    sizes: null, total: 0, got: {}, samples: [],
    backupBytes: null, outcome: null, rolledBack: null,
  };
  layer.querySelector('[data-act="up-details"]').addEventListener('click', (e) => {
    const raw = layer.querySelector('#up-raw');
    raw.hidden = !raw.hidden;
    e.currentTarget.textContent = raw.hidden ? 'Show details' : 'Hide details';
    if (!raw.hidden) raw.scrollTop = raw.scrollHeight;
  });
  drawUpgrade();
  return upgradeRun;
}

function upPhase(p) {
  const r = upgradeRun;
  if (!r || r.phase === p) return;
  const now = Date.now();
  if (r.phase) r.ended[r.phase] = now;
  r.phase = p;
  r.started[p] = now;
}

function upgradeEvent(ev) {
  const r = upgradeRun;
  if (!r) return;
  if (ev.phase) upPhase(ev.phase);
  if (ev.backup) r.backupBytes = ev.backup.bytes;
  if (ev.layers && ev.layers.layers) { r.sizes = ev.layers.layers; r.total = ev.layers.total || 0; }
  drawUpgrade();
}

function upgradeLine(line, err) {
  const r = upgradeRun;
  if (!r) return;
  const raw = r.layer.querySelector('#up-raw');
  raw.appendChild(document.createTextNode(`${line}\n`));
  if (!raw.hidden) raw.scrollTop = raw.scrollHeight;
  if (err || /rolling back|putting the previous version back/i.test(line)) r.outcome = r.outcome || 'rolling-back';

  const m = PULL_LINE.exec(line);
  if (m && r.sizes && Object.prototype.hasOwnProperty.call(r.sizes, m[1])) {
    const size = r.sizes[m[1]];
    if (m[2] === 'Downloading' && m[3]) r.got[m[1]] = Math.min(size, parseFloat(m[3]) * (UNIT[m[4]] || 1));
    else if (m[2] !== 'Downloading') r.got[m[1]] = size;
    const sum = Object.values(r.got).reduce((a, b) => a + b, 0);
    r.samples.push({ t: Date.now(), b: sum });
    if (r.samples.length > 40) r.samples.shift();
  } else if (m && !r.sizes && m[2] === 'Downloading' && m[3]) {
    // No sizes from the registry: still count what arrives, per layer.
    r.got[m[1]] = parseFloat(m[3]) * (UNIT[m[4]] || 1);
  }
  scheduleUpgradeDraw();
}

let upDrawQueued = false;
function scheduleUpgradeDraw() {
  if (upDrawQueued) return;
  upDrawQueued = true;
  requestAnimationFrame(() => { upDrawQueued = false; drawUpgrade(); });
}

/** Bytes down so far, the total if known, and seconds left if it can be said honestly. */
function upDownload() {
  const r = upgradeRun;
  const got = Object.values(r.got).reduce((a, b) => a + b, 0);
  const total = r.total || 0;
  let eta = null;
  const s = r.samples.filter((x) => Date.now() - x.t < 6000);
  if (total && s.length > 1) {
    const rate = (s[s.length - 1].b - s[0].b) / Math.max(1, (s[s.length - 1].t - s[0].t) / 1000);
    if (rate > 0) eta = Math.max(1, Math.round((total - got) / rate));
  }
  return { got, total, pct: total ? Math.min(1, got / total) : null, eta };
}

const upSecs = (n) => (n < 60 ? `${n} s` : `${Math.round(n / 60)} min`);

/** The sentence for where the run is now — the one thing the ring design says in words. */
function upSentence() {
  const r = upgradeRun;
  const to = upShort(r.to);
  if (r.outcome === 'ok') return `<b>${escapeHtml(r.name)}</b> is on ${escapeHtml(to)}.`;
  if (r.outcome === 'failed') {
    return r.rolledBack
      ? `${escapeHtml(to)} did not come up, so <b>${escapeHtml(r.name)} is back on ${escapeHtml(upShort(r.from))}</b>. Show details says why.`
      : `${escapeHtml(to)} did not come up, and the previous version did not come back either. Show details says why.`;
  }
  if (r.outcome === 'rolling-back') return `Putting ${escapeHtml(upShort(r.from))} back…`;
  switch (r.phase) {
    case 'backup': return `Backing up ${escapeHtml(r.name)}'s settings and database…`;
    case 'download': {
      const d = upDownload();
      if (d.total) {
        return `Downloading ${escapeHtml(r.name)} ${escapeHtml(to)} — <b>${bytes(d.got)} of ${bytes(d.total)}</b>`
          + (d.eta ? `, about ${upSecs(d.eta)} left.` : '.');
      }
      return `Downloading ${escapeHtml(r.name)} ${escapeHtml(to)} — <b>${bytes(d.got)}</b> so far.`;
    }
    case 'switch': return `Stopping ${escapeHtml(upShort(r.from))} and starting ${escapeHtml(to)}…`;
    case 'health': return `Waiting for ${escapeHtml(r.name)} to answer…`;
    default: return 'Starting…';
  }
}

/** How far through the whole upgrade, 0..1, for the ring. The download is most of it. */
function upOverall() {
  const r = upgradeRun;
  if (r.outcome === 'ok') return 1;
  const weight = { backup: 0.1, download: 0.7, switch: 0.1, health: 0.1 };
  let sum = 0;
  for (const p of UP_PHASES) {
    if (p === r.phase) {
      const inside = p === 'download' ? (upDownload().pct || 0) : 0.5;
      return sum + weight[p] * inside;
    }
    sum += weight[p];
  }
  return 0;
}

function upStepState(p) {
  const r = upgradeRun;
  const i = UP_PHASES.indexOf(p);
  const at = UP_PHASES.indexOf(r.phase);
  if (r.outcome === 'ok') return 'done';
  if (r.outcome === 'failed' || r.outcome === 'rolling-back') return i < at ? 'done' : i === at ? 'bad' : 'todo';
  return i < at ? 'done' : i === at ? 'now' : 'todo';
}

function drawUpgrade() {
  const r = upgradeRun;
  if (!r) return;
  const body = r.layer.querySelector('#up-body');
  const tone = r.outcome === 'ok' ? ' is-ok' : (r.outcome === 'failed' || r.outcome === 'rolling-back') ? ' is-bad' : '';

  const C = 326.7;
  body.innerHTML = `
    <div class="up-ba${tone}">
      <div class="up-ver is-old"><small>From</small><b class="mono" title="${escapeHtml(r.from)}">${escapeHtml(upShort(r.from))}</b></div>
      <div class="up-ring">
        <svg viewBox="0 0 120 120" aria-hidden="true"><circle class="up-track" cx="60" cy="60" r="52"/>
          <circle class="up-fill" cx="60" cy="60" r="52" stroke-dasharray="${C}" stroke-dashoffset="${(C * (1 - upOverall())).toFixed(1)}"/></svg>
        <span class="up-art">${r.art}</span>
      </div>
      <div class="up-ver"><small>To</small><b class="mono" title="${escapeHtml(r.to)}">${escapeHtml(upShort(r.to))}</b></div>
    </div>
    <p class="up-say">${upSentence()}</p>
    <div class="up-chips">${UP_PHASES.map((p) => {
      const st = upStepState(p);
      return `<span class="up-chip is-${st}">${st === 'done' ? upSvg('done') : ''}${escapeHtml(UP_LABEL[p])}</span>`;
    }).join('')}</div>`;
}

function closeUpgrade(result) {
  const r = upgradeRun;
  if (!r) return;
  if (r.phase) r.ended[r.phase] = Date.now();
  r.outcome = result.ok ? 'ok' : 'failed';
  r.rolledBack = result.rolledBack === true;
  r.layer.querySelector('#up-title').textContent = result.ok ? `${r.name} is on ${upShort(r.to)}` : `${r.name} was not upgraded`;
  const safe = r.layer.querySelector('#up-safe');
  if (result.ok) safe.hidden = true;
  r.layer.querySelector('#up-actions').hidden = false;
  drawUpgrade();
  upgradeRun = null;
  r.layer.querySelector('[data-act="up-close"]').addEventListener('click', () => {
    r.layer.remove();
    loadModules(true);
  });
}

/**
 * Move one service to a newer version, from the button.
 *
 * Warned about more heavily than a rebuild, because it is a heavier thing: a
 * rebuild rolls back by re-tagging an image still on disk, while a new
 * version may migrate a database on first start — and a migration is not
 * undone by putting the old tag back. Hence the backup, and hence saying so.
 */
async function upgradeVersion(container, from, to) {
  const ok = await confirmDialog({
    title: `Upgrade ${container} to ${upShort(to)}?`,
    bodyHtml: `
      <p>Moving from <code class="mono">${escapeHtml(upShort(from))}</code> to
         <code class="mono">${escapeHtml(upShort(to))}</code>.</p>
      <p class="signin-note">A backup of this app is taken first, automatically. If the app does not
      come back healthy, the previous version is put straight back.</p>
      <p class="signin-note"><strong>Worth knowing:</strong> a new version can migrate its database on
      first start, and putting the old version back does not undo a migration. That is what the
      backup is for. The version is recorded in Podhouse's own state, so a later
      <code class="mono">git pull</code> will not conflict.</p>`,
    confirmLabel: `Upgrade to ${upShort(to)}`,
    danger: true,
    wide: true,
  });
  if (!ok) return;

  openUpgrade(container, from, to);
  const result = await streamUpgrade(container);
  closeUpgrade(result);
  toast(result.ok
    ? `${container} upgraded to ${upShort(to)}.`
    : `${container} was put back on ${upShort(from)} — the log says why.`, result.ok ? 'success' : 'error', 12000);
  loadUpdates();
}

/** "v1.6.2-ls366" -> 1. Null when a tag does not start with a number. */
function upMajor(tag) {
  const m = /^v?(\d+)/i.exec(upShort(tag));
  return m ? Number(m[1]) : null;
}
/** "14 → 17", or the whole tags when one does not start with its version ("pg16.4-ts2.17"). */
function heldVersions(h) {
  const a = upMajor(h.tag);
  const b = upMajor(h.newerVersion);
  return a == null || b == null ? `${h.tag} → ${h.newerVersion}` : `${a} → ${b}`;
}
function sameMajor(v) {
  const a = upMajor(v.tag);
  return a != null && a === upMajor(v.newerVersion);
}

/**
 * Every new version that stays on its major version, one after another, after
 * one confirmation. Each is the same upgrade as its own button — backup
 * first, previous version back if it does not come up — and the server runs
 * one at a time anyway. One that fails is put back and the rest go on.
 */
async function upgradeAll() {
  const list = ((updatesState && updatesState.newVersions) || []).filter(sameMajor);
  if (!list.length) return;
  const ok = await confirmDialog({
    title: `Upgrade ${list.length} apps?`,
    bodyHtml: `
      <ul class="up-list">${list.map((v) => `<li><b>${escapeHtml(v.title || v.container)}</b>
        <span class="mono">${escapeHtml(upShort(v.tag))} → ${escapeHtml(upShort(v.newerVersion))}</span></li>`).join('')}</ul>
      <p class="signin-note">One at a time. Each app is backed up first, and one that does not come back
      healthy is put back on its previous version while the rest carry on.</p>`,
    confirmLabel: `Upgrade ${list.length}`,
    wide: true,
  });
  if (!ok) return;

  const failed = [];
  for (const [i, v] of list.entries()) {
    const run = openUpgrade(v.container, v.tag, v.newerVersion);
    run.layer.querySelector('#up-title').textContent = `Upgrading ${run.name} · ${i + 1} of ${list.length}`;
    const result = await streamUpgrade(v.container);
    if (!result.ok) failed.push(run.name);
    closeUpgrade(result);
    run.layer.remove();
  }
  const done = list.length - failed.length;
  toast(failed.length
    ? `${done} of ${list.length} upgraded. Put back on the previous version: ${failed.join(', ')} — Past updates says why.`
    : `All ${list.length} apps upgraded.`, failed.length ? 'error' : 'success', 15000);
  loadModules(true);
  loadUpdates();
}

/** POST one upgrade and feed its stream to the open dialog; resolves to the final result. */
async function streamUpgrade(container) {
  let result = { ok: false };
  try {
    const res = await fetch('api/updates/upgrade', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ container }),
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const raw of lines) {
        if (!raw.trim()) continue;
        let msg;
        try { msg = JSON.parse(raw); } catch { continue; }
        if (msg.done) result = { ...msg, ok: msg.ok === true };
        else if (msg.event) upgradeEvent(msg.event);
        else if (typeof msg.line === 'string') upgradeLine(msg.line, msg.err);
      }
    }
  } catch (err) {
    upgradeLine(`ERROR: ${err.message}`, true);
  }
  return result;
}

async function runUpdateCheck({ quiet = false } = {}) {
  const btn = $('#check-updates');
  if (btn) { btn.disabled = true; btn.textContent = 'Checking…'; }
  if (!quiet) $('#update-state').textContent = 'Asking each registry for the newest build…';

  // Podhouse itself, alongside the images.
  //
  // "Check now" used to ask the registries and nothing else, so a box whose
  // cached platform answer was stale had no way to refresh it from the
  // interface at all — the button was right there, said "Check now", and did
  // not check the one thing the user was looking at. The only route was
  // `homebox self-update --check` over SSH, which is what this whole feature
  // exists to remove.
  //
  // Deliberately not awaited into the same try: one static JSON file failing
  // should not make the registry check look like it failed too.
  fetch('api/platform/check', { method: 'POST' })
    .then(() => loadPlatform())
    .catch(() => {});

  try {
    const res = await fetch('api/updates/check', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'the check did not complete');
    renderUpdates({ ...data, history: updatesState.history || [] });
    if (!quiet) {
      const n = (data.available || []).length + (data.newVersions || []).length;
      toast(n
        ? `${n} app${n === 1 ? '' : 's'} can be updated.`
        : 'No app updates found.', 'success');
    }
  } catch (err) {
    if (!quiet) toast(err.message, 'error');
    $('#update-state').textContent = `The last check did not finish: ${err.message}`;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Check now'; }
  }
}

/**
 * Apply one update, or all of them, with the server's progress in the same
 * dialog an install uses. Confirmed first, always: this recreates a running
 * container, which means a short outage for that app.
 */
async function applyUpdate(which) {
  const many = which === 'all';
  const target = many
    ? `all ${updatesState.available.length} containers`
    : which;
  const ok = await confirmDialog({
    title: many ? 'Update everything?' : `Update ${which}?`,
    body: `Podhouse will back up the module's config, pull the new image and recreate ${target} `
      + 'one at a time, waiting for each to come back healthy. Anything that does not come back '
      + 'is put straight back on the image it was running. Expect a brief outage per app.',
    confirmLabel: many ? 'Update all' : 'Update',
  });
  if (!ok) return;

  openProgress(many ? 'Updating all containers' : `Updating ${which}`);
  let success = false;
  try {
    const res = await fetch('api/updates/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ container: which }),
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const raw of lines) {
        if (!raw.trim()) continue;
        let msg;
        try { msg = JSON.parse(raw); } catch { continue; }
        if (msg.done) success = msg.ok === true;
        else if (typeof msg.line === 'string') progressLine(msg.line);
      }
    }
  } catch (err) {
    progressLine(`ERROR: ${err.message}`);
  }
  closeProgress(success, success ? 'Update complete' : 'Update did not finish');
  toast(success ? 'Update complete.' : 'The update did not finish — read the log above.', success ? 'success' : 'error');
  loadUpdates();
}

/* ------------------------------------------------------- work in progress */

/**
 * A dialog that shows what the box is doing while it does it.
 *
 * An install pulls images and can take minutes. Saying nothing until the end
 * is exactly when someone decides it has hung and reloads mid-pull, so the
 * server streams compose's own output and it is shown as it arrives.
 */
let progress = null;

function openProgress(title) {
  const layer = document.createElement('div');
  layer.className = 'dialog-layer';
  layer.innerHTML = `
    <div class="dialog is-wide is-progress" role="dialog" aria-modal="true" aria-labelledby="run-title">
      <h3 class="dialog-title" id="run-title"></h3>
      <p class="stay-note" id="run-warning">
        The work continues on the server if you close this page, but this is the only place its output is shown.
      </p>
      <div class="step-chips" id="run-steps"></div>
      <pre class="stream" id="run-stream" tabindex="0" aria-live="polite"></pre>
      <div class="dialog-actions" id="run-actions" hidden>
        <button type="button" class="button is-primary" data-act="progress-close">Close</button>
      </div>
    </div>`;
  document.body.appendChild(layer);
  layer.querySelector('#run-title').textContent = title;

  progress = { overlay: layer, log: layer.querySelector('#run-stream'), steps: layer.querySelector('#run-steps'), stuck: false };
  return progress;
}

/**
 * One line of output. Compose's own words go through untouched; the step
 * chips above are read off them so there is a summary without inventing a
 * second source of truth about what happened.
 *
 * Which stream a line came from is deliberately ignored. `docker compose`
 * writes ALL of its progress to stderr -- "Container x Started" included --
 * so treating stderr as failure paints every successful install red.
 */
function progressLine(line) {
  if (!progress) return;
  const steps = progress.steps;

  // Compose v2 puts the SUBJECT first and the verb last — "Image x Pulling",
  // "Container y Started". Checked against the compose v5.5.1 on this box.
  const m = /^\s*(Image|Container)\s+(\S+)\s+([A-Za-z]+)\s*$/.exec(line);
  if (m) {
    const [, kind, subject, verb] = m;
    const key = `${kind}:${subject}`;
    // An image ref is long and mostly registry; the last segment is the part
    // that identifies it on a chip.
    const label = kind === 'Image' ? subject.split('/').pop() : subject;
    const BUSY = ['Pulling', 'Creating', 'Recreating', 'Starting'];
    const DONE = ['Pulled', 'Created', 'Started', 'Running', 'Healthy', 'Skipped', 'Stopped', 'Removed'];

    const chip = steps.querySelector(`[data-step="${CSS.escape(key)}"]`);
    if (BUSY.includes(verb) && !chip) {
      steps.insertAdjacentHTML('beforeend',
        `<span class="step-chip is-active" data-step="${escapeHtml(key)}">${escapeHtml(verb)} ${escapeHtml(label)}</span>`);
    } else if (DONE.includes(verb)) {
      if (chip) {
        chip.classList.remove('is-active');
        chip.classList.add('is-done');
        chip.textContent = `${verb} ${label}`;
      } else {
        // Already up, so there was never a "busy" line to open a chip.
        steps.insertAdjacentHTML('beforeend',
          `<span class="step-chip is-done" data-step="${escapeHtml(key)}">${escapeHtml(verb)} ${escapeHtml(label)}</span>`);
      }
    }
  }

  // Written as a text node, never innerHTML: this is container output, and
  // an image that prints a tag is not a reason to render it.
  progress.log.appendChild(document.createTextNode(`${line}\n`));
  progress.log.scrollTop = progress.log.scrollHeight;
}

function closeProgress(ok, title) {
  if (!progress) return;
  progress.steps.querySelectorAll('.step-chip.is-active').forEach((el) => {
    el.classList.remove('is-active');
    if (ok) el.classList.add('is-done');
  });
  progress.overlay.querySelector('#run-title').textContent = title;
  progress.overlay.querySelector('#run-warning').hidden = true;
  progress.overlay.querySelector('#run-actions').hidden = false;
  const done = progress;
  progress = null;
  done.overlay.querySelector('[data-act="progress-close"]').addEventListener('click', () => {
    done.overlay.remove();
    loadModules(true);
  });
}

/**
 * Run one module action with its output streamed into the open dialog.
 * Falls back to the non-streaming endpoint if the stream cannot be read, so
 * an old browser still installs — it just does it silently.
 */
async function runActionStreamed(id, action) {
  const mod = state.modules.find((m) => m.id === id);
  const title = mod ? mod.title : id;
  progressLine(`\n==> ${action} ${title}`);
  state.busy.add(id);
  try {
    const res = await fetch(`api/modules/${encodeURIComponent(id)}/${encodeURIComponent(action)}/stream`, { method: 'POST' });
    if (!res.body) {
      const plain = await (await fetch(`api/modules/${encodeURIComponent(id)}/${encodeURIComponent(action)}`, { method: 'POST' })).json();
      progressLine(plain.output || plain.error || '(no output)');
      return plain.ok !== false;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let ok = true;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const raw of lines) {
        if (!raw.trim()) continue;
        let msg;
        try { msg = JSON.parse(raw); } catch { continue; }
        if (msg.done) {
          ok = msg.ok !== false;
          if (msg.error) {
            progressLine(`ERROR: ${msg.error}`);
            // The red border marks a real failure -- the exit code -- not the
            // fact that compose talks on stderr.
            if (progress) progress.log.classList.add('has-error');
          } else {
            progressLine(`==> ${action} finished in ${msg.seconds}s`);
          }
        } else if (typeof msg.line === 'string') {
          progressLine(msg.line);
        }
      }
    }
    return ok;
  } catch (err) {
    progressLine(`ERROR: ${err.message}`);
    if (progress) progress.log.classList.add('has-error');
    return false;
  } finally {
    state.busy.delete(id);
  }
}

/* --------------------------------------------------- staged installs */

/**
 * Clicking a card queues the change; the apply bar commits the batch.
 *
 * Installing is not a small act — it pulls images, creates containers and
 * opens ports on the LAN — and the old behaviour fired on the first click
 * with no way back. Queueing turns a slip into something you can cancel, and
 * lets someone pick four apps and review the whole set once.
 */
function queueChange(id) {
  const mod = state.modules.find((m) => m.id === id);
  if (!mod || mod.required || state.busy.has(id)) return;

  // Toggling back to the state it is already in is not a change: drop it,
  // rather than queueing a no-op that the bar would then count.
  const wanted = state.pending.has(id) ? !state.pending.get(id) : !mod.installed;
  if (wanted === mod.installed) state.pending.delete(id);
  else state.pending.set(id, wanted);

  renderApps();
  renderApplyBar();
}

function cancelPending() {
  state.pending.clear();
  renderApps();
  renderApplyBar();
}

function renderApplyBar() {
  let bar = $('#pending-bar');
  if (!state.pending.size) {
    if (bar) bar.remove();
    return;
  }
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'pending-bar';
    bar.className = 'pending-bar';
    document.body.appendChild(bar);
  }
  const install = [...state.pending.values()].filter(Boolean).length;
  const remove = state.pending.size - install;
  const bits = [];
  if (install) bits.push(`install <strong>${install}</strong>`);
  if (remove) bits.push(`remove <strong>${remove}</strong>`);
  bar.innerHTML = `
    <div class="pending-summary">Ready to ${bits.join(' and ')}</div>
    <div class="pending-actions">
      <button type="button" class="button is-small" id="pending-cancel">Discard</button>
      <button type="button" class="button is-small is-primary" id="pending-apply">Review and apply</button>
    </div>`;
}

/**
 * The second dialog: exactly what is about to happen, before it happens.
 *
 * Counts of containers and ports come from each module's declared services,
 * so this cannot promise something different from what compose will do. The
 * patience notice is here because a first install pulls images and an app
 * that is not reachable after ten seconds looks broken when it is only slow.
 */
function installDisclosure(installIds, removeIds) {
  const byId = new Map(state.modules.map((m) => [m.id, m]));
  const installMods = installIds.map((id) => byId.get(id)).filter(Boolean);
  const removeMods = removeIds.map((id) => byId.get(id)).filter(Boolean);

  let containers = 0;
  let ports = 0;
  let html = '';

  if (installMods.length) {
    html += '<div class="plan-section"><div class="plan-section-title">Will be installed</div>';
    for (const m of installMods) {
      const services = m.services || [];
      containers += services.length;
      const open = services.filter((sv) => sv.port).map((sv) => sv.port);
      ports += open.length;
      html += `<div class="plan-item is-add">
        <div class="plan-item-name">${escapeHtml(m.title)}</div>
        <div class="plan-item-apps">${escapeHtml(services.map((sv) => sv.friendly_name).join(', ') || m.title)}</div>
        <div class="plan-item-detail">
          <span class="plan-chip">${services.length} container${services.length === 1 ? '' : 's'}</span>
          ${open.length ? `<span class="plan-chip mono">port ${escapeHtml(open.join(', '))}</span>` : ''}
          ${m.ram ? `<span class="plan-chip">${escapeHtml(m.ram)} memory</span>` : ''}
        </div>
      </div>`;
    }
    html += '</div>';
  }

  if (removeMods.length) {
    html += '<div class="plan-section"><div class="plan-section-title">Will be removed</div>';
    for (const m of removeMods) {
      html += `<div class="plan-item is-remove">
        <div class="plan-item-name">${escapeHtml(m.title)}</div>
        <div class="plan-item-detail">Its containers are deleted. Settings and data in
          <code>modules/${escapeHtml(m.id)}/config</code> are kept, so a reinstall brings it back as it was.</div>
      </div>`;
    }
    html += '</div>';
  }

  const meta = [];
  if (containers) meta.push(`${containers} container${containers === 1 ? '' : 's'} created`);
  if (ports) meta.push(`${ports} port${ports === 1 ? '' : 's'} opened to your network`);

  const notice = installMods.length ? `<p class="plan-wait">
      First installs take a while: downloading the images is usually one to three minutes, and some
      apps need another minute before their page answers. A tile that does not open straight away is
      most likely still starting.
    </p>` : '';

  // Removing from a card offers the same choice as removing from the sheet:
  // keep the settings for a later reinstall, or erase them for a fresh start.
  const erase = removeMods.length ? `
    <label class="erase-option">
      <input type="checkbox" id="remove-erase-box">
      <span>
        <strong>Erase their settings and data as well</strong>
        <small>Deletes each app's <code class="mono">config</code> folder — its database and accounts.
        Leave it unticked and a reinstall continues where it stopped.</small>
      </span>
    </label>` : '';

  removeDialog.erase = false;
  return confirmDialog({
    title: 'Review changes',
    bodyHtml: `<p class="plan-intro">This is what will happen on the server:</p>
      <div class="plan-list">${html}</div>
      <div class="plan-foot">
        ${meta.length ? `<div class="plan-meta">${escapeHtml(meta.join(' · '))}</div>` : ''}
        ${erase}
        ${notice}
      </div>`,
    confirmLabel: installMods.length ? 'Install' : 'Remove',
    danger: !installMods.length,
    wide: true,
  });
}

async function applyPending() {
  const installIds = [...state.pending.entries()].filter(([, v]) => v).map(([k]) => k);
  const removeIds = [...state.pending.entries()].filter(([, v]) => !v).map(([k]) => k);
  if (!(await installDisclosure(installIds, removeIds))) return undefined;

  state.pending.clear();
  renderApplyBar();
  renderApps();

  const total = installIds.length + removeIds.length;
  openProgress(total === 1 ? 'Working…' : `Working… (${total} apps)`);

  // Sequential, not parallel: two compose projects pulling at once saturate
  // the link, and two sets of progress interleaved in one log is unreadable.
  let ok = true;
  for (const id of installIds) ok = (await runActionStreamed(id, 'install')) && ok;
  // Whatever the disclosure's checkbox said, applied to every app being
  // removed in this batch.
  const removeVerb = removeDialog.erase ? 'purge' : 'remove';
  for (const id of removeIds) ok = (await runActionStreamed(id, removeVerb)) && ok;

  closeProgress(ok, ok ? 'Done' : 'Something went wrong');
  if (ok) toast(total === 1 ? 'Done.' : `${total} apps done.`, 'success');
  else toast('Something failed — the log in the dialog says what.', 'error', 10000);
  return ok;
}

/* ----------------------------------------------------------------- wiring */

// `toggle` does not bubble, hence the capture phase.
document.addEventListener('toggle', (event) => {
  const notes = event.target.closest && event.target.closest('[data-notes]');
  if (!notes) return;
  if (notes.open) state.openNotes.add(notes.dataset.notes);
  else state.openNotes.delete(notes.dataset.notes);
}, true);

document.addEventListener('click', async (event) => {
  const msApp = event.target.closest('[data-ms-app]');
  if (msApp) {
    const id = msApp.dataset.msApp;
    const mod = state.modules.find((m) => m.id === id);
    if (mod && !mod.installed) {
      if (mediaSetOff.has(id)) mediaSetOff.delete(id); else mediaSetOff.add(id);
      renderMediaSet();
    }
    return;
  }
  if (event.target.closest('#ms-go')) { installMediaSet(); return; }
  if (event.target.closest('#ms-connections')) { openMediaConnect(); return; }
  const queueBtn = event.target.closest('[data-queue]');
  if (queueBtn) {
    event.preventDefault();
    queueChange(queueBtn.dataset.queue);
    return;
  }
  const cust = event.target.closest('#customize-open');
  if (cust) {
    customizeOpen($('#customize-pop').hidden);
    return;
  }
  // Anywhere else shuts it, the way every other menu on this page behaves —
  // except inside the panel itself, where the clicks are the point.
  if (!event.target.closest('#customize-pop')) customizeOpen(false);

  const linkTab = event.target.closest('[data-link-tab]');
  if (linkTab) { state.linkTab = linkTab.dataset.linkTab; renderQuickAccess(); return; }
  if (event.target.closest('#sign-out')) { signOut(); return; }
  if (event.target.closest('#pending-cancel')) { cancelPending(); return; }
  if (event.target.closest('#pending-apply')) { applyPending(); return; }

  const actionBtn = event.target.closest('[data-action][data-id]');
  if (actionBtn) {
    event.preventDefault();
    runAction(actionBtn.dataset.id, actionBtn.dataset.action);
    return;
  }
  // The details sheet closes on a click outside it.
  if (state.picked && !event.target.closest('#detail, [data-pick], .modal, .dialog')) {
    state.picked = null;
    renderLauncher(state.modules);
  }
  const pick = event.target.closest('[data-pick]');
  // A tile's link opens the app on its own; only the rest of a tile picks.
  if (pick && !event.target.closest('a.ha-open')) {
    state.picked = state.picked === pick.dataset.pick ? null : pick.dataset.pick;
    renderLauncher(state.modules);
    return;
  }


  const containerBtn = event.target.closest('[data-container][data-caction]');
  if (containerBtn) {
    event.preventDefault();
    runContainerAction(containerBtn.dataset.container, containerBtn.dataset.caction);
    return;
  }
  const logBtn = event.target.closest('[data-log-for]');
  if (logBtn) {
    closeSheet();
    openLogs(logBtn.dataset.logFor);
    return;
  }
  // "Needs you" rows: a page to open, or the one action that runs from here.
  // Backup and storage are Settings tabs rather than top-level pages; keeping
  // that routing here lets the server describe the destination in its own
  // terms without knowing how the browser navigation is arranged.
  const needPage = event.target.closest('[data-need-page]');
  if (needPage) {
    const destinations = {
      backups: { page: 'settings', tab: 'backup' },
      storage: { page: 'settings', tab: 'server' },
    };
    const destination = destinations[needPage.dataset.needPage]
      || { page: needPage.dataset.needPage };
    location.hash = `#${destination.page}`;
    show(destination.page);
    if (destination.tab) showSettingsTab(destination.tab);
    return;
  }
  const needPrune = event.target.closest('[data-need-prune]');
  if (needPrune) {
    pruneImages(needPrune);
    return;
  }
  const toolsPrune = event.target.closest('#tools-prune');
  if (toolsPrune) {
    pruneImages(toolsPrune);
    return;
  }
  const moduleBtn = event.target.closest('[data-module]');
  if (moduleBtn) return openModule(moduleBtn.dataset.module);

  const chip = event.target.closest('[data-category]');
  if (chip) {
    state.category = chip.dataset.category;
    renderCategories();
    renderApps();
    return;
  }
  const logEv = event.target.closest('[data-log-ev]');
  if (logEv) { logEv.parentElement.classList.toggle('is-open'); return undefined; }
  if (event.target.closest('#config-save')) return saveConfig();
  if (event.target.closest('#cfg-discard')) return cfgDiscard();
  const cfgReplace = event.target.closest('[data-cfg-replace]');
  if (cfgReplace) {
    // A secret becomes a field only when someone asks to replace it, and it
    // opens EMPTY: the point is a new value, not reading the old one.
    const row = cfgReplace.closest('.cl-row');
    const field = document.getElementById(cfgReplace.dataset.cfgReplace);
    row.classList.add('is-replacing');
    field.value = '';
    field.type = 'text';
    field.focus();
    cfgDirty();
    return undefined;
  }
  const cfgFocus = event.target.closest('[data-cfg-focus]');
  if (cfgFocus) { const f = document.getElementById(cfgFocus.dataset.cfgFocus); f.focus(); f.select(); return undefined; }

  const showBtn = event.target.closest('[data-config-show]');
  if (showBtn) {
    const field = document.getElementById(showBtn.dataset.configShow);
    const hidden = field.type === 'password';
    field.type = hidden ? 'text' : 'password';
    showBtn.textContent = hidden ? 'Hide' : 'Show';
    return undefined;
  }

  if (event.target.closest('#backup-now')) return createBackup();
  if (event.target.closest('#restore-read')) return stageExistingArchive();
  const openStaged = event.target.closest('[data-restore-open]');
  if (openStaged) return readArchive(openStaged.dataset.restoreOpen);
  const dropStaged = event.target.closest('[data-restore-drop]');
  if (dropStaged) {
    return restoreCall('discard', { id: dropStaged.dataset.restoreDrop })
      .then(() => renderStagedRestores())
      .catch((err) => restoreStatus(err.message, true));
  }
  if (event.target.closest('#restore-apply')) return applyRestore();
  if (event.target.closest('#restore-discard')) return discardRestore();
  if (event.target.closest('#restore-all')) {
    $$('[data-restore-app]').forEach((box) => { box.checked = true; });
    return undefined;
  }

  if (event.target.closest('#key-reveal')) {
    return backupCall('key', {}, (data) => {
      const box = $('#backup-key-text');
      box.textContent = data.key;
      box.hidden = false;
      $('#key-copy').hidden = false;
      $('#key-reveal').textContent = 'Backup key';
    });
  }
  if (event.target.closest('#key-copy')) {
    const key = $('#backup-key-text').textContent;
    navigator.clipboard.writeText(key).then(
      () => { $('#key-copy').textContent = 'Copied'; },
      () => { $('#key-copy').textContent = 'Copy failed'; }
    );
    return undefined;
  }
  if (event.target.closest('#schedule-save')) {
    return backupCall('schedule', {
      enabled: $('#schedule-on').checked,
      preset: $('#schedule-every').value,
      retention: Number($('#schedule-keep').value),
    }, () => {
      toast($('#schedule-on').checked
        ? 'Schedule saved — Podhouse will take config backups on its own.'
        : 'Automatic backups turned off.', 'success');
      loadBackups();
    });
  }

  const verifyBtn = event.target.closest('[data-backup-verify]');
  if (verifyBtn) {
    const name = verifyBtn.dataset.backupVerify;
    verifyBtn.disabled = true;
    verifyBtn.textContent = 'Checking…';
    return backupCall('verify', { name }, () => {
      verifyBtn.textContent = 'Valid';
      toast(`${name} decrypts and authenticates cleanly.`, 'success');
    }).finally(() => { verifyBtn.disabled = false; });
  }

  const deleteBtn = event.target.closest('[data-backup-delete]');
  if (deleteBtn) {
    const name = deleteBtn.dataset.backupDelete;
    const ok = await confirmDialog({
      title: `Delete ${name}?`,
      body: 'There is no undo, and this may be the only copy.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return undefined;
    return backupCall('delete', { name }, () => { toast(`${name} deleted.`, 'success'); loadBackups(); });
  }

  // --- quick access ---
  const qEdit = event.target.closest('[data-quick-edit]');
  if (qEdit) {
    quickFormMode((state.bookmarks || []).find((b) => b.id === qEdit.dataset.quickEdit));
    return undefined;
  }
  const qUp = event.target.closest('[data-quick-up]');
  if (qUp) return moveBookmark(qUp.dataset.quickUp, -1);
  const qDown = event.target.closest('[data-quick-down]');
  if (qDown) return moveBookmark(qDown.dataset.quickDown, 1);
  const qDel = event.target.closest('[data-quick-delete]');
  if (qDel) {
    const item = (state.bookmarks || []).find((b) => b.id === qDel.dataset.quickDelete);
    const ok = await confirmDialog({
      title: `Remove ${item ? item.name : 'this link'}?`,
      body: 'It disappears from Quick access. Nothing else is affected.',
      confirmLabel: 'Remove',
      danger: true,
    });
    if (!ok) return undefined;
    return quickCall('/delete', { id: qDel.dataset.quickDelete }, 'Link removed.');
  }
  if (event.target.closest('#quick-cancel')) { quickFormMode(null); return undefined; }

  // --- launcher contents ---
  const lToggle = event.target.closest('[data-launcher-toggle]');
  if (lToggle) {
    const key = lToggle.dataset.launcherToggle;
    const prefs = state.launcherPrefs;
    prefs.hidden = prefs.hidden.includes(key) ? prefs.hidden.filter((k) => k !== key) : [...prefs.hidden, key];
    writeLauncherPrefs(prefs);
    return undefined;
  }
  const lRename = event.target.closest('[data-launcher-rename]');
  if (lRename) {
    const key = lRename.dataset.launcherRename;
    const over = state.launcherPrefs.overrides[key] || {};
    const row = lRename.closest('.list-row');
    launcherFormMode({
      key,
      detected: true,
      name: over.name || row.querySelector('.list-name').textContent,
      icon: over.icon || '',
    });
    return undefined;
  }
  const lEdit = event.target.closest('[data-launcher-edit]');
  if (lEdit) {
    const item = state.launcherPrefs.custom.find((c) => c.id === lEdit.dataset.launcherEdit);
    if (item) launcherFormMode({ ...item, key: item.id });
    return undefined;
  }
  const lDelete = event.target.closest('[data-launcher-delete]');
  if (lDelete) {
    const id = lDelete.dataset.launcherDelete;
    const prefs = state.launcherPrefs;
    prefs.custom = prefs.custom.filter((c) => c.id !== id);
    writeLauncherPrefs(prefs);
    toast('Link removed.', 'success');
    return undefined;
  }
  if (event.target.closest('#launcher-cancel')) { launcherFormMode(null); return undefined; }

  // --- app store contents ---
  if (event.target.closest('#catalog-add')) { catalogFormMode(null); return undefined; }
  if (event.target.closest('#catalog-cancel')) { $('#catalog-form').hidden = true; return undefined; }

  const cEdit = event.target.closest('[data-catalog-edit]');
  if (cEdit) {
    catalogFormMode(state.modules.find((m) => m.id === cEdit.dataset.catalogEdit));
    return undefined;
  }
  const cReset = event.target.closest('[data-catalog-reset]');
  if (cReset) {
    const id = cReset.dataset.catalogReset;
    const ok = await confirmDialog({
      title: `Reset ${id}?`,
      body: 'Your edits are discarded and the text goes back to what the module ships with.',
      confirmLabel: 'Reset',
    });
    if (!ok) return undefined;
    return catalogCall('override/reset', id, `${id} reset to its original text.`);
  }
  const cDelete = event.target.closest('[data-catalog-delete]');
  if (cDelete) {
    const id = cDelete.dataset.catalogDelete;
    const ok = await confirmDialog({
      title: `Delete ${id}?`,
      body: 'The module directory and its config folder are removed from the server. This cannot be undone.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return undefined;
    return catalogCall('app/delete', id, `${id} deleted.`);
  }

  const stab = event.target.closest('[data-stab]');
  if (stab) return showSettingsTab(stab.dataset.stab);

  const themeBtn = event.target.closest('[data-theme-value]');
  if (themeBtn) return savePrefs({ theme: themeBtn.dataset.themeValue });

  const accentBtn = event.target.closest('[data-accent-value]');
  if (accentBtn) return savePrefs({ accent: accentBtn.dataset.accentValue });
  const bgBtn = event.target.closest('[data-bg-value]');
  if (bgBtn) return savePrefs({ background: bgBtn.dataset.bgValue });

  if (event.target.closest('#sheet-close') || event.target.closest('#sheet-backdrop')) closeSheet();
});

$('#store-query').addEventListener('input', (e) => {
  state.appQuery = e.target.value;
  $('#store-clear').hidden = !e.target.value;
  renderApps();
});
$('#store-clear').addEventListener('click', () => {
  state.appQuery = '';
  $('#store-query').value = '';
  $('#store-clear').hidden = true;
  renderApps();
  $('#store-query').focus();
});
$('#store-order').addEventListener('change', (e) => {
  state.appSort = e.target.value;
  renderApps();
});
$('#schedule-on').addEventListener('change', (e) => {
  $('#schedule-options').hidden = !e.target.checked;
});
$('#backup-kind').addEventListener('change', () => renderBackups());

document.addEventListener('input', (event) => {
  const field = event.target.closest('[data-config-key]');
  if (field) field.classList.toggle('is-changed', field.value !== field.dataset.original);
});

$('#launcher-add-form').addEventListener('submit', submitLauncherForm);
$('#catalog-form').addEventListener('submit', submitCatalogForm);
$('#quick-form').addEventListener('submit', submitQuickForm);
$('#password-form').addEventListener('submit', submitPasswordChange);
state.launcherPrefs = readLauncherPrefs();
buildSideFoot();
settingsPanelsAsGroups();

$('#live-enabled').addEventListener('change', saveInsightPrefs);
$('#pulse-panel').addEventListener('click', (event) => {
  // The timestamp is the refresh control: clicking it drops the server-side
  // caches and asks every app again, which is what someone wants when they
  // just started a download and the card still says nothing is moving.
  if (event.target.closest('#pulse-time')) loadInsights({ force: true });
});

$('#reset-list').addEventListener('click', (event) => {
  const btn = event.target.closest('[data-reset]');
  if (!btn) return;
  const [moduleId, service] = btn.dataset.reset.split(':');
  resetAppLogin(moduleId, service, btn.closest('.unlock-row').querySelector('strong').textContent);
});

$('#storage-kind').addEventListener('change', storageKindChanged);
$('#storage-check').addEventListener('click', probeStorage);
$('#storage-mountpoint').addEventListener('input', checkMountpointCollision);
$('#storage-form').addEventListener('submit', submitStorageForm);
$('#backup-copy-form').addEventListener('submit', submitCopyDir);
$('#storage-list').addEventListener('click', (event) => {
  const btn = event.target.closest('[data-unmount]');
  if (btn) detachStorage(btn.dataset.unmount);
});
$('#storage-probe').addEventListener('click', (event) => {
  // Clicking an export fills the field, so nobody retypes a path they can see.
  const pick = event.target.closest('[data-export]');
  if (pick) $('#storage-share').value = pick.dataset.export;
});

$('#check-updates').addEventListener('click', () => runUpdateCheck());
$('#updates-all').addEventListener('click', () => applyUpdate('all'));
$('#upgrade-all').addEventListener('click', () => upgradeAll());
$('#update-items').addEventListener('click', (event) => {
  const btn = event.target.closest('[data-update]');
  if (btn) { applyUpdate(btn.dataset.update); return; }
  const up = event.target.closest('[data-upgrade]');
  if (!up) return;
  const row = (updatesState.newVersions || []).find((v) => v.container === up.dataset.upgrade);
  if (row) upgradeVersion(row.container, row.tag, row.newerVersion);
});

$('#log-reload').addEventListener('click', () => loadLogs());
$('#log-search').addEventListener('input', () => renderLogs());
$('#log-stick').addEventListener('change', () => renderLogs());
$('#log-picker').addEventListener('change', () => loadLogs());
$('#log-tail').addEventListener('change', () => loadLogs());

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeSheet();
  if (event.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)) {
    location.hash = '#apps';
    event.preventDefault();
    $('#store-query').focus();
  }
});

async function boot() {
  // The dashboard is hidden until the server answers. Doing it the other way
  // round flashes a full page of empty cards at someone who is not signed in.
  $('#gate-form').addEventListener('submit', submitLogin);
  if (await checkAuth()) await init();
}

async function init() {
  try {
    applyPrefs(await (await fetch('api/prefs')).json());
  } catch {
    applyPrefs(state.prefs);
  }
  $('#store-order').value = state.appSort;
  show(currentPage());
  await loadModules(true);
  fetch('api/activity?limit=80').then((r) => r.json()).then((d) => renderActivity(d.entries)).catch(() => {});
  // The nav dot, from the cached answer only. Boot must never wait on a
  // dozen registry round-trips, and it must never set them off either.
  refreshUpdateBadge();
  loadInsights();
  scheduleInsights();
  connect();
  setInterval(() => loadModules(true), 20000);
  // Every five minutes, from the cached answer only. The server does the
  // actual checking on its own schedule; this just notices that it did.
  setInterval(refreshUpdateBadge, 300000);
}

boot();

/* ------------------------------------------------------------------ reports
 *
 * Everything the box can say about itself, in the one place with room for it.
 *
 * This page exists because the three meters in the sidebar were the same
 * numbers the Overview's opening line already gives, squeezed into the
 * narrowest column on the screen and shown as percentages — and a percentage
 * does not tell you whether to worry. 28% of a 99GB disk and 28% of a 500GB
 * disk are different facts.
 */

/** One card: a figure, what it is out of, and the shape it has been making. */
function repCard(title, big, sub, series, color, format) {
  const chart = series.length > 1 ? areaChart(series, color, format) : '';
  return `
    <p class="rep-k">${escapeHtml(title)}</p>
    <p class="rep-v">${escapeHtml(big)}</p>
    <p class="rep-s">${escapeHtml(sub)}</p>
    ${chart || '<p class="rep-wait">sampled every 20 seconds &middot; the shape appears once there are two</p>'}`;
}

/**
 * A filled curve over a series, with the axis taken from the series itself.
 *
 * Same rules as the app panel's trace: the curve passes through every sample,
 * a range too small to matter is drawn flat rather than magnified, and the
 * ends fade because the window is arbitrary — the box did not start when you
 * opened this tab.
 */
function areaChart(series, color, format) {
  const w = 520;
  const h = 96;
  const min = Math.min(...series);
  const max = Math.max(...series);
  const span = Math.max(max - min, max * 0.04, 1);
  const base = max - span;
  const step = w / (series.length - 1);
  const pts = series.map((v, i) => [i * step, h - ((v - base) / span) * (h - 18) - 9]);
  const line = smoothPath(pts);
  const id = `rep-${Math.random().toString(36).slice(2, 8)}`;
  return `
    <svg class="rep-chart" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id="${id}-f" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="${escapeHtml(color)}" stop-opacity="0.24"></stop>
          <stop offset="1" stop-color="${escapeHtml(color)}" stop-opacity="0"></stop>
        </linearGradient>
        <linearGradient id="${id}-e" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stop-color="#000"></stop><stop offset="0.12" stop-color="#fff"></stop>
          <stop offset="0.95" stop-color="#fff"></stop><stop offset="1" stop-color="#000"></stop>
        </linearGradient>
        <mask id="${id}-m"><rect width="${w}" height="${h}" fill="url(#${id}-e)"></rect></mask>
      </defs>
      <g mask="url(#${id}-m)">
        <path d="${line} L ${w},${h} L 0,${h} Z" fill="url(#${id}-f)"></path>
        <path d="${line}" fill="none" stroke="${escapeHtml(color)}" stroke-width="1.6"
          stroke-opacity="0.75" stroke-linejoin="round" stroke-linecap="round"
          vector-effect="non-scaling-stroke"></path>
      </g>
    </svg>
    <p class="rep-foot"><span>${escapeHtml(format(min))}</span><span>${series.length} samples</span><span>${escapeHtml(format(max))}</span></p>`;
}

function renderReports(summary) {
  const m = summary.metrics || {};
  const pct = (n) => `${n}%`;

  $('#rep-sub').textContent = `${summary.host.name || 'this box'} \u00b7 ${state.box.memory.length} samples`
    + ` since this page was opened \u00b7 up ${duration(m.uptime)}`;

  const mem = $('#rep-memory');
  if (mem && m.memory) {
    mem.innerHTML = repCard('Memory', bytes(m.memory.used),
      `of ${bytes(m.memory.total)} \u00b7 ${bytes(m.memory.available)} free`,
      state.box.memory, '#5b8def', bytes);
  }
  const cpu = $('#rep-cpu');
  if (cpu) {
    cpu.innerHTML = repCard('Processor', m.cpu == null ? '--' : `${m.cpu}%`,
      `${m.cores || '?'} cores \u00b7 load ${(m.load || []).map((n) => n.toFixed(2)).join('  ') || '--'}`,
      state.box.cpu, '#34d399', pct);
  }
  const disk = $('#rep-disk');
  if (disk && m.disk) {
    disk.innerHTML = repCard('Disk', m.disk.used == null ? '--' : bytes(m.disk.used),
      m.disk.total == null ? 'unknown' : `of ${bytes(m.disk.total)} \u00b7 ${bytes(m.disk.free)} free`,
      state.box.disk, '#fbbf24', bytes);
  }

  // Network, and - only where the hardware has them - temperature and fans.
  // A card that is not there is the honest form of "this machine cannot say":
  // every VM reports no sensors at all, and a row of dashes would read as a
  // fault in Podhouse rather than as the hypervisor not passing them through.
  const net = $('#rep-net');
  if (net) {
    const n = m.network;
    net.hidden = !n;
    if (n) {
      net.innerHTML = `
        <p class="rep-k">Network</p>
        <p class="rep-v">${n.in == null ? '--' : `${bytes(n.in)}<span class="rep-per">/s in</span>`}</p>
        <p class="rep-s">${n.out == null ? '' : `${bytes(n.out)}/s out · `}${bytes(n.totalIn)} in since boot</p>`;
    }
  }

  const temp = $('#rep-temp');
  if (temp) {
    const t = m.temperature;
    const f = m.fans;
    temp.hidden = !t && !f;
    if (t || f) {
      const rows = (t ? t.readings : []).map((r) =>
        `<div class="rep-sensor"><span>${escapeHtml(r.label)}</span><b>${r.celsius}°C</b></div>`).join('')
        + (f || []).map((x) =>
          `<div class="rep-sensor"><span>${escapeHtml(x.label)}</span><b>${x.rpm} rpm</b></div>`).join('');
      temp.innerHTML = `
        <p class="rep-k">Temperature</p>
        <p class="rep-v">${t ? `${t.hottest.celsius}<span class="rep-per">°C</span>` : '--'}</p>
        <p class="rep-s">${t ? escapeHtml(`${t.hottest.label} on ${t.hottest.chip}`) : 'fans only'}</p>
        <div class="rep-sensors">${rows}</div>`;
    }
  }


  // Where the memory goes. Not a duplicate of the Overview: that shows one app
  // at a time, and the question here is which of them is the box.
  const rows = [];
  for (const mod of state.modules) {
    if (!mod.installed) continue;
    const used = (mod.containers || []).reduce((sum, c) => sum + (c.memory || 0), 0);
    if (used > 0) rows.push({ title: mod.title, used, color: (mod.theme && mod.theme.color) || 'var(--accent)' });
  }
  rows.sort((a, b) => b.used - a.used);
  const total = rows.reduce((sum, r) => sum + r.used, 0);
  const peak = rows.length ? rows[0].used : 1;
  $('#rep-apps-note').textContent = total ? `${bytes(total)} across ${rows.length}` : '';
  $('#rep-apps').innerHTML = rows.length
    ? rows.map((r) => `
      <div class="rep-row">
        <span class="rep-row-name">${escapeHtml(r.title)}</span>
        <span class="rep-row-bar"><i style="width:${Math.max(1, Math.round((r.used / peak) * 100))}%;background:${escapeHtml(r.color)}"></i></span>
        <span class="rep-row-val">${escapeHtml(bytes(r.used))}</span>
      </div>`).join('')
    : '<p class="empty">No app is reporting memory yet.</p>';

  $('#rep-facts').innerHTML = kvRows([
    ['Host', `${summary.host.name} (${summary.host.address})`],
    ['Podhouse', `v${summary.version}`],
    ['Docker', summary.docker ? `${summary.docker.version} \u00b7 API ${summary.docker.apiVersion}` : 'unreachable'],
    ['Uptime', duration(m.uptime)],
    ['Processor', `${m.cores || '?'} cores`],
    ['Disk path', (m.disk && m.disk.path) || '/'],
    ['Apps', `${summary.counts.installed} installed of ${summary.counts.modules}`],
    ['Containers', `${summary.counts.running} running of ${summary.counts.containers}`],
  ]);
}
