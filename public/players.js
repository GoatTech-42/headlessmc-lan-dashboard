'use strict';

const get = id => document.getElementById(id);
const preview = new URLSearchParams(location.search).get('preview') === '1';
const categories = {
  player: { label: 'Player', color: '#f2f2f2' }, hostile: { label: 'Hostile', color: '#f3a187' },
  animal: { label: 'Animal', color: '#a9d1bb' }, other: { label: 'Other entity', color: '#adadad' },
};
const sampleClient = { id: 'sample', name: 'Demo scout', profile: 'fabric-1.21.11', status: 'Running', controller: { enabled: true, ready: true, holdPreset: true, controls: [] } };
const sampleStacks = {
  5: ['iron_helmet', 'Iron Helmet', 1], 8: ['iron_boots', 'Iron Boots', 1],
  9: ['oak_planks', 'Oak Planks', 40], 10: ['cobblestone', 'Cobblestone', 32],
  13: ['iron_ingot', 'Iron Ingot', 16], 36: ['iron_pickaxe', 'Iron Pickaxe', 1],
  37: ['bread', 'Bread', 12], 38: ['torch', 'Torch', 18], 45: ['shield', 'Shield', 1],
};
const sampleRadar = {
  connected: true, origin: { x: 122, y: 64, z: -38 },
  inventory: { editable: true, open: false, revision: 0, selected: 0,
    slots: Array.from({ length: 46 }, (_, i) => {
      const entry = sampleStacks[i];
      return entry ? { id: `minecraft:${entry[0]}`, name: entry[1], count: entry[2] } : null;
    }) },
  entries: [
    { id: 1, kind: 'player', name: 'DemoGuest', position: { x: 132, y: 64, z: -49 } },
    { id: 2, kind: 'hostile', position: { x: 106, y: 62, z: -30 } },
    { id: 3, kind: 'animal', position: { x: 114, y: 64, z: -24 } },
    { id: 4, kind: 'animal', position: { x: 128, y: 65, z: -18 } },
    { id: 5, kind: 'other', position: { x: 141, y: 64, z: -36 } },
  ],
};
const sampleVisitorNow = Date.now();
const sampleVisitorLog = {
  generatedAt: sampleVisitorNow,
  retentionMs: 7 * 24 * 60 * 60 * 1000,
  cutoff: sampleVisitorNow - 7 * 24 * 60 * 60 * 1000,
  visitors: [
    { name: 'DemoGuest', firstSeen: sampleVisitorNow - 86_400_000, lastSeen: sampleVisitorNow - 2_000,
      visitCount: 2, nearby: true, durationMs: 112_000 },
    { name: 'TrailScout', firstSeen: sampleVisitorNow - 2 * 86_400_000,
      lastSeen: sampleVisitorNow - 2 * 86_400_000 + 45_000, visitCount: 1, nearby: false, durationMs: 45_000 },
  ],
  visits: [
    { clientId: 'sample', name: 'DemoGuest', firstSeen: sampleVisitorNow - 90_000, lastSeen: sampleVisitorNow - 2_000, nearby: true },
    { clientId: 'sample', name: 'DemoGuest', firstSeen: sampleVisitorNow - 86_400_000,
      lastSeen: sampleVisitorNow - 86_400_000 + 24_000, nearby: false },
    { clientId: 'sample', name: 'TrailScout', firstSeen: sampleVisitorNow - 2 * 86_400_000,
      lastSeen: sampleVisitorNow - 2 * 86_400_000 + 45_000, nearby: false },
  ],
};
let state;
let selected;
let rosterSignature;
let activitySignature;
let polling = false;
let signedIn = false;
let lastTelemetry;
let togglePending = false;
let detectionsSignature;
let visitorLog;
let visitorSignature;
let commandHistory = [];
let commandDraft = '';
let commandHistoryPosition = 0;
let commandClientId;

async function request(path, payload) {
  const response = await fetch(path, payload === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error ?? 'Request failed.'), { status: response.status });
  return data;
}

const inventoryWorkspace = createInventoryWorkspace(payload => request('/api/client-input', payload), refresh, preview);
const pages = ['players', 'visitors', 'inventory', 'scripts', 'account'];

