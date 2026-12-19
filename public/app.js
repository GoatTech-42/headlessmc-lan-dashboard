'use strict';

const $ = id => document.getElementById(id);
const preview = new URLSearchParams(location.search).get('preview') === '1';
const pages = ['servers', 'clients', 'account', 'backups', 'settings'];
const mobile = matchMedia('(max-width: 760px)');
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const timeFormat = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium', hour12: false });
const statePreview = {
  servers: [{ id: 'survival', name: 'Survival', type: 'Paper', version: '1.21.11', status: 'Running', address: '192.168.1.24:25565', ramMiB: 4096, usedRamMiB: 2160, accepted: true, players: { online: 2, max: 8 }, tps: 20 }],
  account: { status: 'Ready', username: 'PlayerOne', lastRefresh: new Date().toISOString(), available: true },
  clients: [{ id: 'sample-client', name: 'Demo client', profile: 'demo-fabric', status: 'Running', controller: { enabled: true, ready: false, controls: ['forward', 'left', 'back', 'right', 'jump', 'attack', 'use'] } }],
  backups: [], alerts: [], host: { maxRamMiB: 6144, dashboardUrl: location.origin },
};
const previewLogs = [
  ['Loading spawn region for Survival', 'info'],
  ['Preparing spawn area: 100%', 'info'],
  ['Done (3.114s)! For help, type "help"', 'info'],
  ['PlayerOne joined the game', 'info'],
  ['Sam joined the game', 'info'],
  ['[PlayerOne] The path to the village is finished.', 'info'],
  ['[Sam] I put spare torches by spawn.', 'info'],
  ['Saved the game', 'info'],
].map(([text, level], id) => ({ id, time: new Date(Date.now() - (9 - id) * 19500).toISOString(), text, level }));

let state;
let selected;
let page;
let socket;
let reconnectTimer;
let noticeTimer;
let logRequest = 0;
let lastActivity = 0;
let logs = [];
let logServer;
let historyPosition = 0;
let commandHistory = [];
let commandDraft = '';
let inspectorOpen = !mobile.matches;
let overlay;
let overlayOpener;
let sessionShown = false;
let shuttingDown = false;
let stateRequest = 0;

const visible = (id, show) => { $(id).hidden = !show; };
const text = (id, value) => { $(id).textContent = value; };
const label = value => value[0].toUpperCase() + value.slice(1);
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const formatDate = value => value && Number.isFinite(new Date(value).getTime()) ? dateFormat.format(new Date(value)) : '—';
const running = server => server?.status?.toLowerCase() === 'running';
const studioUrl = () => state?.host?.dashboardUrl || location.origin;
const currentServer = () => state?.servers?.find(server => server.id === selected);
const statusColor = status => ({ ready: 'good', running: 'good', refreshing: 'warn', starting: 'warn', stopping: 'warn', 'sign-in needed': 'warn', crashed: 'bad', failed: 'bad' })[String(status).toLowerCase()] || '';
const statusText = value => label(String(value || 'Unknown').replaceAll('_', ' '));

function showNotice(message, error = false) {
  clearTimeout(noticeTimer);
  text('notice', message);
  $('notice').classList.toggle('notice-error', error);
  visible('notice', true);
  noticeTimer = setTimeout(() => visible('notice', false), 4800);
}

function showLogin(message) {
  stateRequest++;
  sessionShown = false;
  state = undefined;
  clearTimeout(reconnectTimer);
  socket?.close();
  socket = undefined;
  clientController.close();
  closeOverlay();
  if ($('modal').open) $('modal').close();
  visible('shell', false);
  visible('loading', false);
  visible('sign-in', true);
  text('login-description', message || 'Enter the password set on the dashboard host.');
  if (!mobile.matches) $('password').focus();
}

