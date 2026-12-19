import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';

const validUsername = /^[A-Za-z0-9_]{3,16}$/;
const profileName = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const transientError = /(?:UnknownHostException|ConnectException|SocketTimeoutException|HTTP (?:429|50[0234])\b|status:\s*(?:429|50[0234])\b)/i;
const terminalError = /(?:invalid_grant|authorization_declined|expired_token|status:\s*(?:401|403)\b|not logged in|account not found|failed to find account)/i;
const trustedUserCode = /^[A-Za-z0-9-]{5,20}$/;
const accountCommand = ['account', '--provider=default'];
const execute = promisify(execFile);
const movementKeys = Object.freeze({ forward: 'w', back: 's', left: 'a', right: 'd', jump: 'space' });
const holdLimit = 5000;
const recoveryMatchWindowMs = 120_000;
const launchMatchWindowMs = 10 * 60_000;
const visitRetentionMs = 7 * 24 * 60 * 60 * 1000;
const visitHistoryLimit = 20_000;
const visitLogLimitBytes = 8 * 1024 * 1024;
const activeVisitSaveIntervalMs = 15_000;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function samePath(first, second) {
  const normalize = (value) => {
    const path = resolve(value).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? path.toLowerCase() : path;
  };
  return normalize(first) === normalize(second);
}