function currentPage() {
  const page = location.hash.slice(1);
  return pages.includes(page) ? page : 'players';
}

function route() {
  const page = currentPage();
  for (const name of pages) get(`${name}-page`).hidden = page !== name;
  get('location-label').textContent = page[0].toUpperCase() + page.slice(1);
  for (const link of document.querySelectorAll('.player-rail nav a')) {
    if (link.hash === `#${page}`) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (page === 'visitors') renderVisitors();
  const current = state?.clients?.find(client => client.id === selected);
  const inventoryOpen = lastTelemetry?.clientId === selected && lastTelemetry?.radar?.inventory?.open;
  const scriptClient = current && inventoryOpen ? { ...current, controller: { ...current.controller, ready: false } } : current;
  clientController.renderScriptEditor(get('script-editor'), scriptClient, { preview, visible: page === 'scripts' });
}

function item(text, className) {
  const li = document.createElement('li');
  li.textContent = text;
  if (className) li.className = className;
  return li;
}

function renderState() {
  const clients = state.clients ?? [];
  clientController.sync(clients);
  if (!clients.some(client => client.id === selected)) selected = clients[0]?.id;
  const current = clients.find(client => client.id === selected);
  const signature = JSON.stringify([selected, clients.map(({ id, name, status }) => [id, name, status])]);
  if (signature !== rosterSignature) {
    rosterSignature = signature;
    const roster = get('roster');
    const focused = roster.contains(document.activeElement) ? document.activeElement.dataset.client : null;
    roster.replaceChildren();
    for (const client of clients) {
      const li = item('');
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.client = client.id;
      button.setAttribute('aria-pressed', String(client.id === selected));
      const name = document.createElement('span');
      name.textContent = client.name;
      const status = document.createElement('span');
      status.className = client.status === 'Running' ? 'status success' : 'muted';
      status.textContent = client.recovered
        ? `Running · recovered${client.recoveredCount > 1 ? ` (${client.recoveredCount})` : ''}`
        : client.status;
      button.append(name, status);
      button.addEventListener('click', () => { selected = client.id; renderState(); showTelemetry(null); void refresh(); });
      li.append(button);
      roster.append(li);
    }
    if (!clients.length) roster.append(item('No clients yet.', 'muted roster-empty'));
    if (focused) [...roster.querySelectorAll('button')].find(button => button.dataset.client === focused)?.focus();
  }
  get('roster-count').textContent = `${clients.length} total`;
  const picker = get('script-client');
  const options = JSON.stringify(clients.map(({ id, name }) => [id, name]));
  if (picker.dataset.options !== options) {
    picker.dataset.options = options;
    picker.replaceChildren(...clients.map(client => new Option(client.name, client.id)));
  }
  picker.disabled = !clients.length;
  picker.value = selected ?? '';
  updateHold(current);
  get('active-client-title').textContent = current?.name ?? 'Choose a client';
  get('active-profile').textContent = current?.profile ?? '';
  const activeState = get('active-state');
  activeState.hidden = !current;
  activeState.className = current?.status === 'Running' ? 'status success' : 'status';
  activeState.textContent = current ? (current.recovered
    ? `Running · recovered${current.recoveredCount > 1 ? ` (${current.recoveredCount})` : ''}`
    : current.status) : '';
  const recovery = get('client-recovery');
  recovery.hidden = !current?.recovered;
  recovery.textContent = current?.recovered
    ? `${current.recoveredCount > 1 ? `${current.recoveredCount} background client processes are` : 'A background client process is'} still running from an earlier dashboard session. Stop the client, then Start it again to restore commands, scripts and radar.`
    : '';
  get('client-controls').hidden = !current;
  get('command-form').hidden = !current;
  if (commandClientId !== selected) {
    commandClientId = selected;
    commandHistoryPosition = commandHistory.length;
    get('command-status').textContent = '';
  }
  get('start-client').disabled = preview || !current || !['Stopped', 'Error'].includes(current.status);
  get('stop-client').disabled = preview || !current || !['Starting', 'Running'].includes(current.status);
  get('open-controls').disabled = !current || (!preview && !current.controller?.ready);
  get('open-controls').title = current?.recovered
    ? 'Stop the recovered client, then Start it again to reconnect the controller.' : '';
  inventoryWorkspace.update(current, lastTelemetry?.clientId === selected ? lastTelemetry?.radar?.inventory : null);
  get('respawn-client').disabled = get('disconnect-client').disabled = preview || !current?.controller?.ready;
  get('add-client').disabled = preview;
  get('logout').disabled = preview;
  const account = state.account ?? {};
  const waiting = account.busy && account.message?.includes('code');
  get('account-status').textContent = waiting ? 'Awaiting authorization' : account.status ?? 'Sign-in needed';
  get('account-message').textContent = account.username && account.status === 'Ready' ? `Signed in as ${account.username}.` : account.message ?? '';
  get('account-device').hidden = !account.device;
  get('device-code').textContent = account.device?.code ?? '';
  get('microsoft-login').disabled = preview || !account.available || account.busy;
  get('microsoft-refresh').disabled = preview || !account.username || account.busy;
  route();
}

function updateHold(client) {
  const controller = client?.controller;
  const inventoryOpen = lastTelemetry?.clientId === client?.id && lastTelemetry?.radar?.inventory?.open;
  const available = controller?.ready && controller?.holdPreset && !inventoryOpen;
  const held = Boolean(controller?.holdActive);
  const mining = held && controller.holdMode === 'attack';
  const toggle = get('hold-toggle');
  const mineToggle = get('mine-toggle');
  toggle.disabled = preview || !available || mining;
  mineToggle.disabled = preview || !available || (held && !mining);
  toggle.setAttribute('aria-busy', String(togglePending));
  mineToggle.setAttribute('aria-busy', String(togglePending));
  toggle.setAttribute('aria-checked', String(held && !mining));
  mineToggle.setAttribute('aria-checked', String(mining));
  const observed = lastTelemetry?.clientId === client?.id ? lastTelemetry.radar?.hold : null;
  const message = inventoryOpen ? 'Close the Minecraft inventory to use scripts.' : held ? (controller.nativeHold
    ? observed ? `Client reports Attack ${observed.attack ? 'held' : 'up'} and Use ${observed.use ? 'held' : 'up'}.` : 'Hold enabled. Waiting for the next client reading.'
    : 'Hold enabled. Toggle off to release both actions.')
    : available ? `Keeps Attack held. After 250 ms, it keeps Use held too.${controller.holdEngine ? ` ${controller.holdEngine}` : ''}`
      : controller?.ready ? 'Bind Attack and Use to enable this hold.' : 'Start a client to use this hold.';
  if (get('hold-status').textContent !== message) get('hold-status').textContent = message;
  const radar = lastTelemetry?.clientId === client?.id ? lastTelemetry.radar : null;
  const aim = radar?.aim;
  const blockers = {
    onboarding: 'Minecraft accessibility setup is blocking input. Restart the managed client.',
    screen: 'A Minecraft menu is blocking input. Close it or reconnect the client.',
    'mouse-unlocked': 'Minecraft has released mouse input. Reconnect the client.',
    'using-item': 'Minecraft pauses mining while using an item. Switch to Mining to hold only Attack.',
    cooldown: 'Waiting for Minecraft’s attack cooldown.',
  };
  const aimMessage = aim?.breaking ? 'Minecraft is breaking a block.'
    : blockers[aim?.inputBlocker] ?? (aim?.target === 'block' ? 'Crosshair on a block.'
    : aim?.target === 'entity' ? 'Crosshair on an entity. Aim at a block to mine.'
      : aim?.target === 'miss' ? 'No block in reach. Try Look down on solid ground.' : 'Aim data is unavailable.');
  if (get('aim-status').textContent !== aimMessage) get('aim-status').textContent = aimMessage;
  get('aim-down').disabled = get('aim-level').disabled = preview || !controller?.nativeHold || !radar?.connected;
}

const detectionClock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const detectionDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });

