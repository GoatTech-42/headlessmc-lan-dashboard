import { argon2, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { isIPv4 } from 'node:net';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { qrcode } from 'qrcode-generator';
import { Accounts } from './account.mjs';
import { Game } from './game.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, 'public');
const argon = promisify(argon2);
const bundledLaunchers = {
  'win32:x64': '2fd8cbc407c70fc32c4737affbda7578806d83a82e27b1e35da5792aabc3dbb7',
  'linux:x64': '1f262b3e2f35569e437635bb958ab766da70e4619530b46f23cbc69dea85c318',
  'linux:arm64': '7e83c6555a072820592f312476a45a35369391df0e63092fc6b5a41f8d06fecf',
  'darwin:x64': '43303c41536997d0d718c81028b2c2220bc39a15e2d3de27e12d6d9c3eb3b323',
  'darwin:arm64': '419cc239a4313b7f8751206f1046e266f61e6b1bfb8bd195e972e710dd5ff377'
};

function problem(status, message) {
  return Object.assign(new Error(message), { status });
}

function numberForIp(ip) {
  return ip.split('.').reduce((value, part) => (value * 256 + Number(part)), 0);
}

function subnet(cidr) {
  const [ip, width, extra] = String(cidr).split('/');
  const bits = Number(width);
  if (extra || !isIPv4(ip) || !/^\d{1,2}$/.test(width) || bits < 8 || bits > 32) {
    throw new Error('Set lanCidr to an IPv4 subnet such as 192.168.1.0/24.');
  }
  const size = 2 ** (32 - bits);
  const start = Math.floor(numberForIp(ip) / size) * size;
  return [start, start + size - 1];
}

const privateSubnets = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'].map(subnet);
const within = (ip, [first, last]) => isIPv4(ip) && numberForIp(ip) >= first && numberForIp(ip) <= last;

export function validateConfig(config) {
  if (!isIPv4(config.bind) || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
    throw new Error('Set bind to a specific IPv4 address and port to a number from 1 to 65535.');
  }
  const loopback = config.bind === '127.0.0.1';
  const range = subnet(loopback ? '127.0.0.1/32' : config.lanCidr);
  if (!loopback && (!privateSubnets.some(([first, last]) => range[0] >= first && range[1] <= last) || !within(config.bind, range))) {
    throw new Error('Bind the dashboard to a private LAN IPv4 address inside lanCidr.');
  }
  if (!loopback && !config.tls && config.allowLanHttp !== true) {
    throw new Error('Configure tls for LAN access or explicitly enable allowLanHttp.');
  }
  const gameIp = config.lanAddress ?? config.bind;
  if (gameIp !== '127.0.0.1' && (!within(gameIp, range) || !privateSubnets.some(network => within(gameIp, network)))) {
    throw new Error('Set lanAddress to 127.0.0.1 or an IPv4 address inside the configured LAN subnet.');
  }
  return { ...config, lanAddress: gameIp, range };
}

function derive(password, salt) {
  return argon('argon2id', { message: password, nonce: salt, parallelism: 1, tagLength: 32, memory: 32768, passes: 3 });
}

async function secureDirectory(directory, setup) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(directory)).toLowerCase() !== directory.toLowerCase()) {
    throw new Error('Use a real directory for dashboard data, with no links in its path.');
  }
  const marker = join(directory, 'dashboard-layout.json');
  const entries = await readdir(directory);
  const fresh = !entries.length && setup;
  if (!fresh && !entries.includes('dashboard-layout.json')) {
    throw new Error('Run npm run init with a new, empty dashboard data directory.');
  }
  const protectedFiles = [marker, join(directory, 'dashboard-password.json')];
  for (const file of protectedFiles) {
    const child = await lstat(file).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
    if (!child) continue;
    if (!child.isFile() || child.isSymbolicLink() || (process.platform !== 'win32' && (child.uid !== process.getuid() || (child.mode & 0o077)))) {
      throw new Error('Dashboard password and setup files must be private files owned by the current service account.');
    }
  }
  if (process.platform !== 'win32') {
    if (info.uid !== process.getuid() || (info.mode & 0o077) !== 0) {
      throw new Error('The data directory must be owned by the dashboard user and have mode 0700.');
    }
  } else {
    windowsPermissions(directory, fresh);
  }
  if (fresh) await writeFile(marker, '{"version":1}\n', { mode: 0o600, flag: 'wx' });
  else if (JSON.parse(await readFile(marker, 'utf8')).version !== 1) throw new Error('Dashboard data layout is unsupported.');
}

