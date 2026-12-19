import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { cp, lstat, mkdir, readFile, readdir, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { freemem, totalmem } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify, stripVTControlCharacters } from 'node:util';
import { Modrinth } from './modrinth.mjs';

const types = new Set(['paper', 'vanilla', 'fabric', 'neoforge']);
const mib = 1024 * 1024;
const minRam = 512;
const processOverhead = 512;
const crashWindow = 10 * 60 * 1000;
const uuidPattern = /^[a-f0-9-]{36}$/;
const buildPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,79}$/;
const shaPattern = /^[a-f0-9]{64}$/i;
const runFile = promisify(execFile);
const properties = {
    motd: (value) => typeof value === 'string' && value.length <= 160 && !/[\\\r\n\p{Cc}]/u.test(value),
    difficulty: (value) => ['peaceful', 'easy', 'normal', 'hard'].includes(value),
    gamemode: (value) => ['survival', 'creative', 'adventure', 'spectator'].includes(value),
    'max-players': (value) => Number.isInteger(value) && value >= 1 && value <= 100,
    'view-distance': (value) => Number.isInteger(value) && value >= 3 && value <= 32,
    'simulation-distance': (value) => Number.isInteger(value) && value >= 3 && value <= 32,
    'white-list': (value) => typeof value === 'boolean',
    'enforce-whitelist': (value) => typeof value === 'boolean',
    pvp: (value) => typeof value === 'boolean',
    'spawn-protection': (value) => Number.isInteger(value) && value >= 0 && value <= 64,
};
const playerCommands = {
    whitelist: 'whitelist add', whitelistAdd: 'whitelist add', whitelistRemove: 'whitelist remove',
    op: 'op', deop: 'deop', kick: 'kick',
};

function publicError(message, status = 400) {
    return Object.assign(new Error(message), { status });
}

function contained(parent, path) {
    if (typeof path !== 'string' || !path || isAbsolute(path)) throw publicError('Invalid staged artifact path.');
    const target = resolve(parent, path);
    const suffix = relative(parent, target);
    if (!suffix || suffix.startsWith('..') || isAbsolute(suffix)) {
        throw publicError('Staged files must stay within their artifact directory.');
    }
    return target;
}

async function atomicFile(path, text) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, text, { mode: 0o600, flag: 'wx' });
    try {
        await rename(temporary, path);
    } catch (error) {
        await rm(temporary, { force: true });
        throw error;
    }
}

async function verifyFile(path, expected) {
    if (typeof path !== 'string' || !isAbsolute(path) || typeof expected !== 'string' || !shaPattern.test(expected)) {
        throw publicError('Configure an absolute artifact path and its SHA-256 in the host settings.');
    }
    try {
        if (!(await lstat(path)).isFile()) throw new Error();
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(path)) hash.update(chunk);
        if (hash.digest('hex') === expected.toLowerCase()) return;
    } catch {
        throw publicError('The pinned artifact could not be read. Check its path and permissions on the host.');
    }
    throw publicError('A pinned artifact failed its SHA-256 check. Replace it with the verified publisher file.');
}

async function checkedTree(root) {
    const stack = [root];
    const files = [];
    while (stack.length) {
        const path = stack.pop();
        const info = await lstat(path);
        if (info.isDirectory()) {
            const names = await readdir(path);
            stack.push(...names.map((name) => join(path, name)));
        } else if (info.isFile()) {
            files.push(path);
        } else {
            throw publicError('The staging or world directory contains a link or unsupported file.');
        }
    }
    return files;
}

function safeJavaEnvironment() {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
        if (['JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', '_JAVA_OPTIONS', 'CLASSPATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
            'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH'].includes(key.toUpperCase())) delete env[key];
    }
    return env;
}

async function residentMemory(pid) {
    try {
        if (process.platform === 'linux') {
            const status = await readFile(`/proc/${pid}/status`, 'utf8');
            const kibibytes = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status)?.[1];
            return kibibytes === undefined ? null : Math.round(Number(kibibytes) / 1024);
        }
        if (process.platform === 'win32') {
            const path = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
            const { stdout } = await runFile(path,
                ['-NoProfile', '-NonInteractive', '-Command', '(Get-Process -Id ([int]$env:HMC_GAME_PID) -ErrorAction Stop).WorkingSet64'], {
                    timeout: 3000, windowsHide: true, maxBuffer: 4096,
                    env: { ...process.env, HMC_GAME_PID: String(pid) },
                });
            const bytes = stdout.trim();
            return /^\d+$/.test(bytes) ? Math.round(Number(bytes) / mib) : null;
        }
    } catch {}
    return null;
}