function detectionTimestamp(value) {
  const time = document.createElement('time');
  const date = new Date(value);
  time.dateTime = date.toISOString();
  const clock = detectionClock.format(date);
  time.textContent = date.toDateString() === new Date().toDateString() ? clock : `${detectionDate.format(date)} ${clock}`;
  return time;
}

function detectionRow(entry) {
  const row = item('', 'player-detection-row');
  const range = document.createElement('span');
  const name = document.createElement('strong');
  range.append(detectionTimestamp(entry.firstSeen), '–', entry.nearby ? 'now' : detectionTimestamp(entry.lastSeen));
  name.textContent = entry.name;
  row.append(range, name);
  return row;
}

function updatePlayerAlert(detections) {
  const visible = detections.filter(entry => entry.nearby).slice(0, 5);
  const signature = JSON.stringify(visible.map(entry => [entry.name, entry.firstSeen, entry.nearby ? null : entry.lastSeen]));
  if (signature === detectionsSignature) return;
  detectionsSignature = signature;
  const alert = get('player-detected');
  alert.hidden = visible.length === 0;
  alert.replaceChildren(...visible.map(detectionRow));
  const announcement = get('player-detected-announcement');
  const next = alert.firstChild?.textContent ?? '';
  if (announcement.textContent !== next) announcement.textContent = next;
}

