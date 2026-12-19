import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Accounts } from '../account.mjs';

const execute = promisify(execFile);
const source = fileURLToPath(new URL('AuthFixture.cs', import.meta.url));

async function until(predicate, attempts = 150) {
  for (let index = 0; index < attempts; index++) {
    if (await predicate()) return;
    await delay(30);
  }
  assert.fail('Timed out waiting for the fixture state');
}

test('HeadlessMC adapter isolates account and controller sessions, bounds transient failures, and verifies client prerequisites', { timeout: 30_000 }, async (t) => {
  if (process.platform !== 'win32') return t.skip('The synthetic account launcher uses the Windows .NET Framework compiler.');
  const framework = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET');
  let compiler;
  for (const name of ['Framework64', 'Framework']) {
    const candidate = join(framework, name, 'v4.0.30319', 'csc.exe');
    if (await access(candidate).then(() => true, () => false)) {
      compiler = candidate;
      break;
    }
  }
  if (!compiler) return t.skip('The local .NET Framework C# compiler is unavailable.');

  const directory = await realpath(await mkdtemp(join(tmpdir(), 'headless-account-')));
  let accounts;
  t.after(async () => {
    try { await accounts?.close(); }
    finally { await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  });
  const launcher = join(directory, 'AuthFixture.exe');
  await execute(compiler, ['/nologo', '/target:exe', `/out:${launcher}`, source],
    { windowsHide: true, timeout: 10_000 });
  const java = join(directory, 'fixture-java', 'bin', 'java.exe');
  await mkdir(dirname(java), { recursive: true });
  await copyFile(launcher, java);
  const config = {
    launcher: { path: launcher },
    java: { path: java, sha256: '0'.repeat(64) },
    clientProfiles: ['plain-vanilla'],
    clientServer: '127.0.0.1:25565',
    playerName: 'FixturePlayer',
  };
  const data = join(directory, 'headless-client');
  accounts = new Accounts({ config, dataDir: directory, verifyLauncher: async () => launcher });
  await accounts.startup();
  await accounts.action({ action: 'login' }, 'session-a');
  assert.equal(accounts.state.busy, true);
  await until(() => accounts.stateFor('session-a').device);
  assert.deepEqual(accounts.stateFor('session-a').device, { url: 'https://www.microsoft.com/link', code: 'ABCD-1234' });
  assert.equal(accounts.stateFor('session-b').device, undefined);
  await assert.rejects(accounts.action({ action: 'login' }, 'session-b'), { status: 409, message: /in progress/ });
  await until(() => accounts.state.status === 'Ready' && !accounts.state.busy);
  assert.equal(accounts.state.username, 'FixturePlayer');
  assert.match(accounts.state.message, /your configured Minecraft player account/);
  assert.equal(accounts.stateFor('session-a').device, undefined);

  const modeFile = join(data, 'mode');
  const attemptFile = join(data, 'attempts');
  for (const mode of ['expired', 'revoked', 'network']) {
    await writeFile(modeFile, mode);
    await writeFile(attemptFile, '');
    await assert.rejects(accounts.action({ action: 'refresh' }), {
      status: 409,
      message: mode === 'network' ? /network/ : /rejected/,
    });
    assert.equal((await readFile(attemptFile, 'utf8')).length, mode === 'network' ? 3 : 1);
    assert.equal(accounts.state.status, mode === 'network' ? 'Refreshing' : 'Sign-in needed');
    assert.equal(accounts.state.busy, false);
  }
  await writeFile(modeFile, '');
  await accounts.action({ action: 'refresh' });
  assert.equal(accounts.state.status, 'Ready');
  assert.ok(Date.parse(accounts.state.lastRefresh));

  const client = await accounts.client({ action: 'create', name: 'Fixture', profile: 'plain-vanilla' });
  assert.throws(() => accounts.input({ id: client.id, action: 'command', command: '/help' }, 'session-a'), { status: 409, message: /Start an approved client/ });
  assert.throws(() => accounts.input({ action: 'command', command: '/help' }), { status: 401, message: /Sign in/ });
  await assert.rejects(accounts.client({ action: 'start', id: client.id }), { status: 409, message: /SHA-256/ });
  config.java.sha256 = createHash('sha256').update(await readFile(java)).digest('hex');
  const wrongVersion = join(data, 'wrong-version');
  await writeFile(wrongVersion, '');
  await assert.rejects(accounts.client({ action: 'start', id: client.id }), { status: 409, message: /profile edit/ });
  await rm(wrongVersion);
  await accounts.client({ action: 'start', id: client.id });
  await until(() => accounts.clients[0].status === 'Stopped');
  assert.equal(await readFile(join(data, 'launched'), 'utf8'), 'stock-headless-args');

  const captured = join(data, 'controller-inbox');
  await writeFile(captured, '');
  await writeFile(join(data, 'controller-fixture'), '');
  config.clientController = { profiles: ['plain-vanilla'], bindings: { attack: 'k', use: 'l' } };
  await accounts.client({ action: 'start', id: client.id });
  await until(() => accounts.clients[0].controller.ready);
  await until(() => accounts.clients[0].controller.nativeHold);
  assert.equal(accounts.telemetry(client.id).radar.entries[0].kind, 'player');
  const [encounter] = accounts.telemetry(client.id).detections;
  assert.equal(accounts.telemetry(client.id).detections.length, 1);
  assert.equal(encounter.name, 'FixtureGuest');
  assert.equal(encounter.nearby, true);
  assert.deepEqual(accounts.clients[0].controller.controls, ['forward', 'back', 'left', 'right', 'jump', 'attack', 'use']);
  const activeVisitors = accounts.visitorLog();
  assert.equal(activeVisitors.retentionMs, 7 * 24 * 60 * 60 * 1000);
  assert.equal(activeVisitors.visitors.length, 1);
  assert.equal(activeVisitors.visitors[0].name, 'FixtureGuest');
  assert.equal(activeVisitors.visitors[0].firstSeen, encounter.firstSeen);
  assert.equal(activeVisitors.visitors[0].visitCount, 1);
  assert.equal(activeVisitors.visitors[0].nearby, true);
  assert.equal(activeVisitors.visits.length, 1);
  assert.equal(activeVisitors.visits[0].clientId, client.id);
  assert.equal(activeVisitors.visits[0].nearby, true);
  const send = (action, control, session = 'session-a') => accounts.input({ id: client.id, action, control }, session);
  send('connect');
  assert.throws(() => send('connect'), { status: 429 });
  await until(() => accounts.telemetry(client.id).detections[0]?.nearby === false);
  const [ended] = accounts.telemetry(client.id).detections;
  assert.equal(ended.firstSeen, encounter.firstSeen);
  assert.ok(ended.lastSeen >= ended.firstSeen);
  const closedVisitors = accounts.visitorLog();
  assert.deepEqual(closedVisitors.visits, [ended]);
  assert.equal(closedVisitors.visitors.length, 1);
  assert.equal(closedVisitors.visitors[0].visitCount, 1);
  assert.equal(closedVisitors.visitors[0].nearby, false);
  send('press', 'left');
  send('press', 'left');
  send('release', 'left', 'session-b');
  assert.throws(() => send('press', 'left', 'session-b'), { status: 409 });
  send('press', 'attack');
  assert.throws(() => send('tap', 'attack', 'session-b'), { status: 409 });
  send('release', 'attack', 'session-b');
  send('release', 'attack');
  assert.throws(() => accounts.input({ id: client.id, action: 'press', control: 'use', durationMs: 5001 }, 'session-a'), { status: 400 });
  accounts.input({ id: client.id, action: 'press', control: 'use', durationMs: 300 }, 'session-a');
  send('release', 'use');
  assert.throws(() => send('tap', 'attack\nquit'), { status: 400 });
  send('tap', 'attack');
  accounts.releaseInputs('session-a');
  send('press', 'jump');
  await until(async () => (await readFile(captured, 'utf8')).includes('key space -release\n'), 240);
  send('preset-start');
  send('preset-start', undefined, 'session-b');
  accounts.releaseInputs('session-a');
  assert.equal(accounts.clients[0].controller.holdActive, true);
  await until(async () => (await readFile(captured, 'utf8')).includes('dashboard-hold use down\n'));
  send('preset-stop', undefined, 'session-b');
  assert.equal(accounts.clients[0].controller.holdActive, false);
  send('preset-mine');
  assert.equal(accounts.clients[0].controller.holdMode, 'attack');
  await new Promise(resolve => setTimeout(resolve, 330));
  send('preset-stop');
  assert.ok(accounts.telemetry(client.id).events.some(event => event.message === 'Mining hold requested'));
  assert.throws(() => accounts.input({ id: client.id, action: 'command', command: '/help\nquit' }, 'session-a'), { status: 400 });
  assert.throws(() => accounts.input({ id: client.id, action: 'command', command: 42 }, 'session-a'), { status: 400 });
  accounts.input({ id: client.id, action: 'command', command: ' /gamemode creative ' }, 'session-a');
  assert.throws(() => accounts.input({ id: client.id, action: 'command', command: 'Hello there' }, 'session-a'), { status: 429 });
  await new Promise(resolve => setTimeout(resolve, 1100));
  accounts.input({ id: client.id, action: 'command', command: 'Hello there' }, 'session-b');
  const commandEvents = accounts.telemetry(client.id).events.map(event => event.message);
  assert.ok(commandEvents.includes('Command requested: /gamemode'));
  assert.ok(commandEvents.includes('Chat message requested'));
  assert.ok(!commandEvents.some(message => /creative|Hello there/.test(message)));
  send('press', 'right');
  send('release-all');
  await until(async () => (await readFile(captured, 'utf8')).includes('key d -release\n'));
  assert.equal(await readFile(captured, 'utf8'), [
    'connect 127.0.0.1 25565',
    'key a --duration 5000', 'key k --duration 5000', 'key k -release', 'key l --duration 300', 'key l -release',
    'key k --duration 35', 'key a -release', 'key space --duration 5000', 'key space -release',
    'dashboard-hold attack down', 'dashboard-hold use down', 'dashboard-hold attack up', 'dashboard-hold use up',
    'dashboard-hold attack down', 'dashboard-hold attack up',
    '/gamemode creative', 'msg Hello there',
    'key d --duration 5000', 'key d -release', '',
  ].join('\n'));
  await until(() => accounts.clients[0].status === 'Stopped');
  assert.equal(accounts.clients[0].controller.ready, false);
  await accounts.close();
  const journal = (await readFile(join(data, 'player-detections.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(journal, [{
    clientId: client.id, name: 'FixtureGuest',
    firstSeen: new Date(ended.firstSeen).toISOString(), lastSeen: new Date(ended.lastSeen).toISOString(),
  }]);
  accounts = new Accounts({ config: {}, dataDir: directory });
  await accounts.startup();
  assert.deepEqual(accounts.telemetry(client.id).detections, [ended]);
  assert.deepEqual(accounts.visitorLog().visits, [ended]);
  assert.deepEqual(accounts.visitorLog().visitors, [{
    name: 'FixtureGuest', firstSeen: ended.firstSeen, lastSeen: ended.lastSeen,
    visitCount: 1, nearby: false, durationMs: ended.lastSeen - ended.firstSeen,
  }]);
});

test('Visitor console retains one week, sanitizes saved visits, and prunes expired data', async (t) => {
  const originalNow = Date.now;
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'headless-visitors-')));
  const data = join(directory, 'headless-client');
  const clientId = '22222222-2222-4222-8222-222222222222';
  const day = 24 * 60 * 60 * 1000;
  const minute = 60_000;
  let clock = Date.parse('2026-12-19T20:00:00.000Z');
  let accounts;
  t.after(async () => {
    try { await accounts?.close(); }
    finally {
      Date.now = originalNow;
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  Date.now = () => clock;
  await mkdir(data, { recursive: true, mode: 0o700 });
  await writeFile(join(data, 'dashboard.json'), JSON.stringify({
    clients: [{ id: clientId, name: 'Weekly bot', profile: 'plain-vanilla' }],
  }));
  const iso = value => new Date(value).toISOString();
  const recentSecond = { clientId, name: 'RecentGuest', firstSeen: iso(clock - day), lastSeen: iso(clock - day + 3 * minute) };
  const file = join(data, 'player-detections.jsonl');
  await writeFile(file, [
    JSON.stringify({ clientId, name: 'ExpiredGuest', firstSeen: iso(clock - 8 * day), lastSeen: iso(clock - 8 * day + minute) }),
    JSON.stringify({ clientId, name: 'RecentGuest', firstSeen: iso(clock - 2 * day),
      lastSeen: iso(clock - 2 * day + minute), chat: 'private chat', command: '/op', token: 'secret-token', position: { x: 4, z: 7 } }),
    JSON.stringify({ clientId, name: 'OlderGuest', firstSeen: iso(clock - 6 * day), lastSeen: iso(clock - 6 * day + 2 * minute) }),
    JSON.stringify({ clientId: '33333333-3333-4333-8333-333333333333', name: 'UnknownClient', firstSeen: iso(clock - minute), lastSeen: iso(clock) }),
    JSON.stringify({ clientId, name: 'Bad Name', firstSeen: iso(clock - minute), lastSeen: iso(clock) }),
    JSON.stringify({ clientId, name: 'ReverseGuest', firstSeen: iso(clock), lastSeen: iso(clock - minute) }),
    JSON.stringify(recentSecond),
    JSON.stringify(recentSecond),
    '{broken json',
  ].join('\n') + '\n', { mode: 0o600 });
  accounts = new Accounts({ config: {}, dataDir: directory });
  await accounts.startup();

  const report = accounts.visitorLog();
  assert.equal(report.generatedAt, clock);
  assert.equal(report.retentionMs, 7 * day);
  assert.equal(report.cutoff, clock - 7 * day);
  assert.deepEqual(report.visitors, [
    { name: 'RecentGuest', firstSeen: clock - 2 * day, lastSeen: clock - day + 3 * minute,
      visitCount: 2, nearby: false, durationMs: 4 * minute },
    { name: 'OlderGuest', firstSeen: clock - 6 * day, lastSeen: clock - 6 * day + 2 * minute,
      visitCount: 1, nearby: false, durationMs: 2 * minute },
  ]);
  assert.deepEqual(report.visits.map(({ name, firstSeen, lastSeen, nearby }) => ({ name, firstSeen, lastSeen, nearby })), [
    { name: 'RecentGuest', firstSeen: clock - day, lastSeen: clock - day + 3 * minute, nearby: false },
    { name: 'RecentGuest', firstSeen: clock - 2 * day, lastSeen: clock - 2 * day + minute, nearby: false },
    { name: 'OlderGuest', firstSeen: clock - 6 * day, lastSeen: clock - 6 * day + 2 * minute, nearby: false },
  ]);
  assert.ok(!/private chat|\/op|secret-token|position|ExpiredGuest|UnknownClient|Bad Name|ReverseGuest/.test(JSON.stringify(report)));

  const raw = await readFile(file, 'utf8');
  assert.ok(!/private chat|\/op|secret-token|position|ExpiredGuest|UnknownClient|Bad Name|ReverseGuest/.test(raw));
  const saved = raw.trim().split('\n').map(JSON.parse);
  assert.equal(saved.length, 3);
  for (const entry of saved) assert.deepEqual(Object.keys(entry).sort(), ['clientId', 'firstSeen', 'lastSeen', 'name']);
  assert.deepEqual(saved.map(entry => entry.name), ['OlderGuest', 'RecentGuest', 'RecentGuest']);
  const detections = accounts.telemetry(clientId).detections;
  assert.equal(detections.length, 3);
  assert.deepEqual(detections.map(entry => entry.name), ['RecentGuest', 'RecentGuest', 'OlderGuest']);

  clock += 2 * day;
  const pruned = accounts.visitorLog();
  assert.equal(pruned.visitors.length, 1);
  assert.equal(pruned.visitors[0].name, 'RecentGuest');
  assert.equal(pruned.visitors[0].visitCount, 2);
  assert.equal(pruned.visits.length, 2);
  assert.ok(pruned.visits.every(visit => visit.lastSeen >= pruned.cutoff));
  await accounts.close();
  accounts = undefined;
  const remaining = (await readFile(file, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(remaining.map(entry => entry.name), ['RecentGuest', 'RecentGuest']);
});

test('Recovered background clients are detected, block duplicate starts, and stop cleanly', { timeout: 30_000 }, async (t) => {
  if (process.platform !== 'win32') return t.skip('The synthetic account launcher uses the Windows .NET Framework compiler.');
  const framework = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET');
  let compiler;
  for (const name of ['Framework64', 'Framework']) {
    const candidate = join(framework, name, 'v4.0.30319', 'csc.exe');
    if (await access(candidate).then(() => true, () => false)) { compiler = candidate; break; }
  }
  if (!compiler) return t.skip('The local .NET Framework C# compiler is unavailable.');

  const directory = await realpath(await mkdtemp(join(tmpdir(), 'headless-recovery-')));
  const launcher = join(directory, 'AuthFixture.exe');
  await execute(compiler, ['/nologo', '/target:exe', `/out:${launcher}`, source],
    { windowsHide: true, timeout: 10_000 });
  const data = join(directory, 'headless-client');
  const home = join(data, 'home');
  const mc = join(home, 'mc');
  const processes = join(home, 'data', 'processes');
  await mkdir(processes, { recursive: true });
  await mkdir(join(home, 'data', 'profiles'), { recursive: true });
  await mkdir(join(mc, 'fixture-game'), { recursive: true });
  await writeFile(join(data, 'controller-fixture'), '');
  const clientId = '11111111-1111-4111-8111-111111111111';
  await writeFile(join(data, 'dashboard.json'), JSON.stringify({
    username: 'FixturePlayer', lastRefresh: new Date().toISOString(),
    clients: [{ id: clientId, name: 'Recovered', profile: 'plain-vanilla' }],
  }));
  await writeFile(join(home, 'data', 'profiles', 'plain-vanilla.json'), JSON.stringify({
    name: 'plain-vanilla', path: { source: 'minecraft', sourcePath: mc, path: 'fixture-game' },
  }));
  const children = [];
  let accounts;
  const stopChildren = async () => {
    for (const child of children) if (child.exitCode === null) child.kill();
  };
  t.after(async () => {
    try { await accounts?.close(); }
    finally { await stopChildren(); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  });
  const spawnRecovered = async () => {
    const child = spawn(launcher, [
      `-Duser.home=${home}`, `-Dhmc.files.location=${join(home, 'data')}`, `-Dhmc.files.mc=${mc}`,
      '-Dhmc.jline.enabled=false', '-Dhmc.java.versions=fixture', 'launch', '--headless',
      '--target', 'profile', '--server=127.0.0.1:25565', 'plain-vanilla',
    ], {
      cwd: data, env: { ...process.env, HOME: home, JAVA_HOME: join(directory, 'jdk') },
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false,
    });
    children.push(child);
    await once(child, 'spawn');
    await writeFile(join(processes, `${child.pid}.json`), JSON.stringify({
      id: 'mc-client-fabric/1.21.11/0.20.1', pid: child.pid, started: new Date().toISOString(),
      directory: { source: 'minecraft', sourcePath: mc, path: 'fixture-game' },
    }));
    return child;
  };
  const first = await spawnRecovered();
  await until(async () => access(join(data, 'launched')).then(() => true, () => false));
  const second = await spawnRecovered();
  await writeFile(join(processes, `${process.pid}.json`), JSON.stringify({
    id: 'mc-client-fabric/1.21.11/0.20.1', pid: process.pid, started: new Date().toISOString(),
    directory: { source: 'minecraft', sourcePath: mc, path: 'fixture-game' },
  }));
  accounts = new Accounts({
    config: { launcher: { path: launcher }, clientProfiles: ['plain-vanilla'], clientServer: '127.0.0.1:25565' },
    dataDir: directory, verifyLauncher: async () => launcher, processPollMs: 150,
  });
  await accounts.startup();
  const recovered = accounts.clients[0];
  assert.equal(recovered.status, 'Running');
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.recoveredCount, 2);
  assert.equal(recovered.controller.ready, false);
  assert.ok(accounts.telemetry(clientId).events.some(event => /Recovered 2 background client processes/.test(event.message)));
  assert.deepEqual(accounts.visitorLog().visits, []);
  assert.deepEqual(accounts.visitorLog().visitors, []);
  await assert.rejects(accounts.client({ action: 'start', id: clientId }), { status: 409, message: /background client process/i });
  await assert.rejects(accounts.action({ action: 'refresh' }), { status: 409, message: /Stop the headless client/ });
  assert.throws(() => accounts.input({ id: clientId, action: 'command', command: '/help' }, 'session-a'),
    { status: 409, message: /recovered client/i });
  await accounts.client({ action: 'stop', id: clientId });
  assert.equal(accounts.clients[0].status, 'Stopped');
  assert.equal(accounts.clients[0].recovered, false);
  assert.equal(accounts.clients[0].recoveredCount, 0);
  await until(() => first.exitCode !== null && second.exitCode !== null);
  assert.ok(accounts.telemetry(clientId).events.some(event => /Stopped 2 recovered client processes/.test(event.message)));
  await accounts.action({ action: 'refresh' });
  assert.equal(accounts.state.status, 'Ready');
  await accounts.close();
  accounts = undefined;
});