function windowsPermissions(directory, fresh) {
  const windows = process.env.SystemRoot ?? 'C:\\Windows';
  const system = join(windows, 'System32');
  const identity = execFileSync(join(system, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { windowsHide: true, encoding: 'utf8' });
  const sid = identity.match(/\bS-1-[\d-]+\b/)?.[0];
  if (!sid) throw new Error('Could not identify the Windows dashboard account.');
  const script = String.raw`
    $ErrorActionPreference = 'Stop'
    $directory = $env:HMC_DASHBOARD_ACL_DIRECTORY
    $sid = [System.Security.Principal.SecurityIdentifier]::new($env:HMC_DASHBOARD_ACL_SID)
    $system = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    $acl = [System.IO.Directory]::GetAccessControl($directory)
    if ($env:HMC_DASHBOARD_ACL_INIT -eq 'yes') {
      $acl.SetAccessRuleProtection($true, $false)
      foreach ($rule in @($acl.Access)) { $acl.RemoveAccessRuleSpecific($rule) }
      foreach ($identity in @($sid, $system)) {
        $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($identity, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
        $acl.SetAccessRule($rule)
      }
      [System.IO.Directory]::SetAccessControl($directory, $acl)
    }
    $saved = [System.IO.Directory]::GetAccessControl($directory)
    $explicit = $saved.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
    if (!$saved.AreAccessRulesProtected -or @($explicit | Where-Object { $_.IdentityReference -ne $sid -and $_.IdentityReference -ne $system }).Count -gt 0) {
      throw 'The data ACL could not be verified.'
    }
    foreach ($name in @('dashboard-layout.json', 'dashboard-password.json')) {
      $path = [System.IO.Path]::Combine($directory, $name)
      if ([System.IO.File]::Exists($path)) {
        $child = [System.IO.File]::GetAccessControl($path)
        $rules = $child.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
        if (@($rules | Where-Object { $_.IdentityReference -ne $sid -and $_.IdentityReference -ne $system }).Count -gt 0) {
          throw 'A dashboard credential file has unexpected permissions.'
        }
      }
    }
  `;
  try {
    execFileSync(join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
        windowsHide: true, stdio: 'ignore',
        env: { ...process.env, HMC_DASHBOARD_ACL_DIRECTORY: directory, HMC_DASHBOARD_ACL_SID: sid, HMC_DASHBOARD_ACL_INIT: fresh ? 'yes' : 'no' }
      });
  } catch {
    throw new Error('Windows could not secure the dashboard data directory. Use a new directory on NTFS owned by the Windows account that will run the dashboard.');
  }
}

async function promptPassword() {
  const preset = process.env.HEADLESS_DASHBOARD_INIT_PASSWORD;
  if (preset !== undefined) {
    if (!preset || /[\r\n]/.test(preset) || Buffer.byteLength(preset) > 256) {
      throw new Error('Use a single-line password of at most 256 UTF-8 bytes.');
    }
    return preset;
  }
  if (!process.stdin.isTTY) throw new Error('First-run setup requires an interactive host terminal.');
  let muted = false;
  const output = new Writable({ write(chunk, _, done) { if (!muted) process.stdout.write(chunk); done(); } });
  output.isTTY = true;
  const terminal = createInterface({ input: process.stdin, output, terminal: true });
  const secret = async label => {
    process.stdout.write(label);
    muted = true;
    try { return await terminal.question(''); }
    finally { muted = false; process.stdout.write('\n'); }
  };
  try {
    const password = await secret('Set a dashboard password of at least 12 characters: ');
    if (password.length < 12 || Buffer.byteLength(password) > 256) throw new Error('Use 12–256 characters and at most 256 UTF-8 bytes.');
    if (password !== await secret('Confirm dashboard password: ')) throw new Error('Passwords did not match. Run setup again.');
    return password;
  } finally { terminal.close(); }
}

export async function createCredential(file, password) {
  const salt = randomBytes(16);
  const hash = await derive(password, salt);
  await writeFile(file, JSON.stringify({ salt: salt.toString('hex'), hash: hash.toString('hex') }), { mode: 0o600, flag: 'wx' });
}

function json(response, status, value, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  response.end(JSON.stringify(value));
}

async function body(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw problem(415, 'Send a JSON request.');
  if (Number(request.headers['content-length']) > 8192) throw problem(413, 'The request is too large.');
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 8192) throw problem(413, 'The request is too large.');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw problem(400, 'Send a valid JSON object.'); }
}