const visitorTime = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function visitTimestamp(value) {
  const time = document.createElement('time');
  const date = new Date(value);
  time.dateTime = date.toISOString();
  time.textContent = visitorTime.format(date);
  return time;
}

function visitDuration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function visitorRow(visitor) {
  const row = item('', 'visitor-row');
  const head = document.createElement('div');
  head.className = 'visitor-row-head';
  const name = document.createElement('strong');
  name.textContent = visitor.name;
  const badge = document.createElement('span');
  badge.className = visitor.nearby ? 'visitor-badge nearby' : 'visitor-badge';
  badge.textContent = visitor.nearby ? 'Nearby now' : 'Seen';
  head.append(name, badge);
  const meta = document.createElement('span');
  meta.className = 'visitor-meta';
  meta.append('First seen ', visitTimestamp(visitor.firstSeen), ' · Last seen ', visitTimestamp(visitor.lastSeen),
    ` · ${visitor.visitCount} ${visitor.visitCount === 1 ? 'visit' : 'visits'}`);
  row.append(head, meta);
  return row;
}

function visitRow(visit, clientNames, now) {
  const row = item('', 'visit-row');
  const head = document.createElement('div');
  head.className = 'visit-row-head';
  const name = document.createElement('strong');
  name.textContent = visit.name;
  const client = document.createElement('span');
  client.className = 'visit-client';
  client.textContent = clientNames.get(visit.clientId) ?? 'Removed client';
  head.append(name, client);
  const meta = document.createElement('span');
  meta.className = 'visitor-meta';
  meta.append('Seen ', visitTimestamp(visit.firstSeen), ' → ');
  if (visit.nearby) meta.append('now');
  else meta.append(visitTimestamp(visit.lastSeen));
  meta.append(` · ${visitDuration(visit.nearby ? Math.max(visit.lastSeen, now) - visit.firstSeen : visit.lastSeen - visit.firstSeen)}`);
  row.append(head, meta);
  return row;
}

