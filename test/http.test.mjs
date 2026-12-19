import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import { createCredential, createDashboard, validateConfig } from '../server.mjs';

async function freePort() {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

test('LAN configuration requires a private interface, subnet and intentional HTTP', () => {
  const config = { bind: '192.168.1.12', port: 8080, lanCidr: '192.168.1.0/24' };
  assert.throws(() => validateConfig(config), /Configure tls/);
  assert.throws(() => validateConfig({ ...config, bind: '0.0.0.0' }), /private LAN IPv4/);
  assert.throws(() => validateConfig({ ...config, lanCidr: '192.168.1.0/8' }), /private LAN IPv4/);
  assert.equal(validateConfig({ ...config, allowLanHttp: true }).lanAddress, config.bind);
});

test('authenticated HTTP and live stream use separate sessions and enforce revocation, idle expiry, and request origins', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hmc-dashboard-http-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const record = join(directory, 'credential.json');
  const password = 'example password used by the test';
  await createCredential(record, password);
  const raw = await readFile(record, 'utf8');
  assert.ok(!raw.includes(password));

  const port = await freePort();
  const bind = '127.0.0.1';
  let time = Date.now();
  const inputs = [];
  const releases = new Set();
  const accounts = {
    state: { status: 'Sign-in needed' }, clients: [], startup() {}, close() {},
    input(payload, sessionId) { inputs.push({ payload, sessionId }); },
    releaseInputs(sessionId) { releases.add(sessionId); },
    visitorLog() {
      const retentionMs = 7 * 24 * 60 * 60 * 1000;
      return { generatedAt: time, retentionMs, cutoff: time - retentionMs,
        visitors: [{ name: 'FixtureGuest', firstSeen: time - 5000, lastSeen: time - 1000,
          visitCount: 1, nearby: true, durationMs: 4000 }],
        visits: [{ clientId: 'controller-fixture', name: 'FixtureGuest',
          firstSeen: time - 5000, lastSeen: time - 1000, nearby: true }] };
    }
  };
  const game = { servers: [], backups: [], alerts: [], maxRamMiB: 4096, close() {}, console: () => [{ id: 1, text: 'Game ready' }] };
  const app = await createDashboard({ config: { bind, port, clientWorkspace: false }, dataDir: directory, credential: JSON.parse(raw), accounts, game, now: () => time, idleMs: 3000 });
  await app.start();
  t.after(() => app.close());

  const post = (path, value, cookie, origin = app.origin) => fetch(app.origin + path, {
    method: 'POST', headers: { 'content-type': 'application/json', origin, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(value)
  });
  const get = (path, cookie) => fetch(app.origin + path, { headers: cookie ? { cookie } : {} });
  const login = async () => {
    const response = await post('/api/login', { password });
    assert.equal(response.status, 200);
    const value = response.headers.get('set-cookie');
    assert.match(value, /HttpOnly; SameSite=Strict/);
    return value.split(';')[0];
  };

  assert.equal((await get('/api/state')).status, 401);
  assert.equal((await get('/api/visitors')).status, 401);
  assert.equal((await get('/')).status, 200);
  const wrongHost = await new Promise(resolve => {
    const connection = request(app.origin, { headers: { Host: 'unconfigured.example' } }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    connection.end();
  });
  assert.equal(wrongHost, 403);
  assert.equal((await post('/api/login', { password }, null, 'http://unconfigured.example')).status, 403);

  const first = await login();
  const second = await login();
  assert.notEqual(first, second);
  assert.equal((await get('/api/state', first)).status, 200);
  assert.equal((await get('/api/state', second)).status, 200);
  const visitors = await get('/api/visitors', first);
  assert.equal(visitors.status, 200);
  assert.deepEqual(await visitors.json(), accounts.visitorLog());
  const hold = { id: 'controller-fixture', action: 'press', control: 'left' };
  assert.equal((await post('/api/client-input', hold)).status, 401);
  assert.equal((await post('/api/client-input', hold, first, 'http://unconfigured.example')).status, 403);
  assert.equal((await post('/api/client-input', hold, first)).status, 200);
  assert.equal((await post('/api/client-input', { ...hold, control: 'right' }, second)).status, 200);
  const chat = { id: 'controller-fixture', action: 'command', command: 'Hello from the dashboard' };
  assert.equal((await post('/api/client-input', chat, first)).status, 200);
  assert.equal(inputs.length, 3);
  assert.deepEqual(inputs[2].payload, chat);
  assert.notEqual(inputs[0].sessionId, inputs[1].sessionId);
  const qr = await get('/api/qr.svg', second);
  assert.equal(qr.status, 200);
  assert.match(await qr.text(), /^<svg/);

  const streamUrl = app.origin.replace('http:', 'ws:') + '/ws';
  const rejected = new WebSocket(streamUrl, { origin: 'http://unconfigured.example', headers: { cookie: first } });
  const [err] = await once(rejected, 'error');
  assert.match(err.message, /403/);
  const stream = new WebSocket(streamUrl, { origin: app.origin, headers: { cookie: first } });
  await once(stream, 'open');

  time += 2999;
  assert.equal((await get('/api/state', first)).status, 200);
  assert.equal((await post('/api/activity', {}, second)).status, 200);
  const expired = once(stream, 'close');
  time += 2;
  assert.equal((await get('/api/state', first)).status, 401);
  assert.equal((await get('/api/state', second)).status, 200);
  assert.equal((await expired)[0], 4001);
  assert.ok(releases.has(inputs[0].sessionId));
  assert.ok(!releases.has(inputs[1].sessionId));

  const third = await login();
  const streamTwo = new WebSocket(streamUrl, { origin: app.origin, headers: { cookie: third } });
  await once(streamTwo, 'open');
  const signedOut = once(streamTwo, 'close');
  assert.equal((await post('/api/logout', { everywhere: true }, second)).status, 200);
  assert.equal((await signedOut)[0], 4001);
  assert.ok(releases.has(inputs[1].sessionId));
  assert.equal((await get('/api/state', third)).status, 401);
  assert.equal((await get('/api/state', second)).status, 401);

  for (let attempt = 0; attempt < 6; attempt++) {
    assert.equal((await post('/api/login', { password: 'wrong example' })).status, 401);
  }
  assert.equal((await post('/api/login', { password })).status, 429);
});
