import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Game } from '../game.mjs';

const run = promisify(execFile);
const digest = async (path) => createHash('sha256').update(await readFile(path)).digest('hex');
const javaHome = process.env.DASHBOARD_TEST_JAVA_HOME;
const elapsed = async (condition, message, timeout = 6000) => {
    const end = Date.now() + timeout;
    while (!condition()) {
        if (Date.now() >= end) throw new Error(message);
        await delay(25);
    }
};

test('Java fixture exercises server lifecycle, protected properties, console, backups, and crash cutoff', {
    skip: javaHome ? false : 'Set DASHBOARD_TEST_JAVA_HOME to a local JDK to run the offline JVM fixture.',
    timeout: 40_000,
}, async (t) => {
    const work = await mkdtemp(join(tmpdir(), 'hmc-game-test-'));
    t.after(() => rm(work, { recursive: true, force: true }));
    const binary = (name) => resolve(javaHome, 'bin', process.platform === 'win32' ? `${name}.exe` : name);
    const source = fileURLToPath(new URL('./GameFixture.java', import.meta.url));
    const jar = join(work, 'game-fixture.jar');
    await run(binary('javac'), ['-d', work, source], { windowsHide: true });
    await run(binary('jar'), ['--create', '--file', jar, '--main-class', 'GameFixture', '-C', work, 'GameFixture.class'], { windowsHide: true });
    const dataDir = join(work, 'data');
    await mkdir(dataDir, { mode: 0o700 });
    const config = {
        lanAddress: '127.0.0.1',
        java: { path: binary('java'), sha256: await digest(binary('java')) },
        artifacts: [{ type: 'paper', version: '1.21.11', build: 'fixture', path: jar, sha256: await digest(jar) }],
    };
    const events = [];
    const game = new Game({ config, dataDir, emit: (event) => events.push(event) });
    try {
        const { id } = await game.create({ name: 'Fixture instance', type: 'paper', version: '1.21.11', ramMiB: 512 });
        const act = (action, values = {}) => game.action({ id, action, ...values });
        const status = () => game.servers[0].status;
        const properties = join(dataDir, 'servers', id, 'server.properties');
        const world = join(dataDir, 'servers', id, 'worlds', 'world', 'level.dat');
        await assert.rejects(() => act('start'), { status: 409 });
        await writeFile(properties, 'online-mode=false\nserver-ip=0.0.0.0\nenable-query=true\nenable-rcon=true\nmanagement-server-enabled=true\nmotd=Fixture\n');
        await act('accept');
        await act('start');
        await elapsed(() => status() === 'running' && game.servers[0].players === 2 && game.servers[0].tps === 20,
            'Server never reached running with player and TPS metrics');
        if (['linux', 'win32'].includes(process.platform)) {
            await elapsed(() => game.servers[0].memoryMiB > 0, 'Server working-set measurement did not arrive');
        }
        const contents = await readFile(properties, 'utf8');
        for (const [key, value] of Object.entries({
            'online-mode': 'true', 'server-ip': '127.0.0.1', 'enable-rcon': 'false', 'enable-query': 'false',
            'management-server-enabled': 'false', 'server-port': '25565', motd: 'Fixture',
        })) {
            const lines = contents.split('\n').filter((line) => line.startsWith(`${key}=`));
            assert.deepEqual(lines, [`${key}=${value}`]);
        }
        await act('player', { operation: 'kick', username: 'TestA' });
        const radar = await act('radar', { username: 'TestA' });
        assert.deepEqual(radar.entries.map(({ name, kind, x }) => ({ name, kind, x })), [
            { name: 'TestB', kind: 'player', x: 4 }, { name: 'Armor Stand', kind: 'entity', x: -2 },
        ]);
        await assert.rejects(() => act('radar', { username: 'TestA\nstop' }), { status: 400 });
        await assert.rejects(() => act('command', { command: 'say hello\nop intruder' }), { status: 400 });
        await elapsed(() => events.some((event) => event.line.text.endsWith('kick TestA')), 'Command never reached stdout');
        const backup = await act('backup');
        assert.equal(backup.serverId, id);
        await assert.rejects(() => act('restore', { backupId: backup.id }), { status: 409 });
        await act('stop');
        await writeFile(world, 'changed world');
        await act('restore', { backupId: backup.id });
        assert.equal(await readFile(world, 'utf8'), 'fixture-world');
        await act('properties', { values: { motd: 'Fixture server', ramMiB: 768 } });
        assert.deepEqual(await act('readProperties'), { values: { ramMiB: 768, motd: 'Fixture server' } });
        await act('restart');
        for (let crash = 0; crash < 3; crash++) {
            await elapsed(() => status() === 'running', 'Server did not restart', 6500);
            await act('command', { command: 'fixture-crash' });
            await elapsed(() => status() !== 'running', 'Supervisor did not register the crash');
        }
        assert.equal(status(), 'crashed');
        assert.match(game.alerts[0].message, /three crashes/);
        assert.match(game.console(id).at(-1).text, /exited unexpectedly \(7\)/);
    } finally {
        await game.close();
    }
});