async function request(path, data) {
  if (preview) {
    if (data) throw new Error('Preview mode uses sample data. Open the dashboard without ?preview=1 to make changes.');
    return path.startsWith('/api/console') ? { lines: previewLogs } : statePreview;
  }
  const response = await fetch(path, data === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const payload = await response.json();
  if (!response.ok) {
    if (response.status === 401 && path !== '/api/login') showLogin(sessionShown ? 'Your session ended. Sign in again to recover your unsent command.' : null);
    const error = new Error(payload.error || 'Request failed. Check the connection and try again.');
    error.status = response.status;
    throw error;
  }
  return payload;
}

async function act(path, data, options = {}) {
  const button = options.button;
  if (button?.disabled) return;
  if (button) button.disabled = true;
  try {
    await request(path, data);
    options.success?.();
    if (options.message) showNotice(options.message);
    await refresh();
  } catch (error) {
    if (error.status !== 401) {
      const inline = $('modal').open && $('modal').contains(button) ? $('modal-error') : null;
      if (inline) { inline.textContent = error.message; inline.hidden = false; }
      else showNotice(error.message, true);
    }
  } finally {
    if (button?.isConnected) button.disabled = false;
    if (state && page === 'servers') renderServers();
  }
}

function connection(connected) {
  $('connection').dataset.connected = String(connected);
  text('connection', preview ? 'Preview' : connected ? 'Connected' : 'Reconnecting…');
}

function connect() {
  if (!sessionShown || preview || (socket && socket.readyState < 2)) return;
  const current = new WebSocket(new URL('/ws', location.href));
  socket = current;
  current.addEventListener('open', () => {
    connection(true);
    void refresh();
    if (selected) void loadLogs(true);
  });
  current.addEventListener('message', event => {
    if (current !== socket) return;
    try {
      const message = JSON.parse(event.data);
      if (message.type === 'state') void refresh();
      if (message.type === 'line' && message.serverId === selected) {
        if (logs.some(line => line.id === message.line.id)) return;
        logs.push(message.line);
        logs = logs.slice(-750);
        renderLogs();
      }
    } catch { /* Ignore an invalid event; the next state request can recover. */ }
  });
  current.addEventListener('close', event => {
    if (socket !== current || shuttingDown) return;
    socket = undefined;
    if (event.code === 4001) {
      showLogin('Your session ended. Sign in again to recover your unsent command.');
      return;
    }
    connection(false);
    reconnectTimer = setTimeout(async () => { await refresh(); connect(); }, 2000);
  });
}

async function refresh() {
  const sequence = ++stateRequest;
  try {
    const next = await request('/api/state');
    if (sequence !== stateRequest) return;
    const changed = JSON.stringify(state) !== JSON.stringify(next);
    state = next;
    clientController.sync(state.clients ?? []);
    selected = currentServer()?.id || state.servers?.[0]?.id;
    const first = !sessionShown;
    sessionShown = true;
    visible('loading', false);
    visible('sign-in', false);
    visible('shell', true);
    visible('preview-indicator', preview);
    visible('connection', !preview);
    if (first || changed) render();
    if (first && preview) connection(true);
    if (first) connect();
  } catch (error) {
    if (error.status === 401) return;
    if (sequence !== stateRequest) return;
    if (sessionShown) { connection(false); return; }
    visible('loading', true);
    const retry = document.createElement('button');
    retry.textContent = 'Retry connection';
    retry.addEventListener('click', refresh, { once: true });
    $('loading').replaceChildren('Dashboard unavailable. Check that the host is running.', retry);
  }
}

function render() {
  const requested = location.hash.slice(1);
  const next = pages.includes(requested) ? requested : 'servers';
  if (page && page !== next) {
    closeOverlay();
    clientController.close();
  }
  page = next;
  text('breadcrumb', label(page));
  for (const anchor of $('nav').querySelectorAll('a')) {
    if (anchor.dataset.page === page) anchor.setAttribute('aria-current', 'page');
    else anchor.removeAttribute('aria-current');
  }
  visible('server-page', page === 'servers');
  visible('other-page', page !== 'servers');
  if (page === 'servers') renderServers();
  else renderSection();
}

function metric(key, value, modifier = '') {
  return `<div class="metric"><dt>${escape(key)}</dt><dd class="${modifier}">${escape(value)}</dd></div>`;
}

function meterMetric(label, value, amount, max, kind = '') {
  const valid = Number.isFinite(amount) && Number.isFinite(max) && max > 0;
  if (!valid) return metric(label, value);
  const position = Math.max(0, Math.min(amount, max));
  return `<div class="metric has-meter ${kind}"><dt>${escape(label)}</dt><dd>${escape(value)}</dd><meter min="0" max="${max}" value="${position}" aria-label="${escape(label)}"></meter></div>`;
}

function renderServers() {
  const server = currentServer();
  text('server-name', server?.name || 'Servers');
  text('server-meta', server ? `${statusText(server.type)} · Minecraft ${server.version}` : '');
  text('server-state', server ? statusText(server.status) : '');
  $('server-state').className = `status ${statusColor(server?.status)}`;
  visible('server-state', Boolean(server));
  visible('server-meta', Boolean(server));
  visible('server-toolbar', Boolean(server));
  visible('server-grid', Boolean(server));
  visible('server-empty', !server);
  visible('copy-address', Boolean(server?.address));
  visible('inspect', Boolean(server));
  if (!server) return;
  const options = state.servers.map(item => new Option(item.name, item.id, false, item.id === server.id));
  if (Array.from($('server-select').options).map(option => `${option.value}/${option.text}`).join('|') !== options.map(option => `${option.value}/${option.text}`).join('|')) $('server-select').replaceChildren(...options);
  $('server-select').value = server.id;
  visible('eula-open', !server.accepted);
  const status = String(server.status || '').toLowerCase();
  for (const button of $('server-toolbar').querySelectorAll('[data-server-action]')) {
    const action = button.dataset.serverAction;
    button.disabled = !server.accepted || ['starting', 'stopping'].includes(status) || (action === 'start' ? running(server) : !running(server));
  }
  $('command-form').querySelector('button').disabled = !running(server);
  $('players-open').disabled = !running(server);
  $('radar-open').disabled = !running(server) || preview;
  const players = server.players;
  const availableRam = Number.isFinite(server.ramMiB) ? `${(server.ramMiB / 1024).toFixed(1)} GiB` : 'Unavailable';
  const usedRam = server.memoryMiB ?? server.usedRamMiB;
  const ram = Number.isFinite(usedRam) ? `${(usedRam / 1024).toFixed(1)} GiB` : 'Unavailable';
  const playerCount = Number.isFinite(players) ? players : Number.isFinite(players?.online) ? `${players.online}${Number.isFinite(players.max) ? ` / ${players.max}` : ''}` : 'Unavailable';
  const tps = Number.isFinite(server.tps) ? `${server.tps.toFixed(1)} / 20` : 'Unavailable';
  const tpsColor = server.tps < 15 ? 'bad' : server.tps < 18 ? 'warn' : 'good';
  $('metrics').innerHTML = [
    metric('Status', statusText(server.status), `status ${statusColor(server.status)}`),
    meterMetric('Players', playerCount, players?.online, players?.max),
    metric('Process memory', ram),
    metric('Java heap limit', availableRam),
    meterMetric('TPS', tps, server.tps, 20, `tps ${tpsColor}`),
    server.address ? `<div class="metric address"><dt>Join address</dt><dd>${escape(server.address)}</dd></div>` : '',
  ].join('');
  syncOverlay();
  if (logServer !== server.id) void loadLogs();
}

async function loadLogs(force = false) {
  const target = selected;
  if (!target) return;
  const sequence = ++logRequest;
  const preserve = force && logServer === target;
  logServer = target;
  if (!preserve) { logs = []; renderLogs('Loading console…'); }
  try {
    const { lines } = await request(`/api/console?server=${encodeURIComponent(target)}`);
    if (sequence !== logRequest || target !== selected) return;
    logs = [...new Map([...lines, ...logs].map(line => [line.id, line])).values()].slice(-750);
    renderLogs();
  } catch (error) {
    if (sequence === logRequest && error.status !== 401) renderLogs('Console unavailable. Check the connection and reopen this server.');
  }
}

function renderLogs(emptyMessage) {
  const area = $('console');
  const follow = atLatest();
  const query = $('search-console').value.trim().toLowerCase();
  const displayed = logs.filter(line => !query || line.text.toLowerCase().includes(query));
  text('console-filter-count', query ? `${displayed.length} matches` : '');
  const output = document.createDocumentFragment();
  for (const line of displayed) {
    const row = document.createElement('div');
    row.className = 'line';
    const time = document.createElement('time');
    const stamp = new Date(line.time);
    if (Number.isFinite(stamp.getTime())) {
      time.dateTime = stamp.toISOString();
      time.textContent = timeFormat.format(stamp);
    } else time.textContent = '—';
    const level = document.createElement('span');
    const warning = /^(warn|warning)$/i.test(line.level);
    const error = /^(error|fatal)$/i.test(line.level);
    level.className = `line-level${warning ? ' warn' : error ? ' bad' : ''}`;
    level.textContent = warning ? 'WARN' : error ? 'ERROR' : 'INFO';
    const content = document.createElement('span');
    content.className = 'line-message';
    content.textContent = line.text;
    row.append(time, level, content);
    output.append(row);
  }
  if (!displayed.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = emptyMessage || (query ? 'No matching console lines.' : 'No console output yet. Start this server to see its log.');
    output.append(empty);
  }
  area.replaceChildren(output);
  if (follow && !query) area.scrollTop = area.scrollHeight;
  updateLatest();
}

function atLatest() {
  const area = $('console');
  return area.scrollHeight - area.scrollTop - area.clientHeight < 32;
}

function updateLatest() {
  visible('jump-latest', !$('search-console').value.trim() && !atLatest());
}

$('console').addEventListener('scroll', updateLatest, { passive: true });
$('jump-latest').addEventListener('click', () => {
  const area = $('console');
  area.scrollTop = area.scrollHeight;
  area.focus({ preventScroll: true });
  updateLatest();
});

function microsoftLink(value) {
  try {
    const url = new URL(value);
    const hosts = ['microsoft.com', 'www.microsoft.com', 'login.microsoftonline.com', 'login.live.com'];
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && hosts.includes(url.hostname) ? url.href : null;
  } catch { return null; }
}

function renderSection() {
  const heading = `<div class="heading-row"><h1>${label(page)}</h1></div>`;
  const wrapper = $('other-page');
  if (page === 'account') {
    const account = state.account ?? {};
    const deviceUrl = microsoftLink(account.device?.url);
    wrapper.innerHTML = `${heading}<section class="panel content-panel"><h2>Minecraft account</h2><dl class="metrics">${metric('Status', statusText(account.status || 'Sign-in needed'), `status ${statusColor(account.status)}`)}${metric('Username', account.username || '—')}${metric('Last refresh', formatDate(account.lastRefresh))}</dl>${account.message ? `<p class="muted">${escape(account.message)}</p>` : ''}${account.device && deviceUrl ? `<p>Enter this code on Microsoft’s sign-in page.</p><code class="device-code">${escape(account.device.code)}</code><a href="${escape(deviceUrl)}" target="_blank" rel="noopener noreferrer">Open Microsoft sign-in</a>` : ''}<div class="actions"><button class="primary" data-account="login" ${account.available === false || account.busy || account.device ? 'disabled' : ''}>Sign in with Microsoft</button><button data-account="refresh" ${account.available === false || account.busy ? 'disabled' : ''}>Refresh session</button></div></section>`;
  } else if (page === 'clients') {
    const clients = state.clients || [];
    const rows = clients.map(client => `<div class="row"><div><strong>${escape(client.name)}</strong><small>${escape(client.profile)} · ${escape(statusText(client.status))}</small></div><div class="actions">${clientController.opener(client, { preview })}<button data-client="start" data-id="${escape(client.id)}" ${running(client) ? 'disabled' : ''}>Start</button><button data-client="stop" data-id="${escape(client.id)}" ${running(client) ? '' : 'disabled'}>Stop</button></div></div>`).join('');
    wrapper.innerHTML = `${heading}<section class="panel content-panel"><h2>Headless clients</h2>${rows ? `<div class="rows">${rows}</div>` : '<p class="muted">Add an installed HeadlessMC profile to launch a client from this dashboard.</p>'}<div class="actions"><button class="primary" data-ui="client">Add client</button></div></section>`;
  } else if (page === 'backups') {
    const backups = state.backups || [];
    const rows = backups.map(backup => `<div class="row"><div><strong>${escape(state.servers.find(server => server.id === backup.serverId)?.name || 'Server')}</strong><small>${escape(formatDate(backup.created))}</small></div><button data-restore="${escape(backup.id)}" data-id="${escape(backup.serverId)}">Restore</button></div>`).join('');
    wrapper.innerHTML = `${heading}<section class="panel content-panel"><h2>World backups</h2>${rows ? `<div class="rows">${rows}</div>` : '<p class="muted">No backups yet. Create a backup after setting up a server.</p>'}<div class="actions"><button class="primary" data-ui="backup" ${currentServer() ? '' : 'disabled'}>Back up ${escape(currentServer()?.name || 'server')}</button></div></section>`;
  } else {
    const alerts = (state.alerts || []).map(alert => `<div class="row">${escape(alert.message)}</div>`).join('');
    const server = currentServer();
    const stopped = server && server.status?.toLowerCase() === 'stopped';
    wrapper.innerHTML = `${heading}<section class="panel content-panel"><h2>Phone access</h2><p class="muted">Open the dashboard while connected to the same local network.</p><p>${escape(studioUrl())}</p>${preview ? '' : '<img src="/api/qr.svg" alt="QR code for this dashboard’s LAN address" width="136" height="136">'}<div class="actions"><button data-ui="copy-url">Copy dashboard link</button></div></section><section class="panel content-panel"><h2>Server properties</h2><p class="muted">${stopped ? `Edit supported settings for ${escape(server.name)}.` : 'Select and stop a server before editing its properties.'}</p><div class="actions"><button data-ui="properties" ${stopped ? '' : 'disabled'}>Edit properties</button></div></section><section class="panel content-panel"><h2>Modrinth projects</h2><p class="muted">Review exact files and required dependencies for the selected server before installing.</p><div class="actions"><button data-ui="modrinth" ${stopped ? '' : 'disabled'}>Review installation</button></div></section><section class="panel content-panel"><h2>Alerts</h2>${alerts ? `<div class="rows">${alerts}</div>` : '<p class="muted">No alerts.</p>'}</section><section class="panel content-panel"><h2>Dashboard sessions</h2><div class="actions"><button data-ui="logout">Sign out</button><button data-ui="logout-all">Sign out everywhere</button></div></section>`;
  }
}

function syncOverlay() {
  $('sidebar').classList.toggle('open', overlay === 'nav');
  $('nav-open').setAttribute('aria-expanded', String(overlay === 'nav'));
  $('nav-open').closest('.topbar').inert = overlay === 'nav';
  $('main').inert = overlay === 'nav';
  const inspectorVisible = mobile.matches ? overlay === 'inspector' : inspectorOpen;
  $('inspect').setAttribute('aria-expanded', String(inspectorVisible));
  $('server-grid').classList.toggle('inspector-closed', !inspectorVisible);
  visible('inspector', inspectorVisible);
  visible('scrim', Boolean(overlay));
  if (overlay === 'inspector') {
    $('inspector').setAttribute('role', 'dialog');
    $('inspector').setAttribute('aria-modal', 'true');
  } else {
    $('inspector').removeAttribute('role');
    $('inspector').removeAttribute('aria-modal');
  }
  $('sidebar').inert = overlay === 'inspector';
  $('server-page').querySelector('.heading-row').inert = overlay === 'inspector';
  $('server-toolbar').inert = overlay === 'inspector';
  $('server-grid').querySelector('.console-panel').inert = overlay === 'inspector';
  $('server-empty').inert = overlay === 'inspector';
  $('nav-open').closest('.topbar').inert = Boolean(overlay);
}

function openOverlay(name, trigger) {
  overlay = name;
  overlayOpener = trigger;
  syncOverlay();
  $(name === 'nav' ? 'nav-close' : 'hide-inspector').focus();
}

function closeOverlay(restoreFocus = true) {
  const opener = overlayOpener;
  overlay = undefined;
  overlayOpener = undefined;
  syncOverlay();
  if (restoreFocus) opener?.focus();
}

function modal(title, body, submitLabel, onSubmit) {
  const dialog = $('modal');
  if (dialog.open) dialog.close();
  $('modal-content').innerHTML = `<form autocomplete="off"><h2 id="modal-title">${escape(title)}</h2>${body}<p id="modal-error" role="alert" hidden></p><div class="actions"><button id="dismiss-modal" type="button">Cancel</button><button class="primary" type="submit">${escape(submitLabel)}</button></div></form>`;
  $('dismiss-modal').addEventListener('click', () => dialog.close());
  const form = dialog.querySelector('form');
  form.addEventListener('submit', event => {
    event.preventDefault();
    visible('modal-error', false);
    const submit = form.querySelector('[type="submit"]');
    onSubmit(Object.fromEntries(new FormData(form)), submit);
  });
  dialog.showModal();
}

function confirmAction(title, message, buttonLabel, task) {
  modal(title, `<p>${escape(message)}</p>`, buttonLabel, (_, button) => task(button));
}

function serverAction(action, values = {}, options = {}) {
  const id = values.id || selected;
  return act('/api/server', { id, action, ...values }, options);
}

function newServer() {
  const max = Math.max(512, Number(state.host?.maxRamMiB) || 4096);
  const initial = Math.min(2048, max);
  modal('Create server', `<div class="fields"><label>Server name<input name="name" maxlength="40" placeholder="Survival…" required></label><label>Server type<select name="type"><option value="paper">Paper</option><option value="vanilla">Vanilla</option><option value="fabric">Fabric</option><option value="neoforge">NeoForge</option></select></label><label>Minecraft version<input name="version" value="1.21.11" spellcheck="false" required></label><label>RAM <output id="ram-output">${initial} MiB</output><input name="ramMiB" id="ram-slider" type="range" min="512" max="${max}" step="128" value="${initial}"></label></div>`, 'Create server', (fields, button) => {
    fields.ramMiB = Number(fields.ramMiB);
    void act('/api/servers', fields, { button, success: () => $('modal').close(), message: 'Server created.' });
  });
  $('ram-slider').addEventListener('input', event => text('ram-output', `${event.target.value} MiB`));
}

function managePlayers() {
  modal('Manage players', '<div class="fields"><label>Username<input name="username" spellcheck="false" pattern="[A-Za-z0-9_]{3,16}" required></label><label>Action<select name="operation"><option value="whitelistAdd">Add to whitelist</option><option value="whitelistRemove">Remove from whitelist</option><option value="op">Grant operator</option><option value="deop">Revoke operator</option><option value="kick">Kick</option></select></label></div>', 'Apply action', (fields, button) => void serverAction('player', fields, { button, success: () => $('modal').close() }));
}

function openRadar() {
  const id = selected;
  const username = escape(state.account?.username ?? '');
  modal('Entity radar', `<div class="fields"><label>Center on player<input name="username" value="${username}" spellcheck="false" pattern="[A-Za-z0-9_]{3,16}" required></label></div>
    <p class="muted">Scan loaded entities within 32 blocks on this server.</p>
    <p class="muted" id="radar-status" role="status">Enter a connected username and scan.</p>
    <canvas id="radar-plot" width="320" height="320" aria-label="North-up map of nearby players and entities" hidden></canvas>
    <ul id="radar-results"></ul>`, 'Scan', async (fields, button) => {
    const form = button.form;
    const status = form.querySelector('#radar-status');
    button.disabled = true;
    status.textContent = 'Scanning…';
    form.querySelector('#radar-plot').hidden = true;
    form.querySelector('#radar-results').replaceChildren();
    try {
      const scan = await request('/api/server', { id, action: 'radar', username: fields.username });
      if (form.isConnected && $('modal').open) drawRadar(form, scan);
    } catch (error) {
      if (form.isConnected && $('modal').open) status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}

function drawRadar(form, { origin, radius, limit, entries }) {
  const canvas = form.querySelector('#radar-plot');
  const pen = canvas.getContext('2d');
  const center = canvas.width / 2;
  const ring = center - 20;
  pen.clearRect(0, 0, canvas.width, canvas.height);
  pen.strokeStyle = '#56565e';
  for (const size of [ring / 2, ring]) {
    pen.beginPath();
    pen.arc(center, center, size, 0, 2 * Math.PI);
    pen.stroke();
  }
  pen.fillStyle = '#fff';
  pen.textAlign = 'center';
  pen.fillText('N', center, 15);
  function point(x, z, color, size) {
    pen.fillStyle = color;
    pen.fillRect(center + x * ring / radius - size / 2, center + z * ring / radius - size / 2, size, size);
  }
  const list = form.querySelector('#radar-results');
  const sorted = entries.map(entity => ({ ...entity, distance: Math.hypot(entity.x - origin.x, entity.y - origin.y, entity.z - origin.z) }))
    .filter(entity => entity.distance <= radius + 2).sort((a, b) => a.distance - b.distance);
  for (const entity of sorted) {
    const player = entity.kind === 'player';
    point(entity.x - origin.x, entity.z - origin.z, player ? '#0A84FF' : '#d1d1d6', player ? 8 : 4);
    const row = document.createElement('li');
    row.textContent = `${entity.name} · ${player ? 'Player' : 'Entity'} · ${entity.distance.toFixed(1)} blocks · ΔY ${(entity.y - origin.y).toFixed(1)}`;
    list.append(row);
  }
  point(0, 0, '#30D158', 6);
  canvas.hidden = false;
  form.querySelector('#radar-status').textContent = sorted.length
    ? `${sorted.length} nearby · Green: center · Blue: players · Gray: entities${entries.filter(entity => entity.kind === 'player').length >= limit || entries.filter(entity => entity.kind !== 'player').length >= limit ? ' · Scan limit reached' : ''}`
    : 'No other loaded entities or players in range.';
}

async function editProperties(trigger) {
  if (trigger.disabled) return;
  trigger.disabled = true;
  const id = selected;
  try {
    const result = await request('/api/server', { action: 'readProperties', id });
    const values = { 'max-players': 20, difficulty: 'easy', gamemode: 'survival', 'view-distance': 10, 'simulation-distance': 10, 'spawn-protection': 16, pvp: true, ramMiB: currentServer()?.ramMiB, ...result.values };
    const options = (items, selectedValue) => items.map(value => `<option value="${value}" ${selectedValue === value ? 'selected' : ''}>${label(value)}</option>`).join('');
    const maxRam = Math.max(512, Number(state.host?.maxRamMiB) || 4096);
    const numeric = (key, min, max) => `<input name="${key}" type="number" min="${min}" max="${max}" value="${escape(values[key])}" required>`;
    const check = (key, title) => `<label class="checkbox"><input name="${key}" type="checkbox" ${values[key] ? 'checked' : ''}> ${title}</label>`;
    modal('Server properties', `<div class="fields property-fields"><label>Message of the day<input name="motd" maxlength="160" value="${escape(values.motd)}"></label><label>Maximum players${numeric('max-players', 1, 100)}</label><label>Difficulty<select name="difficulty">${options(['peaceful', 'easy', 'normal', 'hard'], values.difficulty)}</select></label><label>Game mode<select name="gamemode">${options(['survival', 'creative', 'adventure', 'spectator'], values.gamemode)}</select></label><label>View distance${numeric('view-distance', 2, 32)}</label><label>Simulation distance${numeric('simulation-distance', 2, 32)}</label><label>Spawn protection${numeric('spawn-protection', 0, 64)}</label><label>RAM limit (MiB)${numeric('ramMiB', 512, maxRam)}</label>${check('white-list', 'Enable whitelist')}${check('enforce-whitelist', 'Enforce whitelist')}${check('pvp', 'Enable PvP')}</div><p>Settings apply on the next start.</p>`, 'Save settings', (fields, button) => {
      for (const key of ['max-players', 'view-distance', 'simulation-distance', 'spawn-protection', 'ramMiB']) fields[key] = Number(fields[key]);
      for (const key of ['white-list', 'enforce-whitelist', 'pvp']) fields[key] = Object.hasOwn(fields, key);
      void serverAction('properties', { id, values: fields }, { button, success: () => $('modal').close(), message: 'Server settings saved.' });
    });
  } catch (error) { if (error.status !== 401) showNotice(error.message, true); }
  finally { trigger.disabled = false; }
}

function modrinth() {
  const id = selected;
  modal('Review Modrinth installation', '<div class="fields"><label>Project slug or ID<input name="project" maxlength="64" spellcheck="false" placeholder="luckperms…" required></label></div>', 'Find compatible files', async (fields, button) => {
    button.disabled = true;
    try {
      const plan = await request('/api/server', { id, action: 'modrinthPlan', project: fields.project.trim() });
      if (!button.isConnected) return;
      const modrinthUrl = url => typeof url === 'string' && /^https:\/\/modrinth\.com\/(project|plugin|mod|user|organization)\/[A-Za-z0-9_-]+$/.test(url) ? escape(url) : null;
      const rows = plan.files.map(file => {
        const projectUrl = modrinthUrl(file.projectUrl);
        const publisherUrl = modrinthUrl(file.publisherUrl);
        const projectTitle = escape(file.projectTitle);
        return `<div class="row"><div><strong>${projectUrl ? `<a href="${projectUrl}" target="_blank" rel="noopener noreferrer">${projectTitle}</a>` : projectTitle} · ${escape(file.versionNumber)}</strong><small>${escape(file.filename)}</small>${file.publisherId ? `<small>Publisher ${publisherUrl ? `<a href="${publisherUrl}" target="_blank" rel="noopener noreferrer">${escape(file.publisherId)}</a>` : escape(file.publisherId)}</small>` : ''}</div></div>`;
      }).join('');
      modal('Install these files?', `<div class="rows">${rows}</div><p>Only install code from projects and publishers you trust. This plan expires at ${escape(formatDate(plan.expiresAt))}.</p>`, 'Install files', (_, submit) => void serverAction('modrinthInstall', { id, planId: plan.planId }, { button: submit, success: () => $('modal').close(), message: 'Modrinth files installed.' }));
    } catch (error) {
      if (button.isConnected && error.status !== 401) { text('modal-error', error.message); visible('modal-error', true); }
    } finally { if (button.isConnected) button.disabled = false; }
  });
}

async function copy(value) {
  try {
    await navigator.clipboard.writeText(value);
    showNotice('Copied to clipboard.');
  } catch {
    modal('Copy address', `<div class="fields"><label>Address<input id="copy-fallback" value="${escape(value)}" readonly></label></div>`, 'Done', () => $('modal').close());
    $('copy-fallback').focus();
    $('copy-fallback').select();
  }
}

function openPalette() {
  if (!sessionShown || $('modal').open) return;
  closeOverlay();
  const dialog = $('modal');
  $('modal-content').innerHTML = `<div class="fields"><h2 id="modal-title">Command palette</h2><label>Find an action<input id="palette-search" type="search" autocomplete="off" placeholder="Search actions…"></label></div><div id="palette-results" class="palette-results"></div><div class="actions"><button type="button" id="dismiss-modal">Close</button></div>`;
  const actions = pages.map(key => [`Open ${key}`, () => { location.hash = key; }]);
  actions.push(['Create server', newServer]);
  if (currentServer()?.address) actions.push(['Copy server address', () => void copy(currentServer().address)]);
  const input = $('palette-search');
  const results = $('palette-results');
  const filter = () => {
    const matches = actions.filter(([name]) => name.toLowerCase().includes(input.value.trim().toLowerCase()));
    results.replaceChildren(...matches.map(([name, callback]) => {
      const button = document.createElement('button');
      button.textContent = name;
      button.addEventListener('click', () => { dialog.close(); callback(); });
      return button;
    }));
    if (!matches.length) results.textContent = 'No matching actions.';
  };
  input.addEventListener('input', filter);
  input.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown') { event.preventDefault(); results.querySelector('button')?.focus(); }
    if (event.key === 'Enter') { event.preventDefault(); results.querySelector('button')?.click(); }
  });
  $('dismiss-modal').addEventListener('click', () => dialog.close());
  filter();
  dialog.showModal();
  input.focus();
}

$('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('login-form').querySelector('button');
  button.disabled = true;
  visible('login-error', false);
  try {
    await request('/api/login', { password: $('password').value });
    $('password').value = '';
    await refresh();
    $('main').focus();
  } catch (error) {
    text('login-error', error.message);
    visible('login-error', true);
    $('password').focus();
  } finally { button.disabled = false; }
});

$('nav-open').addEventListener('click', event => openOverlay('nav', event.currentTarget));
$('nav-close').addEventListener('click', () => closeOverlay());
$('scrim').addEventListener('click', () => closeOverlay());
$('nav').addEventListener('click', event => { if (overlay && event.target.closest('a')) closeOverlay(); });
$('inspect').addEventListener('click', event => {
  if (mobile.matches) openOverlay('inspector', event.currentTarget);
  else { inspectorOpen = !inspectorOpen; syncOverlay(); }
});
$('hide-inspector').addEventListener('click', () => {
  if (mobile.matches) closeOverlay();
  else { inspectorOpen = false; syncOverlay(); $('inspect').focus(); }
});
mobile.addEventListener('change', () => closeOverlay(false));
$('palette-open').addEventListener('click', openPalette);
$('new-server').addEventListener('click', newServer);
$('players-open').addEventListener('click', () => { closeOverlay(); managePlayers(); });
$('radar-open').addEventListener('click', () => { closeOverlay(); openRadar(); });
$('copy-address').addEventListener('click', () => void copy(currentServer().address));
$('server-select').addEventListener('change', event => { selected = event.target.value; renderServers(); });
$('search-console').addEventListener('input', () => renderLogs());
$('server-toolbar').addEventListener('click', event => {
  const button = event.target.closest('[data-server-action]');
  if (!button) return;
  const action = button.dataset.serverAction;
  if (action === 'start') void serverAction(action, {}, { button });
  else confirmAction(`${label(action)} server`, `${label(action)} ${currentServer().name}? Connected players will disconnect.`, label(action), submit => void serverAction(action, {}, { button: submit, success: () => $('modal').close() }));
});
$('eula-open').addEventListener('click', () => {
  modal('Minecraft EULA', '<p>Read the official End User License Agreement before starting this server.</p><a class="eula-link" href="https://www.minecraft.net/en-us/eula" target="_blank" rel="noopener noreferrer">Read the Minecraft EULA</a><p>By choosing Accept EULA, you confirm you agree to the terms.</p>', 'Accept EULA', (_, button) => void serverAction('accept', {}, { button, success: () => $('modal').close() }));
});

$('command').addEventListener('input', event => {
  commandDraft = event.target.value;
  historyPosition = commandHistory.length;
});
$('command').addEventListener('keydown', event => {
  if (!['ArrowUp', 'ArrowDown'].includes(event.key) || !commandHistory.length) return;
  event.preventDefault();
  const offset = event.key === 'ArrowUp' ? -1 : 1;
  historyPosition = Math.max(0, Math.min(commandHistory.length, historyPosition + offset));
  event.target.value = commandHistory[historyPosition] ?? commandDraft;
});
$('command-form').addEventListener('submit', event => {
  event.preventDefault();
  const input = $('command');
  const original = input.value;
  const command = original.trim();
  if (!command || !running(currentServer())) return;
  void serverAction('command', { command }, {
    button: $('command-form').querySelector('button'),
    success: () => {
      if (commandHistory.at(-1) !== command) commandHistory = [...commandHistory.slice(-49), command];
      historyPosition = commandHistory.length;
      if (input.value === original) { input.value = ''; commandDraft = ''; }
      input.focus();
    },
  });
});

$('other-page').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  const { ui, account, client, id, restore, controllerClient } = button.dataset;
  if (controllerClient) {
    const target = state.clients?.find(item => item.id === controllerClient);
    if (target) clientController.open(target, button, { preview });
    return;
  }
  if (account) void act('/api/account', { action: account }, { button });
  if (client) void act('/api/client', { action: client, id }, { button });
  if (restore) confirmAction('Restore world', 'Restore the selected backup? Stop the server before restoring.', 'Restore world', submit => void serverAction('restore', { id, backupId: restore }, { button: submit, success: () => $('modal').close() }));
  if (ui === 'client') modal('Add client', '<div class="fields"><label>Client name<input name="name" maxlength="40" required></label><label>Installed HeadlessMC profile<input name="profile" spellcheck="false" required></label></div>', 'Add client', (fields, submit) => void act('/api/client', { action: 'create', ...fields }, { button: submit, success: () => $('modal').close() }));
  if (ui === 'backup') void serverAction('backup', {}, { button, message: 'Backup requested.' });
  if (ui === 'copy-url') void copy(studioUrl());
  if (ui === 'properties') void editProperties(button);
  if (ui === 'modrinth') modrinth();
  if (ui === 'logout' || ui === 'logout-all') {
    const everywhere = ui === 'logout-all';
    const signOut = submit => void act('/api/logout', { everywhere }, { button: submit, success: () => showLogin() });
    if (everywhere) confirmAction('Sign out everywhere', 'End every dashboard session?', 'Sign out everywhere', signOut);
    else signOut(button);
  }
});