function renderVisitors() {
  if (currentPage() !== 'visitors' || !visitorLog) return;
  const clientNames = new Map((state?.clients ?? []).map(client => [client.id, client.name]));
  const visitors = Array.isArray(visitorLog.visitors) ? visitorLog.visitors : [];
  const hasActive = visitors.some(visitor => visitor.nearby);
  const signature = JSON.stringify([visitorLog.retentionMs, visitors, visitorLog.visits,
    hasActive ? visitorLog.generatedAt : null, [...clientNames]]);
  if (signature === visitorSignature) return;
  visitorSignature = signature;
  const now = Number.isFinite(visitorLog.generatedAt) ? visitorLog.generatedAt : Date.now();
  const days = Math.max(1, Math.round((visitorLog.retentionMs ?? 7 * 24 * 60 * 60 * 1000) / 86_400_000));
  get('visitor-window').textContent = `Last ${days} ${days === 1 ? 'day' : 'days'}`;
  const visits = Array.isArray(visitorLog.visits) ? visitorLog.visits : [];
  get('visitor-count').textContent = `${visitors.length} ${visitors.length === 1 ? 'player' : 'players'}`;
  get('visit-count').textContent = `${visits.length} ${visits.length === 1 ? 'visit' : 'visits'}`;
  const visitorList = get('visitor-list');
  const visitorScroll = visitorList.scrollTop;
  visitorList.replaceChildren(...visitors.map(visitorRow));
  if (!visitors.length) visitorList.append(item('No players observed near a client in the last week.', 'muted visitor-empty'));
  visitorList.scrollTop = visitorScroll;
  const visitLogElement = get('visit-log');
  const visitScroll = visitLogElement.scrollTop;
  visitLogElement.replaceChildren(...visits.map(visit => visitRow(visit, clientNames, now)));
  if (!visits.length) visitLogElement.append(item('No visits recorded in the last week.', 'muted visitor-empty'));
  visitLogElement.scrollTop = visitScroll;
}

function showTelemetry(data) {
  lastTelemetry = data;
  const current = state?.clients?.find(client => client.id === selected);
  updateHold(current);
  inventoryWorkspace.update(current, data?.radar?.inventory);
  route();
  const radar = data?.radar;
  updatePlayerAlert(data?.detections ?? []);
  const entries = radar?.entries ?? [];
  const filter = get('radar-filter').value;
  const visibleEntries = filter === 'all' ? entries : entries.filter(entity => entity.kind === filter);
  get('host-address').textContent = data?.host ?? '—';
  get('client-position').textContent = radar?.origin ? [radar.origin.x, radar.origin.y, radar.origin.z].map(Math.floor).join(' / ') : '—';
  const radarClient = state?.clients?.find(client => client.id === selected);
  get('radar-description').textContent = radar?.connected ? `${visibleEntries.length} shown · 32 blocks`
    : radar ? 'Connect the client to a world.'
      : radarClient?.recovered ? 'Stop and Start the recovered client to reconnect radar.'
        : radarClient?.status === 'Running' ? 'Waiting for client radar data.' : 'Start a client to scan nearby entities.';
  const canvas = get('entity-plot');
  const ctx = canvas.getContext('2d');
  const center = canvas.width / 2;
  const radius = center - 22;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = '#393939';
  for (const scale of [.25, .5, .75, 1]) {
    ctx.beginPath(); ctx.arc(center, center, radius * scale, 0, Math.PI * 2); ctx.stroke();
  }
  ctx.beginPath(); ctx.moveTo(center - radius, center); ctx.lineTo(center + radius, center);
  ctx.moveTo(center, center - radius); ctx.lineTo(center, center + radius); ctx.stroke();
  ctx.font = '12px sans-serif'; ctx.fillStyle = '#bcbcbc'; ctx.textAlign = 'center'; ctx.fillText('N', center, 15);
  ctx.fillStyle = '#f6f6f6'; ctx.fillRect(center - 2, center - 2, 4, 4);
  const list = get('entity-list');
  list.replaceChildren();
  for (const entity of visibleEntries) {
    const { x, y, z } = entity.position;
    const dx = x - radar.origin.x, dy = y - radar.origin.y, dz = z - radar.origin.z;
    const distance = Math.hypot(dx, dy, dz);
    if (distance > 32.01) continue;
    const category = categories[entity.kind];
    const px = center + dx / 32 * radius, py = center + dz / 32 * radius;
    ctx.fillStyle = category.color;
    ctx.beginPath();
    if (entity.kind === 'player') ctx.rect(px - 3, py - 3, 6, 6);
    else if (entity.kind === 'hostile') { ctx.moveTo(px, py - 5); ctx.lineTo(px + 5, py + 4); ctx.lineTo(px - 5, py + 4); }
    else ctx.arc(px, py, 3, 0, Math.PI * 2);
    ctx.fill();
    list.append(item(`${category.label} · ${distance.toFixed(1)} blocks`));
  }
  const logEntries = [
    ...(data?.events ?? []),
    ...(data?.detections ?? []).map(entry => ({ ...entry, time: entry.firstSeen, lastSeen: entry.nearby ? null : entry.lastSeen })),
  ].sort((a, b) => b.time - a.time);
  const signature = JSON.stringify(logEntries);
  if (activitySignature === signature) return;
  activitySignature = signature;
  const activity = get('activity-list');
  activity.replaceChildren();
  for (const event of logEntries) {
    if (event.firstSeen !== undefined) {
      activity.append(detectionRow(event));
      continue;
    }
    const li = item('', ['warning', 'success'].includes(event.level) ? event.level : '');
    const time = document.createElement('time');
    time.dateTime = new Date(event.time).toISOString();
    time.textContent = new Date(event.time).toLocaleTimeString();
    const entry = document.createElement('span');
    entry.textContent = event.message;
    li.append(time, entry);
    activity.append(li);
  }
  if (!logEntries.length) activity.append(item('No client activity yet.', 'muted'));
}

