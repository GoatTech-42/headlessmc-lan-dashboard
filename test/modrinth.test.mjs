import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Modrinth } from '../modrinth.mjs';

const project = { id: 'GameProj', title: 'Main project', project_type: 'mod', status: 'approved' };
const library = { id: 'MainDeps', title: 'Dependent library', project_type: 'mod', status: 'approved' };
const server = { id: randomUUID(), type: 'paper', version: '1.21.11' };
const artifact = Buffer.from('hashed fixture data');
const hash = createHash('sha512').update(artifact).digest('hex');
const release = (info, id) => ({
    id, project_id: info.id, author_id: 'AuthorAB', version_type: 'release', status: 'listed',
    version_number: '1.0', date_published: '2026-12-01T00:00:00Z',
    environment: 'server_only', game_versions: [server.version], loaders: [server.type],
    files: [{
        filename: `${info.id}.jar`, hashes: { sha512: hash }, size: artifact.length, primary: true,
        url: `https://cdn.modrinth.com/data/${info.id}/versions/${id}/${info.id}.jar`,
    }],
    dependencies: [],
});
const fixture = ({ change = () => {}, download = artifact } = {}) => {
    const root = release(project, 'BuildOne');
    const dep = release(library, 'BuildTwo');
    root.dependencies.push({ dependency_type: 'required', project_id: library.id, version_id: dep.id });
    change(root, dep);
    const requests = [];
    const request = async (url, options) => {
        assert.equal(options.redirect, 'error');
        requests.push(url);
        if (url.origin === 'https://cdn.modrinth.com') return new Response(download);
        assert.equal(url.origin, 'https://api.modrinth.com');
        if (url.pathname === '/v2/project/project-slug') return Response.json(project);
        if (url.pathname === '/v2/project/GameProj/version') {
            assert.equal(url.searchParams.get('loaders'), '["paper"]');
            assert.equal(url.searchParams.get('game_versions'), '["1.21.11"]');
            return Response.json([root]);
        }
        if (url.pathname === '/v2/version/BuildTwo') return Response.json(dep);
        if (url.pathname === '/v2/project/MainDeps') return Response.json(library);
        throw new Error(`Unexpected request ${url}`);
    };
    return { modrinth: new Modrinth(request), requests };
};
async function work(t) {
    const directory = await mkdtemp(join(tmpdir(), 'hmc-modrinth-test-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return directory;
}

test('Modrinth requires an explicit server-bound plan and installs the pinned confirmed dependency', async (t) => {
    const clean = fixture();
    const first = await clean.modrinth.plan(server, 'project-slug');
    assert.deepEqual(first.files.map(({ versionId }) => versionId), ['BuildOne', 'BuildTwo']);
    assert.ok(first.files.every((file) => file.publisherId === 'AuthorAB' && !Object.hasOwn(file, 'url')));
    assert.ok(clean.requests.every((url) => url.origin === 'https://api.modrinth.com'));
    const target = await work(t);
    await assert.rejects(() => clean.modrinth.install({ ...server, id: 'other' }, target, first.planId), { status: 409 });
    assert.deepEqual(await clean.modrinth.install(server, target, first.planId), { ok: true, installed: ['GameProj.jar', 'MainDeps.jar'] });
    assert.deepEqual(await readFile(join(target, 'plugins', 'MainDeps.jar')), artifact);
    await assert.rejects(() => clean.modrinth.install(server, target, first.planId), { status: 409 });
    assert.deepEqual(await readdir(join(target, 'plugins')), ['.dashboard-modrinth.json', 'GameProj.jar', 'MainDeps.jar']);
});

test('Modrinth rejects unrelated hosts, game versions and client-only releases', async () => {
    const badOrigin = fixture({ change: (root) => { root.files[0].url = 'https://cdn.modrinth.com.example.invalid/a.jar'; } });
    await assert.rejects(() => badOrigin.modrinth.plan(server, 'project-slug'), /outside the approved/);
    const wrongGame = fixture({ change: (root) => { root.game_versions = ['1.21']; } });
    await assert.rejects(() => wrongGame.modrinth.plan(server, 'project-slug'), /exact Minecraft version/);
    const wrongEnvironment = fixture({ change: (root) => { root.environment = 'client_only'; } });
    await assert.rejects(() => wrongEnvironment.modrinth.plan(server, 'project-slug'), /dedicated server/);
});

test('Modrinth refuses to publish JARs whose SHA-512 does not match', async (t) => {
    const wrongHash = fixture({ download: Buffer.alloc(artifact.length) });
    const badPlan = await wrongHash.modrinth.plan(server, 'project-slug');
    const untouched = await work(t);
    await assert.rejects(() => wrongHash.modrinth.install(server, untouched, badPlan.planId), /SHA-512 check/);
    assert.deepEqual(await readdir(join(untouched, 'plugins')), []);
});