function existingMetadata(path) {
    try {
        if (!lstatSync(path).isFile()) throw new Error('Unexpected managed file type.');
        return JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

function readDirectory(root) {
    return readdir(root, { withFileTypes: true });
}

export class Game {
    #config;
    #data;
    #instanceRoot;
    #backupRoot;
    #emit;
    #stateChanged;
    #instances = new Map();
    #snapshots = new Map();
    #alerts = [];
    #creation = Promise.resolve();
    #initialized;
    #schedule;
    #diskCheck;
    #modrinth = new Modrinth();
    #closing = false;

    constructor({ config, dataDir, emit, stateChanged }) {
        this.#config = config;
        this.#data = resolve(dataDir);
        this.#instanceRoot = join(this.#data, 'servers');
        this.#backupRoot = join(this.#data, 'backups');
        this.#emit = emit ?? (() => {});
        this.#stateChanged = stateChanged ?? (() => {});
        mkdirSync(this.#instanceRoot, { recursive: true, mode: 0o700 });
        mkdirSync(this.#backupRoot, { recursive: true, mode: 0o700 });
        this.#initialized = this.#load().catch(() => {
            this.#notice('Server storage could not be loaded. Check the dashboard data folder on the host.');
            return false;
        });
        const minutes = config.backupIntervalMinutes ?? 1440;
        if (Number.isInteger(minutes) && minutes >= 5 && minutes <= 10_080) {
            this.#schedule = setInterval(() => void this.#scheduledTasks(), minutes * 60_000);
            this.#schedule.unref();
        }
        this.#diskCheck = setInterval(() => void this.#hasDiskSpace(), 5 * 60_000);
        this.#diskCheck.unref();
        void this.#initialized.then((ready) => { if (ready && !this.#closing) return this.#hasDiskSpace(); });
    }

    get maxRamMiB() {
        const total = Math.floor(Math.min(totalmem(), process.constrainedMemory() || Infinity) / mib);
        const budget = Math.max(0, total - Math.max(2048, Math.ceil(total * 0.25)) - processOverhead);
        return Math.min(budget, Number.isInteger(this.#config.maxRamMiB) && this.#config.maxRamMiB >= 0
            ? this.#config.maxRamMiB : budget);
    }

    get servers() {
        return [...this.#instances.values()].map(({ record, status, players, tps, memoryMiB }) => ({
            ...record, status, players, tps, memoryMiB, address: this.#address(record.port),
        }));
    }

    get backups() {
        return [...this.#snapshots.values()].sort((left, right) => right.created.localeCompare(left.created));
    }

    get alerts() { return [...this.#alerts]; }

    async #load() {
        for (const item of await readDirectory(this.#instanceRoot)) {
            if (!item.isDirectory() || !uuidPattern.test(item.name)) continue;
            const directory = join(this.#instanceRoot, item.name);
            const record = existingMetadata(join(directory, 'dashboard.json'));
            if (!record || record.id !== item.name || !types.has(record.type) ||
                !Number.isInteger(record.port) || !Number.isInteger(record.ramMiB)) continue;
            const instance = this.#makeInstance(record, directory);
            const marker = existingMetadata(join(directory, 'process.json'));
            if (marker && Number.isInteger(marker.pid)) {
                try {
                    process.kill(marker.pid, 0);
                    instance.status = 'needs-attention';
                    this.#notice(`${record.name}: an earlier server process may still be running. Check it on the host before starting this instance.`);
                } catch (error) {
                    if (error.code !== 'ESRCH') instance.status = 'needs-attention';
                }
            }
            this.#instances.set(record.id, instance);
        }
        for (const item of await readDirectory(this.#backupRoot)) {
            if (!item.isDirectory() || !uuidPattern.test(item.name)) continue;
            const snapshot = existingMetadata(join(this.#backupRoot, item.name, 'snapshot.json'));
            if (snapshot?.id === item.name && this.#instances.has(snapshot.serverId) && typeof snapshot.created === 'string') {
                this.#snapshots.set(snapshot.id, snapshot);
            }
        }
        this.#stateChanged();
        return true;
    }

    #makeInstance(record, directory) {
        return {
            record, directory, child: null, exit: null, status: 'stopped', players: null, tps: null, memoryMiB: null,
            chain: Promise.resolve(), crashes: [], generation: 0, nextLine: 0, lines: [],
            stopRequested: false, restartTimer: null, polls: null, monitors: [],
        };
    }

    #address(port) {
        const address = this.#config.lanAddress ?? '127.0.0.1';
        return address.includes(':') ? `[${address}]:${port}` : `${address}:${port}`;
    }

    #notice(message) {
        if (this.#alerts[0]?.message === message) return;
        this.#alerts.unshift({ message, time: new Date().toISOString() });
        this.#alerts.length = Math.min(this.#alerts.length, 25);
        this.#stateChanged();
    }

    #log(instance, text, level = 'info') {
        const line = { id: ++instance.nextLine, time: new Date().toISOString(), text: text.slice(0, 2000), level };
        instance.lines.push(line);
        if (instance.lines.length > 500) instance.lines.shift();
        this.#emit({ type: 'line', serverId: instance.record.id, line });
    }

    async #ready() {
        if (!(await this.#initialized) || this.#closing) throw publicError('The server supervisor is unavailable.', 503);
    }

    #get(id) {
        const instance = this.#instances.get(id);
        if (!instance) throw publicError('That server was not found.', 404);
        return instance;
    }

    #serialize(instance, work) {
        const result = instance.chain.then(work);
        instance.chain = result.catch(() => {});
        return result;
    }

    #artifact(record) {
        const artifact = (this.#config.artifacts ?? []).find((candidate) =>
            candidate.type === record.type && candidate.version === record.version);
        if (!artifact || typeof artifact.build !== 'string' || !buildPattern.test(artifact.build)) {
            throw publicError('Stage an exact build for this server type and Minecraft version in the host configuration.');
        }
        return artifact;
    }

    #ram(value) {
        if (!Number.isInteger(value) || value < minRam || value > this.maxRamMiB) {
            throw publicError(`Set server RAM between ${minRam} and ${this.maxRamMiB} MiB on this host.`);
        }
        return value;
    }

    async create({ name, type = 'paper', version, ramMiB }) {
        await this.#ready();
        if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,39}$/.test(name.trim()) ||
            !types.has(type) || typeof version !== 'string' || !/^\d+(?:\.\d+){1,2}$/.test(version)) {
            throw publicError('Enter a server name, supported loader, and exact Minecraft version.');
        }
        const artifact = this.#artifact({ type, version });
        const ram = this.#ram(ramMiB);
        const request = this.#creation.then(async () => {
            const port = 25565 + this.#instances.size;
            if (port > 25620) throw publicError('Choose a host with room for another configured server.', 409);
            const id = randomUUID();
            const record = { id, name: name.trim(), type, version, build: artifact.build, port, ramMiB: ram, accepted: false };
            const directory = join(this.#instanceRoot, id);
            const stage = join(this.#instanceRoot, `.stage-${id}`);
            await mkdir(stage, { mode: 0o700 });
            try {
                await mkdir(join(stage, 'worlds'), { mode: 0o700 });
                await this.#installArtifact(record, artifact, stage);
                await writeFile(join(stage, 'dashboard.json'), JSON.stringify(record), { mode: 0o600 });
                await writeFile(join(stage, 'eula.txt'), 'eula=false\n', { mode: 0o600 });
                await this.#writeProperties(record, stage, {});
                await rename(stage, directory);
            } catch (error) {
                await rm(stage, { force: true, recursive: true });
                throw error;
            }
            this.#instances.set(id, this.#makeInstance(record, directory));
            this.#stateChanged();
            return this.servers.find((server) => server.id === id);
        });
        this.#creation = request.catch(() => {});
        return request;
    }

    async #installArtifact(record, artifact, stage) {
        if (record.type !== 'neoforge') {
            await verifyFile(artifact.path, artifact.sha256);
            await cp(artifact.path, join(stage, 'server.jar'), { force: false, errorOnExist: true });
            await verifyFile(join(stage, 'server.jar'), artifact.sha256);
            return;
        }
        await this.#neoManifest(artifact, artifact.path);
        await cp(join(artifact.path, 'libraries'), join(stage, 'libraries'), { recursive: true, force: false, errorOnExist: true });
        await this.#neoManifest(artifact, stage);
    }

    async #neoManifest(artifact, root) {
        if (typeof root !== 'string' || !isAbsolute(root) || !artifact.files ||
            typeof artifact.argsFile !== 'string' ||
            !/^libraries\/net\/neoforged\/neoforge\/[a-z0-9.\-+]+\/(?:win|unix)_args\.txt$/i.test(artifact.argsFile) ||
            !artifact.argsFile.endsWith(process.platform === 'win32' ? 'win_args.txt' : 'unix_args.txt')) {
            throw publicError('Configure the verified NeoForge libraries manifest and platform-specific installer argument file.');
        }
        const files = await checkedTree(join(root, 'libraries')).catch((error) => {
            if (error.status) throw error;
            throw publicError('The staged NeoForge libraries folder is missing or unreadable.');
        });
        const names = files.map((file) => relative(root, file).replaceAll('\\', '/'));
        if (names.length !== Object.keys(artifact.files).length || !names.includes(artifact.argsFile)) {
            throw publicError('The NeoForge libraries do not match the approved manifest.');
        }
        for (const name of names) {
            if (!Object.hasOwn(artifact.files, name)) throw publicError('The NeoForge libraries include an unapproved file.');
            await verifyFile(contained(root, name), artifact.files[name]);
        }
    }

    async #writeProperties(record, directory, values) {
        const path = join(directory, 'server.properties');
        let lines = [];
        try {
            if (!(await lstat(path)).isFile()) throw publicError('server.properties must be a regular managed file.');
            lines = (await readFile(path, 'utf8')).split(/\r?\n/);
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
        const overrides = {
            ...values, 'online-mode': 'true', 'server-ip': this.#config.lanAddress ?? '127.0.0.1',
            'server-port': record.port, 'enable-rcon': 'false', 'enable-query': 'false',
            'management-server-enabled': 'false', 'log-ips': 'false', 'level-name': 'worlds/world',
        };
        // Java properties allow escaped keys and line continuations. Ignore comments and
        // reject those forms to avoid retaining aliases of the enforced keys.
        const retained = lines.filter((line) => {
            if (!line.trim() || /^\s*[#!]/.test(line)) return true;
            const key = /^\s*([^\\:=\s]+)\s*[:=]/.exec(line)?.[1];
            if (!key || /(?<!\\)(?:\\\\)*\\$/.test(line)) {
                throw publicError('Simplify escaped keys or continued lines in server.properties before editing.');
            }
            return !Object.hasOwn(overrides, key);
        });
        for (const [key, value] of Object.entries(overrides)) retained.push(`${key}=${value}`);
        await atomicFile(path, `${retained.join('\n').trim()}\n`);
    }

    async action({ id, action, ...payload }) {
        await this.#ready();
        const instance = this.#get(id);
        return this.#serialize(instance, async () => {
            switch (action) {
                case 'accept':
                    await atomicFile(join(instance.directory, 'eula.txt'), 'eula=true\n');
                    await this.#updateRecord(instance, { accepted: true });
                    break;
                case 'start': await this.#start(instance); break;
                case 'stop': await this.#stop(instance); break;
                case 'restart':
                    await this.#stop(instance);
                    await this.#start(instance);
                    break;
                case 'command': this.#command(instance, payload.command); break;
                case 'player': this.#player(instance, payload); break;
                case 'radar': return this.#radar(instance, payload.username);
                case 'backup': return this.#backup(instance, true);
                case 'restore': await this.#restore(instance, payload.backupId); break;
                case 'readProperties': return { values: await this.#readProperties(instance) };
                case 'properties': await this.#properties(instance, payload.values); break;
                case 'modrinthPlan':
                    if (instance.child || instance.status !== 'stopped') throw publicError('Stop the server before planning an install.', 409);
                    return this.#modrinth.plan(instance.record, payload.project);
                case 'modrinthInstall':
                    if (instance.child || instance.status !== 'stopped') throw publicError('Stop the server before installing an add-on.', 409);
                    return this.#modrinth.install(instance.record, instance.directory, payload.planId);
                default: throw publicError('Unknown server action.');
            }
            return { ok: true };
        });
    }

    async #updateRecord(instance, changes) {
        const record = { ...instance.record, ...changes };
        await atomicFile(join(instance.directory, 'dashboard.json'), JSON.stringify(record));
        instance.record = record;
        this.#stateChanged();
    }

    async #properties(instance, values) {
        if (instance.child || instance.status === 'needs-attention') throw publicError('Stop the server before editing its properties.', 409);
        if (!values || typeof values !== 'object' || Array.isArray(values)) throw publicError('Enter server settings to save.');
        const { ramMiB, ...settings } = values;
        for (const [key, value] of Object.entries(settings)) {
            if (!Object.hasOwn(properties, key) || !properties[key](value)) throw publicError('A server property has an unsupported value.');
        }
        const updatedRam = ramMiB === undefined ? instance.record.ramMiB : this.#ram(ramMiB);
        await this.#writeProperties(instance.record, instance.directory, settings);
        if (updatedRam !== instance.record.ramMiB) await this.#updateRecord(instance, { ramMiB: updatedRam });
    }

    async #readProperties(instance) {
        const path = join(instance.directory, 'server.properties');
        if (!(await lstat(path)).isFile()) throw publicError('server.properties must be a regular managed file.');
        const text = await readFile(path, 'utf8');
        const values = { ramMiB: instance.record.ramMiB };
        for (const line of text.split(/\r?\n/)) {
            const [, key, raw] = /^\s*([a-z-]+)\s*[:=](.*)$/.exec(line) ?? [];
            if (!Object.hasOwn(properties, key)) continue;
            const value = [raw, raw === 'true' ? true : raw === 'false' ? false : Number(raw)]
                .find((candidate) => properties[key](candidate));
            if (value !== undefined) values[key] = value;
        }
        return values;
    }

    #assertRoom(instance) {
        const requested = this.#ram(instance.record.ramMiB);
        const running = [...this.#instances.values()].filter((other) => other.child || other.status === 'starting');
        const inUse = running.reduce((sum, other) => sum + other.record.ramMiB + processOverhead, 0);
        const available = Math.min(freemem(), process.availableMemory());
        if (requested + inUse > this.maxRamMiB || requested + processOverhead > available / mib) {
            throw publicError('Free memory or stop another server, then try starting this instance.', 409);
        }
    }

    async #start(instance, recovery = false) {
        if (this.#closing) return;
        if (instance.child || instance.status === 'starting' || instance.status === 'needs-attention') {
            throw publicError('This server is busy, or its earlier process needs attention.', 409);
        }
        if (!instance.record.accepted) throw publicError('Read and accept the Minecraft EULA before starting the server.', 409);
        this.#clearRetry(instance);
        if (!recovery) instance.crashes = [];
        this.#assertRoom(instance);
        instance.status = 'starting';
        this.#stateChanged();
        try {
            await this.#launch(instance);
        } catch (error) {
            if (!instance.child) instance.status = 'stopped';
            this.#stateChanged();
            throw error;
        }
    }

    async #launch(instance) {
        const java = this.#config.java ?? {};
        const artifact = this.#artifact(instance.record);
        if (artifact.build !== instance.record.build) {
            throw publicError('The staged build has changed. Supply the original pinned build for this server.');
        }
        await this.#modrinth.assertSettled(instance.directory, instance.record.type);
        await verifyFile(java.path, java.sha256);
        const record = instance.record;
        let args = [`-Xmx${record.ramMiB}M`, '-Xms256M'];
        if (record.type === 'neoforge') {
            await this.#neoManifest(artifact, instance.directory);
            args.push(`@${artifact.argsFile}`, 'nogui');
        } else {
            await verifyFile(join(instance.directory, 'server.jar'), artifact.sha256);
            args.push('-jar', 'server.jar', record.type === 'paper' ? '--nogui' : 'nogui');
        }
        await this.#writeProperties(record, instance.directory, {});
        await atomicFile(join(instance.directory, 'eula.txt'), 'eula=true\n');
        const generation = ++instance.generation;
        instance.stopRequested = false;
        instance.players = null;
        instance.tps = null;
        instance.memoryMiB = null;
        const child = spawn(java.path, args, {
            cwd: instance.directory, env: safeJavaEnvironment(), stdio: ['pipe', 'pipe', 'pipe'],
            shell: false, windowsHide: true,
        });
        instance.child = child;
        child.stdin.on('error', () => {});
        this.#readOutput(instance, child.stdout, 'info', generation);
        this.#readOutput(instance, child.stderr, 'error', generation);
        const onSpawn = new Promise((resolveSpawn, rejectSpawn) => {
            child.once('spawn', resolveSpawn);
            child.once('error', rejectSpawn);
        });
        instance.exit = new Promise((finish) => {
            child.once('close', (code, signal) => {
                finish({ code, signal });
                queueMicrotask(() => void this.#serialize(instance, () => this.#exited(instance, code, signal, generation)).catch(() => {
                    this.#notice(`${instance.record.name}: process cleanup failed. Check the host and dashboard storage.`);
                }));
            });
        });
        try {
            await onSpawn;
            await atomicFile(join(instance.directory, 'process.json'), JSON.stringify({ pid: child.pid }));
        } catch {
            instance.stopRequested = true;
            child.kill();
            throw publicError('Could not start the verified Java process or record its state. Check the Java path and dashboard storage.', 503);
        }
    }

    #readOutput(instance, stream, level, generation) {
        stream.setEncoding('utf8');
        let text = '';
        let clipped = false;
        stream.on('data', (chunk) => {
            const lines = chunk.split('\n');
            for (let index = 0; index < lines.length; index++) {
                const next = lines[index];
                if (!clipped) {
                    const remaining = 4000 - text.length;
                    text += next.slice(0, remaining);
                    clipped = next.length >= remaining;
                }
                if (index === lines.length - 1) continue;
                this.#processLine(instance, text, level, generation);
                text = '';
                clipped = false;
            }
        });
        stream.on('end', () => {
            if (text) this.#processLine(instance, text, level, generation);
        });
    }

    #processLine(instance, raw, level, generation) {
        if (generation !== instance.generation) return;
        const text = stripVTControlCharacters(raw).replace(/[\p{Cc}]/gu, '').replaceAll(/§[0-9a-fk-or]/gi, '')
            .replace(/^(?:>\s*)+(?=\[\d{2}:\d{2}:\d{2}(?:\s|\]))/, '');
        if (text) this.#log(instance, text, level);
        if (instance.status === 'starting' && /(?:\[Server thread\/INFO\].*|^\[[\d:]+ INFO\]: )Done \([0-9.]+s\)!/.test(text)) {
            instance.status = 'running';
            this.#stateChanged();
            instance.polls = setInterval(() => this.#pollStats(instance), 30_000);
            instance.polls.unref();
            this.#pollStats(instance);
        }
        const players = /\bThere are (\d+) of a max(?:imum)? of (\d+) players online/i.exec(text);
        const tps = /TPS from last 1m, 5m, 15m:\s*\*?([\d.]+)/i.exec(text);
        if (players) instance.players = Number(players[1]);
        if (tps) instance.tps = Math.min(20, Number(tps[1]));
        if (players || tps) this.#stateChanged();
        for (const monitor of instance.monitors) monitor(text);
    }

    #pollStats(instance) {
        if (instance.status !== 'running' || !instance.child?.stdin.writable) return;
        const child = instance.child;
        void residentMemory(child.pid).then((memoryMiB) => {
            if (instance.child !== child || instance.status !== 'running' || memoryMiB === instance.memoryMiB) return;
            instance.memoryMiB = memoryMiB;
            this.#stateChanged();
        });
        instance.child.stdin.write('list\n');
        if (instance.record.type === 'paper') instance.child.stdin.write('tps\n');
    }

    #send(instance, line) {
        if (!instance.child?.stdin.writable || instance.child.exitCode !== null || instance.child.signalCode !== null) {
            throw publicError('Start the Minecraft server before sending a command.', 409);
        }
        if (instance.child.stdin.writableLength > 16_384) throw publicError('The server command queue is busy. Try again shortly.', 429);
        instance.child.stdin.write(`${line}\n`);
    }

    #command(instance, command) {
        if (instance.status !== 'running') throw publicError('Wait for the Minecraft server to finish starting.', 409);
        if (typeof command !== 'string' || !command.trim() || command.length > 512 || /\p{Cc}/u.test(command)) {
            throw publicError('Enter a single Minecraft console command under 512 characters.');
        }
        const line = command.trim().replace(/^\//, '');
        if (/^(?:minecraft:)?stop(?:\s|$)/i.test(line)) {
            this.#send(instance, line);
            instance.stopRequested = true;
            instance.status = 'stopping';
            this.#stateChanged();
            return;
        }
        this.#send(instance, line);
    }

    #player(instance, { operation, username }) {
        if (!Object.hasOwn(playerCommands, operation) || typeof username !== 'string' || !/^\w{3,16}$/.test(username)) {
            throw publicError('Choose a supported player action and an exact Minecraft username.');
        }
        this.#command(instance, `${playerCommands[operation]} ${username}`);
    }

    #clearRetry(instance) {
        if (instance.restartTimer) clearTimeout(instance.restartTimer);
        instance.restartTimer = null;
    }

    async #stop(instance) {
        if (instance.status === 'needs-attention') throw publicError('Check the unmanaged JVM on the host before starting or stopping this server.', 409);
        this.#clearRetry(instance);
        if (!instance.child) {
            instance.status = 'stopped';
            this.#stateChanged();
            return;
        }
        instance.stopRequested = true;
        instance.status = 'stopping';
        this.#stateChanged();
        if (instance.child.stdin.writable && instance.child.exitCode === null) instance.child.stdin.write('stop\n');
        const outcome = await this.#waitForExit(instance.exit, 30_000);
        if (!outcome) {
            this.#notice(`${instance.record.name}: graceful stop timed out. Check the Minecraft console and the host JVM.`);
            throw publicError('The server did not stop cleanly. Check its console before trying again.', 409);
        }
        await this.#exited(instance, outcome.code, outcome.signal, instance.generation);
    }

    async #waitForExit(exit, milliseconds) {
        const controller = new AbortController();
        try {
            return await Promise.race([exit, delay(milliseconds, null, { signal: controller.signal, ref: false })]);
        } finally {
            controller.abort();
        }
    }

    async #exited(instance, code, signal, generation) {
        if (generation !== instance.generation || !instance.child) return;
        instance.child = null;
        clearInterval(instance.polls);
        instance.polls = null;
        instance.players = null;
        instance.tps = null;
        instance.memoryMiB = null;
        await rm(join(instance.directory, 'process.json'), { force: true });
        if (this.#closing || instance.stopRequested) {
            instance.status = 'stopped';
            this.#log(instance, 'Minecraft server stopped.');
            this.#stateChanged();
            return;
        }
        const now = Date.now();
        instance.crashes = instance.crashes.filter((time) => now - time < crashWindow);
        instance.crashes.push(now);
        this.#log(instance, `Minecraft exited unexpectedly (${signal ?? code ?? 'unknown'}).`, 'error');
        if (instance.crashes.length >= 3) {
            instance.status = 'crashed';
            this.#notice(`${instance.record.name}: three crashes in ten minutes. Review the end of the console log before restarting.`);
        } else {
            instance.status = 'restarting';
            const seconds = 2 ** instance.crashes.length;
            this.#notice(`${instance.record.name}: unexpected exit. Retrying in ${seconds} seconds. See the console for details.`);
            instance.restartTimer = setTimeout(() => {
                void this.#serialize(instance, () => this.#start(instance, true)).catch(() => {
                    instance.status = 'crashed';
                    this.#notice(`${instance.record.name}: automatic restart failed. See host configuration and the console before retrying.`);
                });
            }, seconds * 1000);
            instance.restartTimer.unref();
        }
        this.#stateChanged();
    }

    console(id) { return [...this.#get(id).lines]; }

    async #radar(instance, username) {
        if (typeof username !== 'string' || !/^[a-z0-9_]{3,16}$/i.test(username)) {
            throw publicError('Enter the exact Minecraft username of the player at the center of the radar.');
        }
        if (instance.status !== 'running') throw publicError('Start the server before scanning.', 409);
        const radius = 32;
        const limit = 32;
        const collect = async (command, kind) => {
            const results = [];
            const monitor = (line) => {
                const match = /^(?:\[[^\]]+\] )?\[[^\]]+\]: (.{1,120}) has the following entity data: \[([^\]]+)\]$/.exec(line);
                if (!match || results.length >= limit) return;
                const parts = match[2].split(', ');
                if (parts.length !== 3 || !parts.every(part => /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?d$/i.test(part))) return;
                const [x, y, z] = parts.map(part => Number(part.slice(0, -1)));
                if ([x, y, z].every(Number.isFinite)) results.push({ name: match[1], kind, x, y, z });
            };
            instance.monitors.push(monitor);
            try {
                await this.#saveCommand(instance, `${command}\nminecraft:time query gametime`, /^(?:\[[^\]]+\] )?\[[^\]]+\]: The time is \d+$/, 'radar scan');
                return results;
            } finally {
                instance.monitors = instance.monitors.filter(check => check !== monitor);
            }
        };
        const origins = await collect(`minecraft:data get entity ${username} Pos`, 'player');
        const origin = origins.find(entry => /^[a-z0-9_]{3,16}$/i.test(entry.name) && entry.name.toLowerCase() === username.toLowerCase());
        if (!origin) throw publicError('The radar player must be connected to this server.', 404);
        const players = await collect(`minecraft:execute at ${username} as @a[name=!${origin.name},distance=..${radius},sort=nearest,limit=${limit}] run minecraft:data get entity @s Pos`, 'player');
        const entities = await collect(`minecraft:execute at ${username} as @e[type=!minecraft:player,distance=..${radius},sort=nearest,limit=${limit}] run minecraft:data get entity @s Pos`, 'entity');
        return { origin, radius, limit, entries: [...players, ...entities] };
    }

    async #saveCommand(instance, command, pattern, operation = 'save step') {
        const child = instance.child;
        let monitor;
        let timeout;
        let interrupted;
        try {
            return await new Promise((resolveSave, reject) => {
                monitor = (text) => { if (pattern.test(text)) resolveSave(text); };
                interrupted = () => reject(publicError(`Minecraft stopped during the ${operation}.`, 409));
                instance.monitors.push(monitor);
                timeout = setTimeout(() => reject(publicError(`Minecraft did not confirm the ${operation}. Verify the server console.`, 409)), 15_000);
                child.once('close', interrupted);
                this.#send(instance, command);
            });
        } finally {
            clearTimeout(timeout);
            child.off('close', interrupted);
            instance.monitors = instance.monitors.filter((check) => check !== monitor);
        }
    }

    async #backup(instance, manual) {
        if (instance.status === 'needs-attention' || instance.child && instance.status !== 'running') {
            throw publicError('Wait for the server to finish starting or stopping before backing up.', 409);
        }
        const worlds = join(instance.directory, 'worlds');
        if (instance.child === null && !manual) return null;
        if (!(await this.#hasDiskSpace())) throw publicError('Free disk space before starting a backup.', 409);
        const stage = join(this.#backupRoot, `.stage-${randomUUID()}`);
        let paused = false;
        try {
            if (instance.child) {
                paused = true;
                const reply = await this.#saveCommand(instance, 'save-off',
                    /\]: (?:Automatic saving is now disabled|Saving is already turned off)\.?$/i);
                paused = !reply.includes('already turned off');
                await this.#saveCommand(instance, 'save-all flush', /\]: Saved the game\.?$/i);
            }
            const files = await checkedTree(worlds).catch((error) => {
                if (error.code === 'ENOENT') throw publicError('This server has no generated world to back up.', 409);
                throw error;
            });
            if (!files.some((path) => path.endsWith('level.dat'))) throw publicError('The managed world has no level data yet.', 409);
            await mkdir(stage, { mode: 0o700 });
            await cp(worlds, join(stage, 'worlds'), {
                recursive: true, force: false, errorOnExist: true, filter: (path) => !path.endsWith('session.lock'),
            });
            await checkedTree(join(stage, 'worlds'));
            const snapshot = { id: randomUUID(), serverId: instance.record.id, created: new Date().toISOString() };
            await writeFile(join(stage, 'snapshot.json'), JSON.stringify(snapshot), { mode: 0o600 });
            await rename(stage, join(this.#backupRoot, snapshot.id));
            this.#snapshots.set(snapshot.id, snapshot);
            this.#stateChanged();
            return snapshot;
        } finally {
            if (paused && instance.child?.stdin.writable) {
                instance.child.stdin.write('save-on\n');
            }
            await rm(stage, { recursive: true, force: true });
        }
    }

    async #restore(instance, backupId) {
        const snapshot = this.#snapshots.get(backupId);
        if (snapshot?.serverId !== instance.record.id) throw publicError('That backup does not belong to this server.', 404);
        if (instance.child || instance.status === 'needs-attention') throw publicError('Stop the server before restoring its world.', 409);
        this.#clearRetry(instance);
        const saved = join(this.#backupRoot, snapshot.id, 'worlds');
        const stage = join(instance.directory, `restore-stage-${randomUUID()}`);
        const old = join(instance.directory, `worlds-recovery-${randomUUID()}`);
        const current = join(instance.directory, 'worlds');
        await checkedTree(saved);
        try {
            await cp(saved, stage, { recursive: true, force: false, errorOnExist: true });
            let moved = false;
            try {
                await rename(current, old);
                moved = true;
            } catch (error) {
                if (error.code !== 'ENOENT') throw error;
            }
            try {
                await rename(stage, current);
            } catch (error) {
                if (moved) await rename(old, current);
                throw error;
            }
            instance.status = 'stopped';
            this.#stateChanged();
        } finally {
            await rm(stage, { recursive: true, force: true });
        }
    }

    async #scheduledTasks() {
        if (this.#closing || !(await this.#initialized)) return;
        if (!(await this.#hasDiskSpace())) return;
        for (const instance of this.#instances.values()) {
            if (instance.status !== 'running') continue;
            await this.#serialize(instance, () => this.#backup(instance, false)).catch(() => {
                this.#notice(`${instance.record.name}: scheduled backup failed. See the console and check disk space.`);
            });
        }
    }

    async #hasDiskSpace() {
        try {
            const disk = await statfs(this.#data);
            if (disk.bavail * disk.bsize < 1024 * mib) {
                this.#notice('Backup storage has less than 1 GiB free. Free disk space before the next backup.');
                return false;
            }
            return true;
        } catch {
            this.#notice('Could not check free disk space for backups. Check data folder permissions on the host.');
            return false;
        }
    }

    async close() {
        this.#closing = true;
        clearInterval(this.#schedule);
        clearInterval(this.#diskCheck);
        await this.#initialized;
        await this.#creation;
        await Promise.allSettled([...this.#instances.values()].map((instance) => {
            this.#clearRetry(instance);
            return this.#serialize(instance, () => this.#stop(instance));
        }));
    }
}