async function refresh() {
  if (polling) return;
  polling = true;
  try {
    state = preview ? { clients: [sampleClient], account: { status: 'Preview' } } : await request('/api/state');
    signedIn = true;
    get('workspace').hidden = false;
    get('sign-in').hidden = true;
    get('loading').hidden = true;
    get('connection-state').textContent = preview ? 'Preview · sample data' : 'Local dashboard';
    renderState();
    const id = selected;
    if (preview) {
      visitorLog = sampleVisitorLog;
      const data = { host: '192.168.1.24:25565', radar: sampleRadar,
        detections: [
          { name: 'DemoGuest', firstSeen: Date.now() - 20000, lastSeen: Date.now(), nearby: true },
          { name: 'TrailScout', firstSeen: Date.now() - 90000, lastSeen: Date.now() - 30000, nearby: false },
        ],
        events: [{ time: Date.now() - 120000, message: 'Joined a world' }] };
      showTelemetry({ ...data, clientId: id });
      renderVisitors();
    } else {
      const [data, visitors] = await Promise.all([
        id ? request(`/api/client-telemetry?client=${encodeURIComponent(id)}`) : null,
        currentPage() === 'visitors' ? request('/api/visitors') : null,
      ]);
      if (visitors) visitorLog = visitors;
      renderVisitors();
      if (id === selected) showTelemetry(data ? { ...data, clientId: id } : null);
    }
  } catch (error) {
    if (error.status === 401) {
      signedIn = false;
      visitorLog = undefined;
      visitorSignature = undefined;
      get('visitor-list').replaceChildren();
      get('visit-log').replaceChildren();
      clientController.close();
      clientController.renderScriptEditor(get('script-editor'), null, { visible: false });
      get('workspace').hidden = true;
      get('loading').hidden = true;
      get('sign-in').hidden = false;
    } else if (signedIn) get('connection-state').textContent = 'Connection interrupted';
    else get('loading').textContent = 'Dashboard unavailable. Retrying…';
  } finally { polling = false; }
}

async function perform(button, path, data, errorTarget = 'workspace-message') {
  button.disabled = true;
  get(errorTarget).textContent = '';
  try { const result = await request(path, data); await refresh(); return result; }
  catch (error) { get(errorTarget).textContent = error.message; return null; }
  finally { button.disabled = false; if (state && signedIn) renderState(); }
}