export async function createDashboard({ config: settings, dataDir, credential, game: fixtureGame, accounts: fixtureAccounts, now = Date.now, idleMs = 30 * 60_000 }) {
  const config = validateConfig(settings);
  const secure = Boolean(config.tls);
  const defaultPort = config.port === (secure ? 443 : 80);
  const authority = `${config.bind}${defaultPort ? '' : `:${config.port}`}`;
  const authorities = new Set([authority]);
  if (config.bind === '127.0.0.1') authorities.add(`localhost${defaultPort ? '' : `:${config.port}`}`);
  const origin = `${secure ? 'https' : 'http'}://${authority}`;
  const socketScheme = secure ? 'wss' : 'ws';
  const cookieName = secure ? '__Host-hmc_session' : 'hmc_session';
  const cookie = (token, expire = false) => `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}${expire ? '; Max-Age=0' : ''}`;
  const sessions = new Map();
  const attempts = new Map();
  const peers = new Map();
  let passwordChecks = 0;
  let shutdown = false;
  const ws = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false, maxPendingAutoPongs: 4 });

  function send(event) {
    const message = JSON.stringify(event);
    for (const [client, session] of peers) {
      if (session.until <= now() || !sessions.has(session.key)) client.close(4001, 'Sign in again');
      else if (client.bufferedAmount > 262144) client.terminate();
      else if (client.readyState === 1) client.send(message);
    }
  }

  const changed = () => send({ type: 'state' });
  const game = config.clientWorkspace === false ? (fixtureGame ?? new Game({ config, dataDir, emit: send, stateChanged: changed })) : null;
  const accounts = fixtureAccounts ?? new Accounts({ config, dataDir, changed, verifyLauncher: async () => {
    const expected = bundledLaunchers[`${process.platform}:${process.arch}`];
    if (!expected || config.launcher?.sha256 !== expected) throw problem(409, 'Configure the published HeadlessMC RC9 native launcher and matching SHA-256.');
    const path = await realpath(config.launcher.path);
    if (!(await lstat(path)).isFile()) throw problem(409, 'The configured HeadlessMC launcher is missing.');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    if (hash.digest('hex') !== expected) throw problem(409, 'The HeadlessMC checksum did not match. Verify the official RC9 asset.');
    return path;
  } });

  function revoke(session) {
    if (!session || !sessions.delete(session.key)) return;
    void Promise.resolve().then(() => accounts.releaseInputs?.(session.id)).catch(() => console.error('A client input release failed.'));
  }

  function sessionFor(request) {
    const raw = request.headers.cookie?.split(';').map(value => value.trim()).filter(value => value.startsWith(`${cookieName}=`));
    if (raw?.length !== 1) return;
    const token = raw[0].slice(cookieName.length + 1);
    if (!/^[a-f0-9]{64}$/.test(token)) return;
    const key = createHash('sha256').update(token).digest('hex');
    const session = sessions.get(key);
    if (session?.until > now()) return session;
    revoke(session);
  }

  function requestAuthority(request) {
    const host = request.headers.host;
    if (request.headersDistinct.host?.length !== 1 || !authorities.has(host)) return;
    if (!within(request.socket.remoteAddress ?? '', config.range)) return;
    return `${secure ? 'https' : 'http'}://${host}`;
  }

  function allowOrigin(request, expected, requireOrigin) {
    const count = request.headersDistinct.origin?.length ?? 0;
    return count === 0 ? !requireOrigin : count === 1 && request.headers.origin === expected;
  }

  async function signIn(request, response) {
    const address = request.socket.remoteAddress;
    if (!attempts.has(address) && attempts.size >= 1024) throw problem(429, 'Too many sign-in requests. Wait one minute and try again.');
    const old = attempts.get(address);
    const entry = old?.until > now() ? old : { count: 0, until: now() + 60_000 };
    if (entry.count >= 6 || passwordChecks >= 2) throw problem(429, 'Too many sign-in attempts. Wait one minute and try again.');
    entry.count += 1;
    attempts.set(address, entry);
    const { password } = await body(request);
    if (typeof password !== 'string' || Buffer.byteLength(password) > 256) throw problem(401, 'Enter your dashboard password.');
    if (passwordChecks >= 2) throw problem(429, 'Too many sign-in attempts. Wait one minute and try again.');
    passwordChecks++;
    let hash;
    try { hash = await derive(password, Buffer.from(credential.salt, 'hex')); }
    finally { passwordChecks--; }
    if (!timingSafeEqual(hash, Buffer.from(credential.hash, 'hex'))) throw problem(401, 'Password did not match. Try again.');
    const previous = sessionFor(request);
    revoke(previous);
    if (sessions.size >= 128) throw problem(429, 'Too many active sessions. Sign out in another browser and try again.');
    attempts.delete(address);
    const token = randomBytes(32).toString('hex');
    const key = createHash('sha256').update(token).digest('hex');
    sessions.set(key, { key, id: randomBytes(16).toString('hex'), until: now() + idleMs });
    json(response, 200, { ok: true }, { 'set-cookie': cookie(token) });
  }

  const types = { html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', svg: 'image/svg+xml', woff2: 'font/woff2', png: 'image/png' };

  async function route(request, response) {
    const expected = requestAuthority(request);
    const post = request.method === 'POST';
    if (!expected || !allowOrigin(request, expected, post)) throw problem(403, 'Open the dashboard using its configured LAN address.');
    if (!request.url.startsWith('/') || request.url.startsWith('//') || request.url.includes('\\')) throw problem(400, 'Use a dashboard URL.');
    const url = new URL(request.url, expected);
    if (request.method === 'GET' && !url.pathname.startsWith('/api/')) {
      const item = url.pathname === '/' ? (config.clientWorkspace === false ? 'index.html' : 'players.html') : url.pathname.slice(1);
      if (config.clientWorkspace !== false && item === 'index.html') throw problem(404, 'This page could not be found.');
      const match = /^(?:fonts\/)?[a-zA-Z0-9][a-zA-Z0-9-]*\.(html|css|js|svg|woff2|png)$/.exec(item);
      if (!match) throw problem(404, 'This page could not be found.');
      const data = await readFile(join(publicDir, item)).catch(() => null);
      if (!data) throw problem(404, 'This page could not be found.');
      response.writeHead(200, { 'content-type': types[match[1]] });
      return response.end(data);
    }
    if (post && url.pathname === '/api/login') return signIn(request, response);
    const session = sessionFor(request);
    if (!session) throw problem(401, 'Sign in to continue. Your unsent command stays in this tab.');
    if (request.method === 'GET' && url.pathname === '/api/state') {
      return json(response, 200, {
        servers: game?.servers ?? [], account: accounts.stateFor?.(session.id) ?? accounts.state,
        clients: accounts.clients, backups: game?.backups ?? [], alerts: game?.alerts ?? [],
        host: { maxRamMiB: game?.maxRamMiB, dashboardUrl: expected, name: hostname() }
      });
    }
    if (request.method === 'GET' && url.pathname === '/api/client-telemetry') {
      return json(response, 200, accounts.telemetry(url.searchParams.get('client')));
    }
    if (request.method === 'GET' && url.pathname === '/api/visitors') {
      return json(response, 200, accounts.visitorLog?.() ?? {
        generatedAt: now(), retentionMs: 7 * 24 * 60 * 60 * 1000,
        cutoff: now() - 7 * 24 * 60 * 60 * 1000, visitors: [], visits: [],
      });
    }
    if (config.clientWorkspace !== false && ['/api/console', '/api/server', '/api/servers'].includes(url.pathname)) {
      throw problem(404, 'Server administration is disabled in the client workspace.');
    }
    if (request.method === 'GET' && url.pathname === '/api/console') {
      return json(response, 200, { lines: await game.console(url.searchParams.get('server')) });
    }
    if (request.method === 'GET' && url.pathname === '/api/qr.svg') {
      const code = qrcode(0, 'M');
      code.addData(origin);
      code.make();
      response.writeHead(200, { 'content-type': types.svg });
      return response.end(code.createSvgTag(5, 20));
    }
    if (!post) throw problem(404, 'This dashboard action could not be found.');
    const input = await body(request);
    if (!sessions.has(session.key) || session.until <= now()) throw problem(401, 'Sign in before trying again.');
    session.until = now() + idleMs;
    switch (url.pathname) {
      case '/api/activity': return json(response, 200, { ok: true });
      case '/api/logout':
        if (input.everywhere === true) {
          for (const active of sessions.values()) revoke(active);
        } else revoke(session);
        send({ type: 'state' });
        return json(response, 200, { ok: true }, { 'set-cookie': cookie('', true) });
      case '/api/servers': return json(response, 201, (await game.create(input)) ?? { ok: true });
      case '/api/server': return json(response, 200, (await game.action(input)) ?? { ok: true });
      case '/api/account': return json(response, 200, (await accounts.action(input, session.id)) ?? { ok: true });
      case '/api/client': return json(response, 200, (await accounts.client(input)) ?? { ok: true });
      case '/api/client-input': return json(response, 200, (await accounts.input(input, session.id)) ?? { ok: true });
      default: throw problem(404, 'This dashboard action could not be found.');
    }
  }

  const listener = (request, response) => {
    response.setHeader('cache-control', 'no-store');
    response.setHeader('content-security-policy', `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' ${[...authorities].map(host => `${socketScheme}://${host}`).join(' ')}; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`);
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('referrer-policy', 'no-referrer');
    if (secure) response.setHeader('strict-transport-security', 'max-age=86400');
    route(request, response).catch(error => {
      if (response.headersSent || response.destroyed) return;
      const known = Number.isInteger(error.status) && error.status >= 400 && error.status < 600;
      json(response, known ? error.status : 500, { error: known ? error.message : 'The dashboard could not complete that request. Check the host configuration and try again.' });
      if (!known) console.error('Dashboard request failed.', error.code ?? error.name);
    });
  };
  const httpOptions = { maxHeaderSize: 8192, headersTimeout: 10_000, requestTimeout: 15_000 };
  const server = secure ? https({ ...httpOptions, cert: await readFile(config.tls.cert), key: await readFile(config.tls.key), minVersion: 'TLSv1.2' }, listener) : http(httpOptions, listener);

  server.on('upgrade', (request, socket, head) => {
    const expected = requestAuthority(request);
    const session = sessionFor(request);
    if (shutdown || !expected || request.url !== '/ws' || !allowOrigin(request, expected, true) || !session || peers.size >= 64) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    ws.handleUpgrade(request, socket, head, client => {
      peers.set(client, session);
      client.alive = true;
      client.on('pong', () => { client.alive = true; });
      client.on('message', () => client.close(1008, 'Read-only stream'));
      client.on('error', () => client.terminate());
      client.once('close', () => peers.delete(client));
    });
  });

  const cleanup = setInterval(() => {
    for (const session of sessions.values()) if (session.until <= now()) revoke(session);
    for (const [key, entry] of attempts) if (entry.until <= now()) attempts.delete(key);
    for (const [client, session] of peers) if (!sessions.has(session.key)) client.close(4001, 'Sign in again');
  }, 1_000).unref();
  const heartbeat = setInterval(() => {
    for (const client of peers.keys()) {
      if (!client.alive) client.terminate();
      else if (client.readyState === 1) { client.alive = false; client.ping(); }
    }
  }, 25_000).unref();

  return {
    server, origin,
    async start() {
      await Promise.resolve(accounts.initialize?.()).catch(() => console.error('HeadlessMC startup recovery requires attention.'));
      await new Promise((accept, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.bind, () => { server.off('error', reject); accept(); });
      });
      void Promise.resolve().then(() => accounts.startup()).catch(() => console.error('HeadlessMC startup refresh requires attention.'));
    },
    async close() {
      if (shutdown) return;
      shutdown = true;
      clearInterval(cleanup);
      clearInterval(heartbeat);
      for (const client of peers.keys()) client.terminate();
      ws.close();
      await Promise.all([new Promise(resolveClose => server.close(resolveClose)), game?.close(), accounts.close()]);
    }
  };
}