window.addEventListener('hashchange', () => { if (state) render(); });
window.addEventListener('pagehide', () => { shuttingDown = true; socket?.close(); });
window.addEventListener('pageshow', event => { if (event.persisted) { shuttingDown = false; socket = undefined; void refresh().then(connect); } });
document.addEventListener('keydown', event => {
  if (document.querySelector('.client-controller[open]')) return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); openPalette(); }
  if (!overlay || $('modal').open) return;
  if (event.key === 'Escape') { event.preventDefault(); closeOverlay(); }
  if (event.key !== 'Tab') return;
  const controls = Array.from($(overlay === 'nav' ? 'sidebar' : 'inspector').querySelectorAll('a[href],button:not(:disabled)')).filter(control => !control.hidden);
  const boundary = event.shiftKey ? controls[0] : controls.at(-1);
  if (document.activeElement === boundary) { event.preventDefault(); (event.shiftKey ? controls.at(-1) : controls[0])?.focus(); }
});
function recordActivity() {
  if (preview || !sessionShown || Date.now() - lastActivity < 60000) return;
  lastActivity = Date.now();
  void request('/api/activity', {}).catch(() => {});
}
document.addEventListener('pointerdown', recordActivity);
document.addEventListener('keydown', recordActivity);

for (const command of ['help', 'list', 'say', 'whitelist list']) $('completions').append(new Option(command));
void refresh();