get('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (await perform(event.submitter, '/api/login', { password: get('password').value }, 'login-error')) get('password').value = '';
});
get('logout').addEventListener('click', event => void perform(event.currentTarget, '/api/logout', {}));
get('script-client').addEventListener('change', event => { selected = event.currentTarget.value; renderState(); showTelemetry(null); void refresh(); });
async function toggleHold(mode) {
  const client = state?.clients?.find(item => item.id === selected);
  if (togglePending || !client?.controller?.holdPreset || preview) return;
  const enable = !client.controller.holdActive;
  togglePending = true;
  updateHold(client);
  get('workspace-message').textContent = '';
  try {
    await request('/api/client-input', { id: client.id, action: enable ? (mode === 'attack' ? 'preset-mine' : 'preset-start') : 'preset-stop' });
    const updated = state.clients.find(item => item.id === client.id);
    if (updated?.controller) {
      updated.controller.holdActive = enable;
      updated.controller.holdMode = enable ? mode : undefined;
    }
  } catch (error) {
    get('workspace-message').textContent = error.message;
  } finally {
    togglePending = false;
    renderState();
    void refresh();
  }
}
get('hold-toggle').addEventListener('click', () => void toggleHold('dual'));
get('mine-toggle').addEventListener('click', () => void toggleHold('attack'));
for (const [id, pitch] of [['aim-down', 88], ['aim-level', 0]]) {
  get(id).addEventListener('click', event => void perform(event.currentTarget, '/api/client-input', { id: selected, action: 'look', pitch }));
}
for (const [id, action] of [['start-client', 'start'], ['stop-client', 'stop']]) {
  get(id).addEventListener('click', event => void perform(event.currentTarget, '/api/client', { id: selected, action }));
}
for (const [id, action] of [['respawn-client', 'respawn'], ['disconnect-client', 'disconnect']]) {
  get(id).addEventListener('click', event => void perform(event.currentTarget, '/api/client-input', { id: selected, action }));
}
get('open-controls').addEventListener('click', event => {
  const current = state.clients.find(client => client.id === selected);
  if (current) clientController.open(current, event.currentTarget, { preview });
});
get('add-client').addEventListener('click', () => get('client-dialog').showModal());
get('cancel-add').addEventListener('click', () => get('client-dialog').close());
get('add-form').addEventListener('submit', async event => {
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(event.currentTarget));
  if (await perform(event.submitter, '/api/client', { action: 'create', ...fields }, 'add-error')) get('client-dialog').close();
});
for (const [id, action] of [['microsoft-login', 'login'], ['microsoft-refresh', 'refresh']]) {
  get(id).addEventListener('click', event => void perform(event.currentTarget, '/api/account', { action }));
}
const commandInput = get('command-input');
commandInput.addEventListener('input', () => {
  commandDraft = commandInput.value;
  commandHistoryPosition = commandHistory.length;
});
commandInput.addEventListener('keydown', event => {
  if (!['ArrowUp', 'ArrowDown'].includes(event.key) || !commandHistory.length || event.isComposing) return;
  event.preventDefault();
  const offset = event.key === 'ArrowUp' ? -1 : 1;
  commandHistoryPosition = Math.max(0, Math.min(commandHistory.length, commandHistoryPosition + offset));
  commandInput.value = commandHistory[commandHistoryPosition] ?? commandDraft;
});
get('command-form').addEventListener('submit', async event => {
  event.preventDefault();
  const original = commandInput.value;
  const command = original.trim();
  const status = get('command-status');
  if (!command) {
    status.textContent = 'Enter a Minecraft command or chat message.';
    commandInput.focus();
    return;
  }
  if (preview) {
    status.textContent = 'Preview only. Start a real headless client to send commands.';
    return;
  }
  const client = state?.clients?.find(item => item.id === selected);
  if (!client?.controller?.ready) {
    status.textContent = client?.recovered
      ? 'Stop the recovered client, then Start it again to reconnect commands.'
      : 'Start the client and wait for its controller to connect.';
    commandInput.focus();
    return;
  }
  const result = await perform(event.submitter ?? get('send-command'), '/api/client-input', { id: client.id, action: 'command', command }, 'command-status');
  if (!result) return;
  if (commandHistory.at(-1) !== command) commandHistory = [...commandHistory.slice(-49), command];
  if (selected !== client.id) return;
  commandHistoryPosition = commandHistory.length;
  commandDraft = '';
  if (commandInput.value === original) commandInput.value = '';
  status.textContent = command.startsWith('/') ? 'Command sent.' : 'Chat message sent.';
  commandInput.focus();
});
window.addEventListener('hashchange', () => {
  route();
  if (!preview && signedIn) void refresh();
});
get('radar-filter').addEventListener('change', () => showTelemetry(lastTelemetry));
route();
void refresh();
if (!preview) setInterval(refresh, 2200);