function optionValue(commandLine, flag) {
  const pattern = new RegExp(`(?:^|\\s)${escapeRegExp(flag)}(?:=|\\s+)(?:"([^"]*)"|'([^']*)'|([^\\s]+))`);
  const match = pattern.exec(commandLine);
  return match ? match[1] ?? match[2] ?? match[3] : null;
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function inventorySnapshot(value) {
  if (!value || typeof value.editable !== 'boolean' || typeof value.open !== 'boolean' || !Number.isSafeInteger(value.revision) || value.revision < 0
    || !Number.isInteger(value.selected) || value.selected < 0 || value.selected > 8
    || !Array.isArray(value.slots) || value.slots.length !== 46) return null;
  const stack = entry => typeof entry?.id === 'string' && /^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(entry.id)
    && entry.id.length <= 128 && typeof entry.name === 'string' && Number.isInteger(entry.count)
    && entry.count > 0 && entry.count <= 999 ? { id: entry.id, name: entry.name.slice(0, 96), count: entry.count } : null;
  return { editable: value.editable, open: value.open, revision: value.revision,
    selected: value.selected, slots: value.slots.map(stack), cursor: stack(value.cursor) };
}

function controllerBindings(settings, profile) {
  if (!Array.isArray(settings?.profiles) || !settings.profiles.includes(profile)) return null;
  const bindings = { ...movementKeys };
  for (const action of ['attack', 'use', 'sneak']) {
    const key = settings.bindings?.[action];
    if (typeof key === 'string' && /^[a-z0-9]$/.test(key) && !Object.values(bindings).includes(key)) bindings[action] = key;
  }
  return bindings;
}

export class Accounts {
  #config;
  #changed;
  #verifyLauncher;
  #dir;
  #paths;
  #processPollMs;
  #env;
  #baseArgs;
  #probe;
  #loaded;
  #initialized;
  #writes = Promise.resolve();
  #job;
  #device;
  #clientProcess;
  #activeClient;
  #savedActive;
  #recovered = [];
  #reconcilePromise;
  #recoveryTimer;
  #authStore;
  #controller;
  #radar;
  #events = [];
  #detections = [];
  #detectionWrites = Promise.resolve();
  #detectionDirty = false;
  #detectionSaveActive = false;
  #detectionWarningClient;
  #lastDetectionSave = 0;
  #visitPruneTimer;
  #detectionLog;
  #rollover;
  #rolloverTimer;
  #closing = false;
  #stopping = false;
  #clients = [];
  #username = null;
  #lastRefresh = null;
  #status = 'Sign-in needed';
  #message = 'Configure the pinned official HeadlessMC executable on the host.';
  #lastClock = Date.now();

  constructor({ config, dataDir, changed = () => {}, verifyLauncher, processPollMs = 5000 }) {
    this.#config = config;
    this.#changed = changed;
    this.#verifyLauncher = verifyLauncher;
    this.#dir = resolve(dataDir, 'headless-client');
    this.#paths = {
      home: join(this.#dir, 'home'),
      data: join(this.#dir, 'home', 'data'),
      mc: join(this.#dir, 'home', 'mc'),
      profiles: join(this.#dir, 'home', 'data', 'profiles'),
      processes: join(this.#dir, 'home', 'data', 'processes'),
    };
    this.#processPollMs = Number.isInteger(processPollMs) && processPollMs >= 100 ? processPollMs : 5000;
    this.#detectionLog = join(this.#dir, 'player-detections.jsonl');
    if (config.launcher?.path) this.#message = 'Connect a Microsoft account to launch a headless client.';
  }

  get state() {
    return this.stateFor();
  }

  stateFor(sessionId) {
    const match = this.#username && this.#config.playerName?.toLowerCase() === this.#username.toLowerCase();
    return {
      status: this.#status,
      username: this.#username,
      lastRefresh: this.#lastRefresh,
      message: match ? `${this.#message} This is also your configured Minecraft player account.` : this.#message,
      available: Boolean(this.#config.launcher?.path),
      busy: Boolean(this.#job || this.#activeClient?.status === 'Starting'),
      ...(sessionId && this.#device?.sessionId === sessionId
        ? { device: { url: 'https://www.microsoft.com/link', code: this.#device.code } } : {}),
    };
  }

  get clients() {
    return this.#clients.map((client) => {
      const bindings = controllerBindings(this.#config.clientController, client.profile);
      const live = this.#activeClient === client;
      const recoveredCount = this.#recovered.filter(entry => entry.clientId === client.id).length;
      return {
        ...client,
        status: live ? client.status : recoveredCount ? 'Running' : client.status,
        recovered: !live && recoveredCount > 0,
        recoveredCount: live ? 0 : recoveredCount,
        controller: {
          enabled: Boolean(bindings),
          ready: this.#controller?.client === client && this.#controller.ready,
          controls: Object.keys(bindings ?? {}),
          holdPreset: Boolean(this.#controller?.client === client && this.#controller.supportsPreset),
          holdActive: Boolean(this.#controller?.client === client && this.#controller.preset),
          holdMode: this.#controller?.client === client ? this.#controller.preset?.mode : undefined,
          nativeHold: Boolean(this.#controller?.client === client && this.#controller.nativeHold),
          holdEngine: this.#controller?.client === client && this.#controller.mineScript ? 'MineScript · Python' : undefined,
        },
      };
    });
  }

  telemetry(id) {
    const client = this.#clients.find(item => item.id === id);
    if (!client) throw new AccountFailure('Select an existing headless client.', false, 404);
    const now = Date.now();
    if (this.#pruneDetections(now)) this.#saveDetections(client);
    const live = this.#activeClient === client;
    const radar = live && this.#radar && now - this.#radar.sampledAt < 7000 ? this.#radar : null;
    return { host: parseServerAddress(this.#config.clientServer)?.target ?? null, radar,
      detections: this.#detections.filter(entry => entry.clientId === id).slice(-40).reverse()
        .map(({ clientId, name, firstSeen, lastSeen, nearby }) => ({
          clientId, name, firstSeen, lastSeen, nearby: Boolean(radar?.connected && nearby),
        })),
      events: this.#events.filter(event => event.clientId === id) };
  }

  visitorLog() {
    const now = Date.now();
    if (this.#pruneDetections(now)) this.#saveDetections();
    const radar = this.#radar && now - this.#radar.sampledAt < 7000 && this.#radar.connected ? this.#radar : null;
    const activeId = radar ? this.#activeClient?.id : undefined;
    const visits = this.#detections.map(({ clientId, name, firstSeen, lastSeen, nearby }) => ({
      clientId, name, firstSeen, lastSeen, nearby: Boolean(activeId && activeId === clientId && nearby),
    })).sort((first, second) => second.lastSeen - first.lastSeen || second.firstSeen - first.firstSeen);
    const players = new Map();
    for (const visit of visits) {
      const key = visit.name.toLowerCase();
      const duration = Math.max(0, visit.lastSeen - visit.firstSeen);
      const current = players.get(key);
      if (current) {
        current.firstSeen = Math.min(current.firstSeen, visit.firstSeen);
        if (visit.lastSeen >= current.lastSeen) {
          current.name = visit.name;
          current.lastSeen = visit.lastSeen;
        }
        current.visitCount += 1;
        current.durationMs += duration;
        current.nearby ||= visit.nearby;
      } else {
        players.set(key, {
          name: visit.name, firstSeen: visit.firstSeen, lastSeen: visit.lastSeen,
          visitCount: 1, nearby: visit.nearby, durationMs: duration,
        });
      }
    }
    return { generatedAt: now, retentionMs: visitRetentionMs, cutoff: now - visitRetentionMs,
      visitors: [...players.values()].sort((first, second) =>
        second.lastSeen - first.lastSeen || first.name.localeCompare(second.name)),
      visits };
  }

  #clientEvent(client, message, level = 'info') {
    this.#events.push({ clientId: client.id, time: Date.now(), message, level });
    if (this.#events.length > 40) this.#events.shift();
  }

  #pruneDetections(now) {
    const cutoff = now - visitRetentionMs;
    let removed = false;
    if (this.#detections.some(entry => entry.lastSeen < cutoff)) {
      this.#detections = this.#detections.filter(entry => entry.lastSeen >= cutoff);
      removed = true;
    }
    while (this.#detections.length > visitHistoryLimit) {
      const oldestClosed = this.#detections.findIndex(entry => !entry.nearby);
      if (oldestClosed === -1) break;
      this.#detections.splice(oldestClosed, 1);
      removed = true;
    }
    return removed;
  }

  #observePlayers(client, entries, now) {
    const observed = new Map();
    for (const entry of entries) {
      if (entry.kind !== 'player' || typeof entry.name !== 'string' || !validUsername.test(entry.name)) continue;
      const key = entry.name.toLowerCase();
      if (!observed.has(key)) observed.set(key, entry.name);
    }
    let changed = this.#pruneDetections(now);
    let started = 0;
    let completed = 0;
    let active = false;
    for (const detection of this.#detections) {
      if (detection.clientId !== client.id || !detection.nearby) continue;
      if (observed.delete(detection.name.toLowerCase())) {
        detection.nearby = true;
        if (now > detection.lastSeen) detection.lastSeen = now;
        active = true;
      } else {
        detection.nearby = false;
        completed += 1;
      }
    }
    for (const name of observed.values()) {
      this.#detections.push({ clientId: client.id, name, firstSeen: now, lastSeen: now, nearby: true });
      started += 1;
    }
    if (started || completed) changed = true;
    if (changed || (active && now - this.#lastDetectionSave >= activeVisitSaveIntervalMs)) {
      this.#lastDetectionSave = now;
      this.#saveDetections(client);
    }
  }

  async #detectionLogInfo() {
    const details = await lstat(this.#detectionLog).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (details && (!details.isFile() || details.size > visitLogLimitBytes
      || (process.platform !== 'win32' && (details.mode & 0o077)))) {
      throw new Error('Use a private regular file for player detections.');
    }
    return details;
  }

  #saveDetections(client) {
    this.#detectionDirty = true;
    this.#detectionWarningClient ??= client;
    if (this.#detectionSaveActive) return;
    this.#detectionSaveActive = true;
    this.#detectionWrites = this.#detectionWrites.then(async () => {
      try {
        while (this.#detectionDirty) {
          this.#detectionDirty = false;
          await this.#writeDetectionLog();
          this.#detectionWarningClient = undefined;
        }
      } catch {
        const warned = this.#detectionWarningClient ?? this.#clients[0];
        this.#detectionWarningClient = undefined;
        if (warned) this.#clientEvent(warned, 'Could not write player detections. Check the dashboard data directory.', 'warning');
      } finally {
        this.#detectionSaveActive = false;
        if (this.#detectionDirty) this.#saveDetections(this.#detectionWarningClient);
      }
    });
  }

  async #writeDetectionLog() {
    await this.#detectionLogInfo();
    const lines = this.#detections.map(({ clientId, name, firstSeen, lastSeen }) => JSON.stringify({
      clientId, name, firstSeen: new Date(firstSeen).toISOString(), lastSeen: new Date(lastSeen).toISOString(),
    })).join('\n');
    const temporary = join(this.#dir, `player-detections-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, lines ? `${lines}\n` : '', { mode: 0o600, flag: 'wx' });
      await rename(temporary, this.#detectionLog);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }

  async #loadDetectionLog() {
    const details = await this.#detectionLogInfo();
    if (!details?.size) return;
    const now = Date.now();
    const cutoff = now - visitRetentionMs;
    const knownClientIds = new Set(this.#clients.map(client => client.id));
    const loaded = [];
    const seen = new Set();
    let rewrite = false;
    const lines = (await readFile(this.#detectionLog, 'utf8')).split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      let saved;
      try { saved = JSON.parse(line); } catch { rewrite = true; continue; }
      const canonical = saved && typeof saved === 'object' && !Array.isArray(saved)
        && Object.keys(saved).every(key => ['clientId', 'name', 'firstSeen', 'lastSeen'].includes(key));
      if (!canonical) rewrite = true;
      const firstSeen = Date.parse(saved?.firstSeen);
      const lastSeen = Date.parse(saved?.lastSeen);
      if (typeof saved?.clientId !== 'string' || !knownClientIds.has(saved.clientId)
        || typeof saved.name !== 'string' || !validUsername.test(saved.name)
        || !Number.isFinite(firstSeen) || !Number.isFinite(lastSeen) || firstSeen > lastSeen) {
        rewrite = true;
        continue;
      }
      if (lastSeen < cutoff) { rewrite = true; continue; }
      const key = `${saved.clientId}\0${saved.name.toLowerCase()}\0${firstSeen}\0${lastSeen}`;
      if (seen.has(key)) { rewrite = true; continue; }
      seen.add(key);
      loaded.push({ clientId: saved.clientId, name: saved.name, firstSeen, lastSeen, nearby: false });
    }
    loaded.sort((first, second) => first.firstSeen - second.firstSeen || first.lastSeen - second.lastSeen);
    this.#detections = loaded;
    if (this.#pruneDetections(now)) rewrite = true;
    if (rewrite) {
      this.#saveDetections();
      await this.#detectionWrites;
    }
  }

  #observeRadar(child, client) {
    let pending = '';
    let joined = false;
    const point = value => value && ['x', 'y', 'z'].every(key => Number.isFinite(value[key]) && Math.abs(value[key]) <= 32_000_000);
    child.stdout.on('data', chunk => {
      if (this.#clientProcess !== child) return;
      const lines = (pending + chunk.toString()).split('\n');
      pending = lines.pop().slice(-24000);
      for (const line of lines) {
        const tagged = /HMC_(?:INVENTORY|RADAR)_V1 /.exec(line);
        if (!tagged || tagged.index > 180 || line.length > 24000) continue;
        const [tag] = tagged;
        const marker = tagged.index;
        const prefix = line.slice(0, marker);
        const nativeOutput = /^(?:\s*>)*\s*(?:(?:\[[\w :./-]{1,48}\]|\([\w .-]{1,48}\))[: ]*){0,6}\[STDOUT\]:?\s*$/.test(prefix);
        if (!nativeOutput && !/^[\s>]*$/.test(prefix)) continue;
        try {
          const payload = JSON.parse(line.slice(marker + tag.length));
          if (tag === 'HMC_INVENTORY_V1 ') {
            const pendingAction = this.#controller?.inventoryPending;
            if (pendingAction?.id === payload.request) pendingAction.complete(payload);
            continue;
          }
          if (typeof payload.connected !== 'boolean') continue;
          if (payload.connected && (!point(payload.origin) || !Array.isArray(payload.entries) || payload.entries.length > 64)) continue;
          const entries = payload.connected ? payload.entries.filter(entry => Number.isSafeInteger(entry?.id)
            && ['player', 'hostile', 'animal', 'other'].includes(entry.kind) && point(entry.position)).map(entry => ({
            id: entry.id, kind: entry.kind, position: { x: entry.position.x, y: entry.position.y, z: entry.position.z },
            name: entry.kind === 'player' && typeof entry.name === 'string' && validUsername.test(entry.name) ? entry.name : undefined,
          })) : [];
          const origin = payload.connected ? { x: payload.origin.x, y: payload.origin.y, z: payload.origin.z } : null;
          const hold = payload.connected && typeof payload.hold?.attack === 'boolean' && typeof payload.hold?.use === 'boolean'
            ? { attack: payload.hold.attack, use: payload.hold.use } : null;
          const aim = payload.connected && ['block', 'entity', 'miss', 'unknown'].includes(payload.aim?.target)
            && typeof payload.aim.breaking === 'boolean' ? {
              target: payload.aim.target,
              breaking: payload.aim.breaking,
              inputBlocker: ['onboarding', 'screen', 'mouse-unlocked', 'using-item', 'cooldown'].includes(payload.aim.inputBlocker)
                ? payload.aim.inputBlocker : null,
            } : null;
          const previous = this.#radar;
          const sampledAt = Date.now();
          this.#radar = { connected: payload.connected, origin, entries, hold, aim,
            inventory: payload.connected ? inventorySnapshot(payload.inventory) : null, sampledAt };
          if (!this.#closing && !this.#stopping) {
            if (previous && sampledAt - previous.sampledAt >= 7000) this.#observePlayers(client, [], sampledAt);
            this.#observePlayers(client, entries, sampledAt);
          }
          if (aim?.breaking && !previous?.aim?.breaking) this.#clientEvent(client, 'Client started breaking a block', 'success');
          if (hold?.attack && aim && (aim.target !== previous?.aim?.target || !previous?.hold?.attack) && !aim.breaking) {
            if (aim.target === 'miss') this.#clientEvent(client, 'Attack held with no block in reach', 'warning');
            if (aim.target === 'entity') this.#clientEvent(client, 'Attack is aimed at an entity', 'warning');
            if (aim.target === 'block') this.#clientEvent(client, 'Attack held and aimed at a block');
          }
          if (joined !== payload.connected) {
            joined = payload.connected;
            this.#clientEvent(client, joined ? 'Joined a world' : 'Left the world');
          }
        } catch { /* Ignore incomplete or unrelated console output. */ }
      }
    });
  }

  #beginController(client, child, bindings, mineScript) {
    const controller = { client, child, bindings, mineScript, held: new Map(), timedUntil: new Map(), ready: false, output: '', lastTap: 0, lastConnect: 0, lastCommand: 0 };
    this.#controller = controller;
    child.stdin.on('error', () => {
      if (this.#controller === controller) this.#clearController();
    });
    const inspect = chunk => {
      if (this.#controller !== controller || (controller.ready && controller.nativeHold)) return;
      controller.output = (controller.output + chunk.toString('utf8')).slice(-16_384);
      if (!controller.nativeHold && /(?:^|\n)[ >]*HMC_NATIVE_HOLD_V1 ready\s*(?:\n|$)/.test(controller.output)) {
        controller.nativeHold = true;
        controller.supportsPreset = true;
        this.#changed();
      }
      if (controller.ready) return;
      if (!/Usage:\s*key\b/i.test(controller.output) || !controller.output.includes('--duration')
        || !controller.output.includes('-release')) return;
      const table = controller.output.match(/^\s*id[\t ]+name\s*$([\s\S]*)/m)?.[1];
      if (!table) return;
      const reported = new Set(Array.from(table.matchAll(/^\s*-?\d+[\t ]+([a-z0-9]+)[\t ]*$/gm), match => match[1]));
      if (!Object.values(bindings).every(key => reported.has(key))) return;
      controller.supportsPreset = Boolean(controller.mineScript || controller.nativeHold || (bindings.attack && bindings.use && controller.output.includes('-indefinite')));
      controller.ready = true;
      controller.output = '';
      this.#changed();
    };
    child.stdout.on('data', inspect);
    child.stdin.write('help key\nkey\ndashboard-hold\n');
  }

  #writeKey(controller, key, options) {
    const stream = controller.child.stdin;
    if (!stream.writable || stream.destroyed || (options !== '-release' && stream.writableLength > 1024)) return false;
    stream.write(`key ${key} ${options}\n`);
    return true;
  }

  #writePresetKey(controller, preset, action, down) {
    if (!preset.native) return this.#writeKey(controller, controller.bindings[action], down ? '-indefinite' : '-release');
    const stream = controller.child.stdin;
    if (!stream.writable || stream.destroyed || (down && stream.writableLength > 1024)) return false;
    stream.write(`dashboard-hold ${action} ${down ? 'down' : 'up'}\n`);
    return true;
  }

  #clearController() {
    const controller = this.#controller;
    if (!controller) return;
    this.#stopPreset(controller);
    this.releaseInputs();
    this.#controller = undefined;
    this.#changed();
  }

  #releaseKey(controller, control, held) {
    clearTimeout(held.timeout);
    this.#writeKey(controller, controller.bindings[control], '-release');
    controller.held.delete(control);
  }

  #stopPreset(controller) {
    const preset = controller.preset;
    if (!preset) return;
    controller.preset = undefined;
    clearTimeout(preset.useTimer);
    if (controller.mineScript) {
      const bridge = controller.mineScript;
      bridge.chain = bridge.chain.then(() => this.#writePythonHold(bridge, 'off')).catch(() => {});
    }
    for (const control of preset.pressed) this.#writePresetKey(controller, preset, control, false);
    this.#clientEvent(controller.client, 'Hold turned off. Release requested.');
    this.#changed();
  }

  async #writePythonHold(bridge, mode) {
    const next = join(bridge.directory, `dashboard-control-${randomUUID()}.tmp`);
    await writeFile(next, JSON.stringify({ run: bridge.run, mode }), { flag: 'wx', mode: 0o600 });
    await rename(next, join(bridge.directory, 'dashboard-control.json'));
  }

  async #prepareHeadlessOptions(mineScriptDirectory) {
    const optionsPath = resolve(mineScriptDirectory, '..', 'options.txt');
    const metadata = await lstat(optionsPath).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (metadata && !metadata.isFile()) {
      throw new AccountFailure('Use a regular options.txt in the dashboard-managed Minecraft profile.');
    }
    const options = metadata ? await readFile(optionsPath, 'utf8') : '';
    const lineEnding = options.includes('\r\n') ? '\r\n' : '\n';
    const setting = 'onboardAccessibility:false';
    const match = /^onboardAccessibility:[^\r\n]*/gm;
    const updated = match.test(options) ? options.replace(match, setting)
      : `${options}${options && !options.endsWith('\n') ? lineEnding : ''}${setting}${lineEnding}`;
    if (updated !== options) {
      const temporary = `${optionsPath}.${randomUUID()}.tmp`;
      await writeFile(temporary, updated, { flag: 'wx', mode: 0o600 });
      try {
        await rename(temporary, optionsPath);
      } finally {
        await rm(temporary, { force: true });
      }
    }
    const bindings = [...updated.matchAll(/^key_key\.([^:\r\n]+):([^\r\n]+)/gm)];
    const sharedActions = new Set();
    for (const action of ['attack', 'use']) {
      const key = bindings.find(([, name]) => name === action)?.[2];
      if (key && key !== 'key.keyboard.unknown' && bindings.some(([, name, binding]) =>
        name !== action && !name.startsWith('debug.') && binding === key)) sharedActions.add(action);
    }
    return sharedActions;
  }

  async #preparePythonHold(profile) {
    const relativeDirectory = this.#config.mineScript?.[profile];
    if (relativeDirectory === undefined) return null;
    if (typeof relativeDirectory !== 'string' || !/^[a-z0-9][a-z0-9_.-]*\/minescript$/i.test(relativeDirectory)) {
      throw new AccountFailure('Configure the private Minecraft profile’s MineScript directory.');
    }
    const directory = resolve(this.#dir, 'home', 'mc', relativeDirectory);
    if (await realpath(directory).catch(() => null) !== directory || !(await lstat(directory)).isDirectory()) {
      throw new AccountFailure('Install the MineScript bridge into the approved local profile.');
    }
    const sharedActions = await this.#prepareHeadlessOptions(directory);
    const bridge = { directory, sharedActions, run: randomUUID(), chain: Promise.resolve() };
    await this.#writePythonHold(bridge, 'off');
    return bridge;
  }

  #pythonPreset(controller, action) {
    const bridge = controller.mineScript;
    const next = bridge.chain.then(async () => {
      if (controller !== this.#controller || this.#stopping) throw new AccountFailure('The headless client has stopped.');
      const mode = action === 'preset-stop' ? 'off' : action === 'preset-mine' ? 'attack' : 'dual';
      if (mode !== 'off') {
        if (controller.preset) return;
        if (bridge.sharedActions.has('attack') || (mode === 'dual' && bridge.sharedActions.has('use'))) {
          throw new AccountFailure('Attack and Use need their own key bindings. Rebind the shared key in the managed profile and restart the client.');
        }
        if (['attack', 'use'].some(key => controller.held.has(key) || (controller.timedUntil.get(key) ?? 0) > Date.now())) {
          throw new AccountFailure('Wait for the previous Attack or Use hold to finish.');
        }
        const statusPath = join(bridge.directory, 'dashboard-status.json');
        const metadata = await lstat(statusPath).catch(() => null);
        const status = metadata?.isFile() && metadata.size < 4096
          ? await readFile(statusPath, 'utf8').then(JSON.parse).catch(() => null) : null;
        if (status?.run !== bridge.run || !Number.isFinite(status.sampledAt) || Math.abs(Date.now() - status.sampledAt) > 4000) {
          throw new AccountFailure('Join a world and wait for the MineScript Python bridge to start.');
        }
      }
      if (controller !== this.#controller || this.#stopping) throw new AccountFailure('The headless client has stopped.');
      if (mode !== 'off' && (controller.inventoryPending?.opening || this.#radar?.inventory?.open)) {
        throw new AccountFailure('Close the Minecraft inventory before using gameplay controls.');
      }
      await this.#writePythonHold(bridge, mode);
      controller.preset = mode === 'off' ? undefined : { mode, pressed: [] };
      this.#clientEvent(controller.client, mode === 'off' ? 'MineScript release requested'
        : mode === 'attack' ? 'MineScript mining hold requested' : 'MineScript Attack + Use hold requested');
      this.#changed();
    });
    bridge.chain = next.catch(() => {});
    return next;
  }

  #presetInput(controller, action) {
    if (action === 'preset-stop') return this.#stopPreset(controller);
    if (controller.preset) return;
    if (!controller.supportsPreset) throw new AccountFailure('This client does not support the Attack and Use hold.');
    if (['attack', 'use'].some(control => controller.held.has(control) || (controller.timedUntil.get(control) ?? 0) > Date.now())) {
      throw new AccountFailure('Wait for the previous Attack or Use hold to finish.');
    }
    const mode = action === 'preset-mine' ? 'attack' : 'dual';
    const preset = { pressed: ['attack'], native: Boolean(controller.nativeHold), mode };
    if (!this.#writePresetKey(controller, preset, 'attack', true)) throw new AccountFailure('The client console is unavailable.');
    controller.preset = preset;
    this.#clientEvent(controller.client, mode === 'attack' ? 'Mining hold requested' : 'Attack + Use hold requested');
    if (mode === 'dual') preset.useTimer = setTimeout(() => {
      if (controller.preset !== preset) return;
      if (!this.#writePresetKey(controller, preset, 'use', true)) return this.#stopPreset(controller);
      preset.pressed.push('use');
    }, 250).unref();
    this.#changed();
  }

  releaseInputs(sessionId) {
    const controller = this.#controller;
    if (!controller) return;
    for (const [control, held] of controller.held) {
      if (!sessionId || held.sessionId === sessionId) this.#releaseKey(controller, control, held);
    }
  }

  #inventoryInput(controller, { operation, revision, slot, target = -1 }) {
    const current = this.#radar?.inventory;
    if (!current || !this.#radar.connected || Date.now() - this.#radar.sampledAt > 7000) {
      throw new AccountFailure('Join a world with the dashboard inventory mod installed.');
    }
    if (!current.editable) throw new AccountFailure('Return to the world in Survival or Adventure mode before editing the inventory.');
    const screenAction = operation === 'open' || operation === 'close';
    if ((!screenAction && !['click', 'split', 'quick', 'select', 'drag'].includes(operation))
      || !Number.isInteger(revision) || revision < 0 || revision > 2_147_483_647
      || !Number.isInteger(slot) || (screenAction ? slot !== -1 : slot < 0 || slot >= 46)
      || (operation === 'select' && (slot < 36 || slot > 44))
      || (operation === 'drag' && (!Number.isInteger(target) || target < 1 || target >= 46 || target === slot))) {
      throw new AccountFailure('Choose a valid inventory slot and action.', false, 400);
    }
    if (controller.inventoryPending) throw new AccountFailure('Wait for the current inventory action to finish.', false, 409);
    const stream = controller.child.stdin;
    if (!stream.writable || stream.destroyed || stream.writableLength > 1024) throw new AccountFailure('The client console is unavailable.');
    if (operation === 'open') {
      this.#stopPreset(controller);
      this.releaseInputs();
      const bridge = controller.mineScript;
      if (bridge) {
        bridge.chain = bridge.chain.then(() => {
          if (controller === this.#controller) this.#stopPreset(controller);
        }).catch(() => {});
      }
    }
    const requestId = randomUUID().replaceAll('-', '');
    return new Promise((resolveCommand, rejectCommand) => {
      const finish = () => { clearTimeout(timer); controller.inventoryPending = undefined; };
      const timer = setTimeout(() => {
        finish();
        rejectCommand(new AccountFailure('Minecraft did not confirm the action. Review the current slots before retrying.', false, 504));
      }, 3500).unref();
      controller.inventoryPending = {
        id: requestId,
        opening: operation === 'open',
        complete: payload => {
          finish();
          const inventory = inventorySnapshot(payload.inventory);
          if (inventory && this.#radar) this.#radar.inventory = inventory;
          if (payload.error || !inventory) {
            rejectCommand(new AccountFailure(typeof payload.error === 'string' ? payload.error.slice(0, 160) : 'Inventory read failed.', false, 409));
          } else resolveCommand({ inventory });
        },
      };
      stream.write(`dashboard-inventory ${requestId} ${revision} ${operation} ${slot} ${operation === 'drag' ? target : -1}\n`);
    });
  }

  input({ id, action, control, durationMs, pitch, operation, revision, slot, target, command }, sessionId) {
    if (!sessionId) throw new AccountFailure('Sign in before using the controller.', false, 401);
    const controller = this.#controller;
    if (action === 'release-all') {
      if (controller?.client.id === id) this.releaseInputs(sessionId);
      return;
    }
    if (!controller?.ready || controller.client.id !== id || this.#stopping) {
      if (this.#recovered.some(entry => entry.clientId === id)) {
        throw new AccountFailure('Stop the recovered client, then Start it again to reconnect controls.');
      }
      throw new AccountFailure('Start an approved client and wait for its HMC-Specifics controller to connect.');
    }
    if (action === 'inventory') return this.#inventoryInput(controller, { operation, revision, slot, target });
    if ((this.#radar?.inventory?.open || controller.inventoryPending?.opening) && !['release', 'preset-stop'].includes(action)) {
      throw new AccountFailure('Close the Minecraft inventory before using gameplay controls.');
    }
    if (['preset-start', 'preset-stop', 'preset-mine'].includes(action)) {
      return controller.mineScript ? this.#pythonPreset(controller, action) : this.#presetInput(controller, action);
    }
    if (action === 'look') {
      if (!controller.nativeHold || !Number.isInteger(pitch) || pitch < -90 || pitch > 90) {
        throw new AccountFailure('Choose an aim angle from −90 to 90 on a supported client.', false, 400);
      }
      if (!this.#radar?.connected || Date.now() - this.#radar.sampledAt > 7000) throw new AccountFailure('Join a world before aiming.');
      const stream = controller.child.stdin;
      if (!stream.writable || stream.destroyed || stream.writableLength > 1024) throw new AccountFailure('The client console is unavailable.');
      stream.write(`dashboard-look ${pitch}\n`);
      this.#clientEvent(controller.client, `Requested aim pitch ${pitch}°`);
      return;
    }
    if (action === 'respawn' || action === 'disconnect') {
      const stream = controller.child.stdin;
      if (!stream.writable || stream.destroyed || stream.writableLength > 1024) throw new AccountFailure('The client console is unavailable.');
      this.releaseInputs();
      stream.write(action === 'respawn' ? 'respawn now\n' : 'disconnect\n');
      this.#clientEvent(controller.client, action === 'respawn' ? 'Respawn requested' : 'Disconnect requested');
      return;
    }
    if (action === 'connect') {
      const address = parseServerAddress(this.#config.clientServer);
      if (!address) throw new AccountFailure('Configure a valid clientServer hostname or IPv4 address first.');
      const now = Date.now();
      if (now - controller.lastConnect < 3000) throw new AccountFailure('Wait before reconnecting.', false, 429);
      const stream = controller.child.stdin;
      if (!stream.writable || stream.destroyed || stream.writableLength > 1024) throw new AccountFailure('The client console is unavailable.');
      this.releaseInputs();
      stream.write(`connect ${address.host} ${address.port}\n`);
      this.#clientEvent(controller.client, 'Host connection requested');
      controller.lastConnect = now;
      return;
    }
    if (action === 'command') {
      const parsed = parseClientCommand(command);
      if (!parsed) throw new AccountFailure('Enter a single Minecraft command or chat message of at most 256 characters.', false, 400);
      const now = Date.now();
      if (now - controller.lastCommand < 1000) throw new AccountFailure('Wait a second before sending another command.', false, 429);
      const stream = controller.child.stdin;
      if (!stream.writable || stream.destroyed || stream.writableLength > 1024) throw new AccountFailure('The client console is unavailable.');
      stream.write(`${parsed.line}\n`);
      controller.lastCommand = now;
      const label = parsed.kind === 'command' ? parsed.text.split(/\s/, 1)[0].slice(0, 64) : '';
      this.#clientEvent(controller.client, parsed.kind === 'command' ? `Command requested: ${label}` : 'Chat message requested');
      return;
    }
    const { bindings, held } = controller;
    if (typeof control !== 'string' || !Object.hasOwn(bindings, control)) {
      throw new AccountFailure('Choose an approved controller binding.', false, 400);
    }
    if (controller.preset && ['attack', 'use'].includes(control)) {
      throw new AccountFailure('Turn off Hold Attack + Use before using those controls manually.');
    }
    const active = held.get(control);
    if (action === 'release') {
      if (active?.sessionId === sessionId) this.#releaseKey(controller, control, active);
      return;
    }
    if (action === 'tap' && (control === 'attack' || control === 'use')) {
      if (active) throw new AccountFailure('Release the held action before tapping it.');
      const now = Date.now();
      if (now - controller.lastTap < 125) throw new AccountFailure('Wait before tapping again.', false, 429);
      if (!this.#writeKey(controller, bindings[control], '--duration 35')) throw new AccountFailure('The client console is unavailable.');
      controller.lastTap = now;
      controller.timedUntil.set(control, now + 35);
      return;
    }
    if (action !== 'press') {
      throw new AccountFailure('Choose a holdable control or a one-shot action.', false, 400);
    }
    if (active) {
      if (active.sessionId !== sessionId) throw new AccountFailure('Another dashboard session is holding this control.');
      return;
    }
    const duration = durationMs ?? holdLimit;
    if (!Number.isInteger(duration) || duration < 100 || duration > holdLimit) {
      throw new AccountFailure('Choose a hold from 100 to 5000 milliseconds.', false, 400);
    }
    if (!this.#writeKey(controller, bindings[control], `--duration ${duration}`)) throw new AccountFailure('The client console is unavailable.');
    controller.timedUntil.set(control, Date.now() + duration);
    const press = { sessionId, timeout: setTimeout(() => this.#releaseKey(controller, control, press), duration).unref() };
    held.set(control, press);
  }

  async initialize() {
    if (!this.#initialized) {
      this.#initialized = (async () => {
        await this.#load();
        await this.#reconcileProcesses();
        if (!this.#closing && !this.#recoveryTimer) {
          this.#recoveryTimer = setInterval(() => {
            if (!this.#closing && !this.#activeClient) void this.#reconcileProcesses();
          }, this.#processPollMs);
          this.#recoveryTimer.unref();
        }
        if (!this.#closing && !this.#visitPruneTimer) {
          this.#visitPruneTimer = setInterval(() => {
            if (!this.#closing && this.#pruneDetections(Date.now())) this.#saveDetections();
          }, 60_000);
          this.#visitPruneTimer.unref();
        }
      })().catch((error) => {
        this.#initialized = undefined;
        throw error;
      });
    }
    return this.#initialized;
  }

  async startup() {
    await this.initialize();
    if (this.#username && this.#config.launcher?.path && !this.#closing) {
      if (this.#recovered.length) {
        this.#update('Ready', 'Microsoft account is signed in. Stop the recovered client before refreshing it.');
      } else {
        await this.action({ action: 'refresh' }).catch(() => {});
      }
    }
  }

  async #load() {
    this.#loaded ??= this.#readMetadata();
    return this.#loaded;
  }

  async #readMetadata() {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    const details = await lstat(this.#dir);
    if (!details.isDirectory() || details.isSymbolicLink() || await realpath(this.#dir) !== this.#dir
      || (process.platform !== 'win32' && (details.mode & 0o077))) {
      throw new Error('Secure the HeadlessMC data directory before enabling account operations.');
    }
    try {
      const saved = JSON.parse(await readFile(join(this.#dir, 'dashboard.json'), 'utf8'));
      if (validUsername.test(saved.username ?? '')) this.#username = saved.username;
      if (typeof saved.lastRefresh === 'string' && Number.isFinite(Date.parse(saved.lastRefresh))) {
        this.#lastRefresh = saved.lastRefresh;
      }
      if (Array.isArray(saved.clients)) {
        this.#clients = saved.clients.filter((client) => profileName.test(client.profile))
          .map(({ id, name, profile }) => ({ id, name, profile, status: 'Stopped' }));
      }
      const active = saved.active;
      if (active && typeof active === 'object' && this.#clients.some(client => client.id === active.clientId)
        && Number.isFinite(Date.parse(active.startedAt))
        && Number.isSafeInteger(active.launcherPid) && active.launcherPid > 0) {
        this.#savedActive = {
          clientId: active.clientId,
          launcherPid: active.launcherPid,
          startedAt: new Date(Date.parse(active.startedAt)).toISOString(),
        };
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Review the local HeadlessMC account metadata file.');
    }
    await this.#loadDetectionLog().catch(() => {
      for (const client of this.#clients) this.#clientEvent(client, 'Could not read player detections. Check the dashboard data directory.', 'warning');
    });
  }

  async #readApprovedGameDirectories() {
    const profiles = new Map();
    for (const client of this.#clients) {
      try {
        const file = join(this.#paths.profiles, `${client.profile}.json`);
        const details = await lstat(file);
        if (!details.isFile() || details.isSymbolicLink() || details.size > 262_144) continue;
        const saved = JSON.parse(await readFile(file, 'utf8'));
        if (saved?.path?.source !== 'minecraft' || typeof saved.path.path !== 'string' || !saved.path.path
          || isAbsolute(saved.path.path)) continue;
        const gameDir = resolve(this.#paths.mc, saved.path.path);
        const inside = relative(this.#paths.mc, gameDir);
        if (!inside || inside.startsWith('..') || isAbsolute(inside)) continue;
        profiles.set(client.id, gameDir);
      } catch { /* Unreadable profiles cannot match running processes. */ }
    }
    return profiles;
  }

  async #readProcessMarkers() {
    const names = await readdir(this.#paths.processes).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const markers = [];
    for (const name of names) {
      if (!/^\d+\.json$/.test(name)) continue;
      const file = join(this.#paths.processes, name);
      const details = await lstat(file).catch(() => null);
      if (!details || !details.isFile() || details.isSymbolicLink() || details.size > 4096) continue;
      let saved;
      try { saved = JSON.parse(await readFile(file, 'utf8')); } catch { continue; }
      const pid = saved?.pid;
      const startedMs = Date.parse(saved?.started);
      const relativeDirectory = saved?.directory?.path;
      if (!Number.isSafeInteger(pid) || pid <= 0 || String(pid) !== name.slice(0, -5)
        || !Number.isFinite(startedMs) || saved?.directory?.source !== 'minecraft'
        || typeof relativeDirectory !== 'string' || !relativeDirectory || isAbsolute(relativeDirectory)
        || typeof saved.directory.sourcePath !== 'string' || !samePath(saved.directory.sourcePath, this.#paths.mc)) continue;
      const gameDir = resolve(this.#paths.mc, relativeDirectory);
      const inside = relative(this.#paths.mc, gameDir);
      if (!inside || inside.startsWith('..') || isAbsolute(inside)) continue;
      markers.push({ pid, startedMs, startedAt: new Date(startedMs).toISOString(), gameDir });
    }
    return markers;
  }

  async #inspectProcesses(pids) {
    const unique = [...new Set(pids.filter(pid => Number.isSafeInteger(pid) && pid > 0))];
    if (!unique.length) return new Map();
    try {
      if (process.platform === 'win32') {
        const powershell = join(process.env.SystemRoot ?? 'C:\\Windows',
          'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const script = [
          "$ErrorActionPreference = 'Stop'",
          "$ProgressPreference = 'SilentlyContinue'",
          `$ids = @(${unique.join(',')})`,
          "$filter = ($ids | ForEach-Object { 'ProcessId=' + $_ }) -join ' OR '",
          '$items = @(Get-CimInstance Win32_Process -Filter $filter | ForEach-Object {',
          '  [pscustomobject]@{',
          '    pid = [int]$_.ProcessId',
          '    commandLine = if ($_.CommandLine) { [string]$_.CommandLine } else { $null }',
          "    startedAt = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { $null }",
          '  }',
          '})',
          'ConvertTo-Json -InputObject $items -Compress -Depth 3',
        ].join('\n');
        const { stdout } = await execute(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
          Buffer.from(script, 'utf16le').toString('base64')],
          { windowsHide: true, timeout: 10_000, maxBuffer: 2_000_000 });
        const text = stdout.trim();
        if (!text) return new Map();
        const parsed = JSON.parse(text);
        const items = Array.isArray(parsed) ? parsed : [parsed];
        const found = new Map();
        for (const item of items) {
          if (!Number.isSafeInteger(item?.pid) || !unique.includes(item.pid)) continue;
          found.set(item.pid, {
            pid: item.pid,
            commandLine: typeof item.commandLine === 'string' ? item.commandLine : '',
            startedAt: typeof item.startedAt === 'string' ? item.startedAt : null,
          });
        }
        return found;
      }
      const found = new Map();
      if (process.platform === 'linux') {
        for (const pid of unique) {
          try {
            const raw = await readFile(`/proc/${pid}/cmdline`);
            found.set(pid, { pid, commandLine: raw.toString('utf8').split('\0').join(' ').trim(), startedAt: null });
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        return found;
      }
      const { stdout } = await execute('ps', ['-p', unique.join(','), '-o', 'pid=,args='],
        { timeout: 10_000, maxBuffer: 2_000_000 });
      for (const line of stdout.split(/\r?\n/)) {
        const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
        if (!match || !unique.includes(Number(match[1]))) continue;
        found.set(Number(match[1]), {
          pid: Number(match[1]), commandLine: match[2], startedAt: null,
        });
      }
      return found;
    } catch { return null; }
  }

  #matchesManagedProcess(info, gameDir, profile, startedMs) {
    if (!info || typeof info.commandLine !== 'string' || !info.commandLine) return false;
    if (info.startedAt) {
      const started = Date.parse(info.startedAt);
      if (!Number.isFinite(started) || Math.abs(started - startedMs) > recoveryMatchWindowMs) return false;
    }
    const location = optionValue(info.commandLine, '-Dhmc.files.location');
    if (!location || !samePath(location, this.#paths.data)) return false;
    const actualGameDir = optionValue(info.commandLine, '--gameDir');
    if (actualGameDir) return samePath(actualGameDir, gameDir);
    const home = optionValue(info.commandLine, '-Duser.home');
    return Boolean(home && samePath(home, this.#paths.home)
      && /(?:^|\s)launch\s+--headless(?:\s|$)/.test(info.commandLine)
      && new RegExp(`(?:^|\\s)${escapeRegExp(profile)}(?=\\s|$)`).test(info.commandLine));
  }

  async #reconcileProcesses() {
    if (this.#activeClient || this.#closing || this.#stopping) return;
    if (!this.#reconcilePromise) {
      this.#reconcilePromise = this.#scanRecovered()
        .catch(() => {})
        .finally(() => { this.#reconcilePromise = undefined; });
    }
    return this.#reconcilePromise;
  }

  async #scanRecovered() {
    await this.#load();
    if (this.#activeClient || this.#closing || this.#stopping) return;
    let markers;
    try { markers = await this.#readProcessMarkers(); } catch { return; }
    const candidatePids = new Set();
    for (const marker of markers) if (pidAlive(marker.pid)) candidatePids.add(marker.pid);
    for (const entry of this.#recovered) if (pidAlive(entry.pid)) candidatePids.add(entry.pid);
    if (!candidatePids.size) {
      if (this.#recovered.length) this.#applyRecovered([]);
      return;
    }
    const inspected = await this.#inspectProcesses([...candidatePids]);
    if (inspected === null) return;
    const gameDirectories = await this.#readApprovedGameDirectories();
    const next = [];
    const claimed = new Set();
    const savedStarted = this.#savedActive ? Date.parse(this.#savedActive.startedAt) : NaN;
    for (const marker of markers) {
      if (claimed.has(marker.pid)) continue;
      const info = inspected.get(marker.pid);
      if (!info) continue;
      const matchingClients = this.#clients.filter((client) => {
        const directory = gameDirectories.get(client.id);
        return directory && samePath(directory, marker.gameDir);
      });
      if (!matchingClients.length) continue;
      let client;
      if (this.#savedActive && Number.isFinite(savedStarted)) {
        const savedClient = matchingClients.find(item => item.id === this.#savedActive.clientId);
        if (savedClient && marker.startedMs >= savedStarted - 60_000
          && marker.startedMs <= savedStarted + launchMatchWindowMs) client = savedClient;
      }
      client ??= matchingClients[0];
      if (!this.#matchesManagedProcess(info, marker.gameDir, client.profile, marker.startedMs)) continue;
      next.push({
        pid: marker.pid, clientId: client.id, profile: client.profile, gameDir: marker.gameDir,
        startedMs: marker.startedMs, startedAt: marker.startedAt,
      });
      claimed.add(marker.pid);
    }
    for (const entry of this.#recovered) {
      if (claimed.has(entry.pid)) continue;
      const info = inspected.get(entry.pid);
      if (!info || !this.#matchesManagedProcess(info, entry.gameDir, entry.profile, entry.startedMs)) continue;
      const directory = gameDirectories.get(entry.clientId);
      if (!directory || !samePath(directory, entry.gameDir)) continue;
      next.push(entry);
      claimed.add(entry.pid);
    }
    this.#applyRecovered(next);
  }

  #applyRecovered(next) {
    const countByClient = (entries) => {
      const counts = new Map();
      for (const entry of entries) {
        if (entry.clientId) counts.set(entry.clientId, (counts.get(entry.clientId) ?? 0) + 1);
      }
      return counts;
    };
    const previous = countByClient(this.#recovered);
    const current = countByClient(next);
    const signature = (entries) => entries.map(entry => `${entry.pid}:${entry.clientId ?? ''}`).sort().join(',');
    const changed = signature(this.#recovered) !== signature(next);
    this.#recovered = next;
    for (const client of this.#clients) {
      const before = previous.get(client.id) ?? 0;
      const after = current.get(client.id) ?? 0;
      if (after > 0) {
        client.status = 'Stopped';
        if (before === 0) {
          this.#clientEvent(client, after === 1
            ? 'Recovered a background client process. Stop the client, then Start it again to reconnect controls.'
            : `Recovered ${after} background client processes. Stop the client, then Start it again to reconnect controls.`, 'warning');
        }
      } else if (before > 0) {
        this.#clientEvent(client, 'Background client process is no longer running.');
      }
    }
    if (changed) this.#changed();
    if (this.#savedActive) {
      const stillRunning = next.some(entry => entry.clientId === this.#savedActive.clientId);
      if (!stillRunning) {
        this.#savedActive = undefined;
        void this.#save().catch(() => {});
      }
    }
  }

  async #save() {
    const path = join(this.#dir, 'dashboard.json');
    const temporary = join(this.#dir, `dashboard-${randomUUID()}.json`);
    const metadata = JSON.stringify({
      username: this.#username,
      lastRefresh: this.#lastRefresh,
      clients: this.#clients.map(({ id, name, profile }) => ({ id, name, profile })),
      ...(this.#savedActive ? { active: this.#savedActive } : {}),
    });
    const write = this.#writes.then(async () => {
      await writeFile(temporary, metadata, { mode: 0o600, flag: 'wx' });
      await rename(temporary, path);
    });
    this.#writes = write.catch(() => {});
    await write;
  }

  #update(status, message) {
    this.#status = status;
    this.#message = message;
    this.#changed();
  }

  async #prepare() {
    const launcher = await this.#verifyLauncher();
    if (this.#probe === launcher) return launcher;
    const home = join(this.#dir, 'home');
    const locations = Object.fromEntries(['Data', 'Config', 'State', 'Cache', 'Mc', 'Temp']
      .map((part) => [part, join(home, part.toLowerCase())]));
    for (const location of Object.values(locations)) {
      await mkdir(location, { recursive: true, mode: 0o700 });
      if (await realpath(location) !== location) throw new Error('HeadlessMC storage must be a private local directory.');
    }
    this.#env = {
      HOME: home, USERPROFILE: home, APPDATA: locations.Config, LOCALAPPDATA: locations.Data,
      XDG_CONFIG_HOME: locations.Config, XDG_DATA_HOME: locations.Data,
      XDG_STATE_HOME: locations.State, XDG_CACHE_HOME: locations.Cache,
      TMPDIR: locations.Temp, TEMP: locations.Temp, TMP: locations.Temp,
    };
    for (const key of ['SystemRoot', 'WINDIR', 'LANG', 'LC_ALL', 'TZ']) {
      if (process.env[key]) this.#env[key] = process.env[key];
    }
    this.#baseArgs = [
      `-Duser.home=${home}`, `-Dhmc.files.location=${locations.Data}`, `-Dhmc.files.mc=${locations.Mc}`,
      '-Dhmc.files.mc-detect=false', '-Dhmc.jline.enabled=false', '-Dhmc.log.file=false',
      '-Dhmc.java.download=false', '-Dhmc.updater.enabled=false',
    ];
    const debug = await this.#run(launcher, ['debug'], 20_000);
    const observed = Object.fromEntries(
      [...debug.output.matchAll(/^\s*[-│|]?\s*(Data|Config|State|Cache|Mc):\s*(.+?)\s*$/gm)]
        .map(([, key, path]) => [key, path]),
    );
    const isolated = ['Data', 'Config', 'State', 'Cache', 'Mc'].every((key) => {
      if (!observed[key] || !isAbsolute(observed[key])) return false;
      const path = relative(this.#dir, observed[key]);
      return path && !path.startsWith('..') && !isAbsolute(path);
    });
    if (debug.code !== 0 || !isolated) {
      throw new Error('The installed launcher did not confirm isolated storage. Check the RC9 executable and host configuration.');
    }
    this.#authStore = join(observed.Data, '.auth', 'default', '.accounts.json');
    const [help, login, refresh] = await Promise.all([
      this.#run(launcher, ['help'], 20_000),
      this.#run(launcher, [...accountCommand, 'login', '--help'], 20_000),
      this.#run(launcher, [...accountCommand, 'refresh', '--help'], 20_000),
    ]);
    if ([help, login, refresh].some(({ code }) => code !== 0)
      || !/\baccount\b/.test(help.output) || !/\baccount\s+login\b/.test(login.output)
      || !/\baccount\s+refresh\b/.test(refresh.output)) {
      throw new Error('The installed HeadlessMC help does not match the pinned account commands.');
    }
    this.#probe = launcher;
    return launcher;
  }

  #spawn(launcher, args, { properties = [], ...options } = {}) {
    return spawn(launcher, [...this.#baseArgs, ...properties, ...args], {
      cwd: this.#dir, env: this.#env, shell: false, windowsHide: true, ...options,
    });
  }

  #run(launcher, args, timeout, onOutput, options) {
    return new Promise((done) => {
      if (this.#closing) return done({ code: null, output: '' });
      const child = this.#spawn(launcher, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      const capture = (chunk) => {
        output = (output + chunk.toString('utf8')).slice(-24_000);
        onOutput?.(output);
      };
      child.stdout.on('data', capture);
      child.stderr.on('data', capture);
      const timer = setTimeout(() => child.kill(), timeout);
      this.#jobs.add(child);
      child.once('error', () => child.kill());
      child.once('close', (code) => {
        clearTimeout(timer);
        this.#jobs.delete(child);
        done({ code, output });
      });
    });
  }

  #jobs = new Set();

  async action({ action }, sessionId) {
    if (!['login', 'refresh'].includes(action)) throw new AccountFailure('Choose Sign in or Refresh.', false, 400);
    if (action === 'login' && !sessionId) throw new AccountFailure('Sign in to the dashboard to request a Microsoft code.', false, 401);
    if (!this.#config.launcher?.path) throw new AccountFailure('Configure the pinned official HeadlessMC executable on the host.');
    if ((this.#activeClient || this.#recovered.length) && !this.#closing) {
      throw new AccountFailure('Stop the headless client before changing or refreshing its account.');
    }
    if (this.#closing || this.#job) throw new AccountFailure('An account operation is already in progress.');
    this.#job = this.#accountAction(action, sessionId).finally(() => {
      this.#device = undefined;
      this.#job = undefined;
      this.#changed();
    });
    this.#changed();
    if (action === 'login') {
      void this.#job.catch(() => {});
      return;
    }
    await this.#job;
  }

  async #accountAction(action, sessionId) {
    this.#update('Refreshing', action === 'login' ? 'Requesting a Microsoft sign-in code.' : 'Refreshing your Minecraft account.');
    try {
      await this.#load();
      const launcher = await this.#prepare();
      if (action === 'login') {
        const result = await this.#run(launcher, [...accountCommand, 'login', '--method=default'], 15 * 60_000, (output) => {
          if (this.#device) return;
          const link = output.match(/https:\/\/www\.microsoft\.com\/link\?otc=([A-Za-z0-9-]+)(?=\s|$)/);
          if (link && trustedUserCode.test(link[1])) {
            this.#device = { sessionId, code: link[1] };
            this.#update('Refreshing', 'Enter the code on Microsoft’s sign-in page.');
          }
        });
        const name = result.output.match(/Logged in to account ([A-Za-z0-9_]{3,16}) successfully!/);
        if (result.code !== 0 || !name) throw new Error('Microsoft sign-in did not finish. Request a new code and try again.');
        this.#username = name[1];
      } else {
        if (!this.#username) throw new Error('Connect a Microsoft account before refreshing it.');
        await this.#refresh(launcher);
      }
      const now = Date.now();
      const clockMovedBack = now + 60_000 < this.#lastClock || now + 60_000 < Date.parse(this.#lastRefresh);
      this.#lastClock = now;
      this.#lastRefresh = new Date(now).toISOString();
      await this.#save();
      this.#update('Ready', clockMovedBack
        ? 'The host clock moved backwards. Check automatic time synchronization.'
        : 'Microsoft account is ready.');
    } catch (error) {
      const reported = error instanceof AccountFailure || [
          'The installed launcher did not confirm isolated storage. Check the RC9 executable and host configuration.',
          'The installed HeadlessMC help does not match the pinned account commands.',
          'Microsoft sign-in did not finish. Request a new code and try again.',
          'Connect a Microsoft account before refreshing it.',
        ].includes(error.message);
      this.#update(error.transient ? 'Refreshing' : 'Sign-in needed', reported ? error.message
        : 'Check the installed HeadlessMC executable and private data directory.');
      if (reported && !(error instanceof AccountFailure)) throw new AccountFailure(error.message);
      throw error;
    }
  }

  async #refresh(launcher) {
    for (let attempt = 0; attempt < 3 && !this.#closing; attempt++) {
      const result = await this.#run(launcher, [...accountCommand, 'refresh', this.#username], 25_000);
      if (result.code === 0) return;
      if (/certificate (?:is )?not yet valid|CertificateNotYetValidException|clock skew/i.test(result.output)) {
        throw new AccountFailure('Check automatic time synchronization on the host before refreshing.');
      }
      if (terminalError.test(result.output)) {
        throw new AccountFailure('Microsoft or Minecraft rejected the session. Sign in again before launching.');
      }
      if (!transientError.test(result.output)) {
        throw new AccountFailure('HeadlessMC could not verify the session. Check the connection and try Refresh.');
      }
      if (attempt < 2) await wait(750 * 2 ** attempt);
    }
    throw new AccountFailure('The network is unavailable. Restore connectivity and use Refresh.', true);
  }

  async client({ action, id, name, profile }) {
    await this.#load();
    if (this.#closing) throw new AccountFailure('The dashboard is shutting down.', true);
    if (action === 'create') {
      if (typeof name !== 'string' || !name.trim() || name.length > 48 || !profileName.test(profile ?? '')) {
        throw new AccountFailure('Enter a client name and a valid HeadlessMC profile name.', false, 400);
      }
      if (this.#clients.length >= 32) throw new AccountFailure('The client list is full.');
      const client = { id: randomUUID(), name: name.trim(), profile, status: 'Stopped' };
      this.#clients.push(client);
      await this.#save();
      this.#changed();
      return { ...client };
    }
    const client = this.#clients.find((item) => item.id === id);
    if (!client) throw new AccountFailure('Select an existing headless client.', false, 404);
    if (action === 'stop') {
      if (this.#rollover?.client === client) this.#cancelRollover();
      if (this.#activeClient === client) await this.#stopClient();
      else await this.#stopRecovered(client);
      return;
    }
    if (action !== 'start') throw new AccountFailure('Choose a valid client action.', false, 400);
    // Only the operator's reviewed native profile may supply game or JVM arguments.
    if (!Array.isArray(this.#config.clientProfiles) || !this.#config.clientProfiles.includes(client.profile)) {
      throw new AccountFailure('Approve a pinned HeadlessMC profile in the host configuration first.');
    }
    const server = parseServerAddress(this.#config.clientServer);
    if (!server) {
      throw new AccountFailure('Set clientServer to a valid Minecraft server hostname or IPv4 address, with an optional port.');
    }
    if (this.#recovered.some(entry => entry.clientId === client.id)) {
      throw new AccountFailure('A background client process is still running. Stop the client before starting it again.');
    }
    if (this.#recovered.length) {
      throw new AccountFailure('A background HeadlessMC client is still running. Stop the recovered client before starting another.');
    }
    if (this.#activeClient || this.#job) throw new AccountFailure('Wait for the active client or account operation to finish.');
    if (!this.#username) throw new AccountFailure('Connect a Microsoft account before launching a client.');
    this.#activeClient = client;
    client.status = 'Starting';
    this.#changed();
    try {
      const launcher = await this.#prepare();
      const java = await this.#verifiedJava();
      const javaHome = dirname(dirname(java));
      const runtime = {
        env: { ...this.#env, PATH: dirname(java), JAVA_HOME: javaHome },
        properties: [`-Dhmc.java.versions=${process.platform === 'win32' ? javaHome.replaceAll('\\', '/') : javaHome}`],
      };
      const { stderr } = await execute(java, ['-version'], { env: runtime.env, timeout: 10_000, windowsHide: true });
      const version = stderr.match(/\bversion "(21|25)(?=[."])/)?.[1];
      const profileSettings = await this.#run(launcher, ['profile', 'edit', client.profile], 20_000, null, runtime);
      if (!version || profileSettings.code !== 0 || !new RegExp(`^\\s*java\\s+${version}\\s*$`, 'm').test(profileSettings.output)) {
        throw new AccountFailure('The approved profile must explicitly select the configured Java major version with HeadlessMC profile edit.');
      }
      await this.#accountAction('refresh');
      const help = await this.#run(launcher, ['launch', '--help'], 20_000);
      if (this.#closing || this.#activeClient !== client || help.code !== 0
        || !['--headless', '--target', '--server'].every((flag) => help.output.includes(flag))) {
        throw new AccountFailure('The installed launcher did not confirm the required headless launch options.');
      }
      const expiry = await this.#readExpiry();
      const bindings = controllerBindings(this.#config.clientController, client.profile);
      const mineScript = await this.#preparePythonHold(client.profile);
      if (bindings) runtime.properties.push('-Dhmc.account.refresh.enabled=false');
      this.#clientProcess = this.#spawn(launcher,
        ['launch', '--headless', '--target', 'profile', `--server=${server.target}`, client.profile],
        {
          ...runtime,
          stdio: [bindings ? 'pipe' : 'ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        });
      const processHandle = this.#clientProcess;
      this.#radar = undefined;
      this.#clientEvent(client, 'Starting HeadlessMC');
      this.#observeRadar(processHandle, client);
      let errorTail = '';
      const observe = (chunk) => { errorTail = (errorTail + chunk.toString('utf8')).slice(-4096); };
      processHandle.stdout.on('data', observe);
      processHandle.stderr.on('data', observe);
      processHandle.once('error', () => {
        client.status = 'Error';
        if (this.#savedActive?.launcherPid === processHandle.pid) {
          this.#savedActive = undefined;
          void this.#save().catch(() => {});
        }
        this.#changed();
      });
      processHandle.once('spawn', () => {
        client.status = 'Running';
        if (bindings) this.#beginController(client, processHandle, bindings, mineScript);
        if (process.platform === 'win32') {
          this.#update('Ready', 'Use Stop and Start to renew a long-running client on Windows.');
        } else if (expiry) {
          this.#rollover = { client, child: processHandle, expiry };
          this.#scheduleRollover();
        } else {
          this.#update('Ready', 'HeadlessMC did not provide readable expiry metadata. Use Stop and Start to renew this client.');
        }
        this.#changed();
      });
      processHandle.once('close', (code) => {
        this.#observePlayers(client, [], Date.now());
        this.#radar = undefined;
        this.#clientEvent(client, code === 0 || this.#stopping ? 'Client stopped' : 'Client exited');
        if (this.#controller?.child === processHandle) this.#clearController();
        client.status = code === 0 || this.#stopping ? 'Stopped' : 'Error';
        if (this.#rollover?.child === processHandle && !this.#rollover.inProgress) this.#cancelRollover();
        this.#stopping = false;
        this.#clientProcess = undefined;
        this.#activeClient = undefined;
        if (terminalError.test(errorTail)) {
          this.#update('Sign-in needed', 'The client was rejected. Refresh or sign in again before restarting it.');
        }
        this.#changed();
        void this.#reconcileProcesses();
      });
      this.#savedActive = {
        clientId: client.id,
        launcherPid: processHandle.pid,
        startedAt: new Date().toISOString(),
      };
      await this.#save().catch(() => {});
    } catch (error) {
      client.status = 'Error';
      this.#activeClient = undefined;
      if (!this.#clientProcess && this.#savedActive) {
        this.#savedActive = undefined;
        void this.#save().catch(() => {});
      }
      this.#changed();
      throw error;
    }
  }

  async #verifiedJava() {
    const settings = this.#config.java;
    if (typeof settings?.path !== 'string' || !isAbsolute(settings.path)
      || !/^[\da-f]{64}$/i.test(settings.sha256 ?? '')) {
      throw new AccountFailure('Configure the pinned Java executable and its SHA-256 before starting a client.');
    }
    try {
      const path = await realpath(settings.path);
      const executable = process.platform === 'win32' ? 'java.exe' : 'java';
      if (basename(path).toLowerCase() !== executable || basename(dirname(path)).toLowerCase() !== 'bin'
        || /[,\r\n]/.test(path) || (process.platform !== 'win32' && path.includes('\\'))
        || !(await lstat(path)).isFile()) throw new Error();
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path)) hash.update(chunk);
      if (hash.digest('hex') === settings.sha256.toLowerCase()) return path;
    } catch {
      throw new AccountFailure('The configured Java executable could not be verified. Check its path and permissions.');
    }
    throw new AccountFailure('The configured Java executable did not match its SHA-256. Use the pinned runtime.');
  }

  async #readExpiry() {
    try {
      const file = await lstat(this.#authStore);
      if (!file.isFile() || file.size > 1_048_576 || await realpath(this.#authStore) !== this.#authStore) return null;
      // The stock local account store contains secrets. Take only the revisioned expiry value.
      const saved = JSON.parse(await readFile(this.#authStore, 'utf8'));
      const token = saved.version === 0 ? saved.accounts?.[this.#username]?.minecraftToken : undefined;
      const now = Date.now();
      const expires = token?.expireTimeMs;
      return token?._saveVersion === 1 && Number.isSafeInteger(expires)
        && expires >= now + 6 * 60_000 && expires <= now + 48 * 60 * 60_000 ? expires : null;
    } catch {
      return null;
    }
  }

  #cancelRollover() {
    clearTimeout(this.#rolloverTimer);
    this.#rollover = undefined;
  }

  #scheduleRollover() {
    const rollover = this.#rollover;
    if (!rollover || this.#closing) return;
    const delay = Math.max(0, Math.min(60_000, rollover.expiry - Date.now() - 5 * 60_000));
    this.#rolloverTimer = setTimeout(() => {
      if (rollover.expiry - Date.now() > 5 * 60_000) this.#scheduleRollover();
      else void this.#restartForExpiry(rollover);
    }, delay);
    this.#rolloverTimer.unref();
  }

  async #restartForExpiry(rollover) {
    if (this.#rollover !== rollover || this.#clientProcess !== rollover.child || this.#closing) return;
    rollover.inProgress = true;
    const { child, client } = rollover;
    const exited = new Promise((done) => child.once('close', () => done(true)));
    try {
      await this.#stopClient();
      const stopped = await Promise.race([exited, wait(20_000, false, { ref: false })]);
      if (this.#rollover !== rollover || this.#closing) return;
      this.#cancelRollover();
      if (!stopped || this.#activeClient || processGroupAlive(child.pid)) {
        this.#update('Ready', 'The headless client did not exit cleanly. Stop it on the host before restarting.');
        return;
      }
      await this.client({ action: 'start', id: client.id });
    } catch {
      this.#cancelRollover();
      if (this.#status === 'Ready') this.#update('Ready', 'The scheduled client restart failed. Check the client and Account screens.');
    }
  }

  async #stopClient() {
    const child = this.#clientProcess;
    if (!child?.pid) throw new AccountFailure('Wait for the client to finish starting.');
    this.#stopping = true;
    this.#clearController();
    if (process.platform === 'win32') {
      const command = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
      const result = await new Promise((done) => {
        const task = spawn(command, ['/PID', String(child.pid), '/T', '/F'], {
          stdio: 'ignore', shell: false, windowsHide: true,
        });
        task.once('error', () => done(false));
        task.once('close', (code) => done(code === 0));
      });
      if (!result && this.#clientProcess === child) {
        this.#stopping = false;
        throw new AccountFailure('The client did not stop. Check the HeadlessMC process on the host.');
      }
    } else {
      try { process.kill(-child.pid, 'SIGTERM'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  }

  async #killProcessTree(pid) {
    if (process.platform === 'win32') {
      const command = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
      return new Promise((done) => {
        const task = spawn(command, ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore', shell: false, windowsHide: true,
        });
        task.once('error', () => done(false));
        task.once('close', (code) => done(code === 0));
      });
    }
    try { process.kill(pid, 'SIGTERM'); }
    catch (error) { return error.code === 'ESRCH'; }
    for (let attempt = 0; attempt < 20 && pidAlive(pid); attempt++) await wait(100);
    if (pidAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') return false; }
    }
    return true;
  }

  async #stopRecovered(client) {
    const entries = this.#recovered.filter(entry => entry.clientId === client.id);
    if (!entries.length) return;
    if (this.#stopping) throw new AccountFailure('The headless client is already stopping.');
    this.#stopping = true;
    try {
      const inspected = await this.#inspectProcesses(entries.map(entry => entry.pid));
      if (inspected === null) throw new AccountFailure('Could not inspect the background client process. Try Stop again.');
      const targets = [];
      for (const entry of entries) {
        if (!pidAlive(entry.pid)) continue;
        const info = inspected.get(entry.pid);
        if (!info || !this.#matchesManagedProcess(info, entry.gameDir, entry.profile, entry.startedMs)) {
          throw new AccountFailure('The background client process could not be verified. Stop it on the host.');
        }
        targets.push(entry);
      }
      for (const entry of targets) {
        if (!await this.#killProcessTree(entry.pid) && pidAlive(entry.pid)) {
          throw new AccountFailure('The background client process did not stop. Check it on the host.');
        }
      }
      for (let attempt = 0; attempt < 40 && targets.some(entry => pidAlive(entry.pid)); attempt++) await wait(50);
      if (targets.some(entry => pidAlive(entry.pid))) {
        throw new AccountFailure('The background client process did not stop. Check it on the host.');
      }
      this.#recovered = this.#recovered.filter(entry => entry.clientId !== client.id);
      if (this.#savedActive?.clientId === client.id) {
        this.#savedActive = undefined;
        await this.#save().catch(() => {});
      }
      client.status = 'Stopped';
      this.#clientEvent(client, targets.length === 0 ? 'Background client process is no longer running.'
        : targets.length === 1 ? 'Stopped recovered client process.' : `Stopped ${targets.length} recovered client processes.`);
      this.#changed();
    } finally {
      this.#stopping = false;
    }
  }

  async close() {
    this.#closing = true;
    clearInterval(this.#recoveryTimer);
    this.#recoveryTimer = undefined;
    clearInterval(this.#visitPruneTimer);
    this.#visitPruneTimer = undefined;
    this.#cancelRollover();
    for (const job of this.#jobs) job.kill();
    if (this.#clientProcess) await this.#stopClient();
    if (this.#activeClient) this.#observePlayers(this.#activeClient, [], Date.now());
    if (this.#pruneDetections(Date.now())) this.#saveDetections();
    await this.#reconcilePromise;
    await this.#job?.catch(() => {});
    await this.#writes;
    await this.#detectionWrites;
  }
}

function processGroupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

class AccountFailure extends Error {
  constructor(message, transient = false, status = 409) {
    super(message);
    this.transient = transient;
    this.status = status;
  }
}

export function parseClientCommand(command) {
  if (typeof command !== 'string') return null;
  const text = command.trim();
  if (!text || text.length > 256 || /[\p{Cc}\u2028\u2029]/u.test(text)) return null;
  if (text.startsWith('/')) {
    if (!text.slice(1).trim()) return null;
    return { kind: 'command', text, line: text };
  }
  return { kind: 'chat', text, line: `msg ${text}` };
}

export function parseServerAddress(address) {
  if (typeof address !== 'string' || address.length > 259 || !/^[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(address)) return null;
  const [host, portText, extra] = address.split(':');
  if (extra !== undefined) return null;
  const port = portText === undefined ? 25565 : Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (isIP(host) === 4) return { host, port, target: portText === undefined ? host : `${host}:${port}` };
  const labels = host.split('.');
  if (host.length > 253 || labels.some(label => !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label))
    || /^\d+$/.test(labels.at(-1))) return null;
  return { host, port, target: portText === undefined ? host : `${host}:${port}` };
}