async function main() {
  const configPath = resolve(process.env.HEADLESS_DASHBOARD_CONFIG ?? join(here, 'dashboard.config.json'));
  const dataDir = resolve(process.env.HEADLESS_DASHBOARD_DATA ?? join(here, '.dashboard-data'));
  const credentialFile = join(dataDir, 'dashboard-password.json');
  const setup = process.argv[2] === 'init';
  await secureDirectory(dataDir, setup);
  if (setup) {
    if (await lstat(credentialFile).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))) throw new Error('A password is already configured.');
    await createCredential(credentialFile, await promptPassword());
    console.log('Dashboard password saved.');
    return;
  }
  const credential = JSON.parse(await readFile(credentialFile, 'utf8').catch(() => { throw new Error('Run npm run init on the host before starting.'); }));
  if (!/^[\da-f]{32}$/.test(credential.salt) || !/^[\da-f]{64}$/.test(credential.hash)) throw new Error('The dashboard password record is invalid.');
  const config = JSON.parse(await readFile(configPath, 'utf8').catch(() => { throw new Error('Copy dashboard.config.example.json to dashboard.config.json before starting.'); }));
  const lockPath = join(dataDir, 'dashboard.lock');
  const lock = await open(lockPath, 'wx', 0o600).catch(error => {
    if (error.code === 'EEXIST') throw new Error('This data directory is locked. Stop the other dashboard or check the stale lock on the host.');
    throw error;
  });
  const release = async () => { await lock.close(); await unlink(lockPath); };
  let app;
  try {
    await lock.writeFile(`${process.pid}\n`);
    app = await createDashboard({ config, dataDir, credential });
    await app.start();
  } catch (error) {
    await app?.close().catch(() => {});
    await release();
    throw error;
  }
  console.log(`HeadlessMC dashboard listening at ${app.origin}`);
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    app.close().then(release).catch(() => { process.exitCode = 1; });
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
