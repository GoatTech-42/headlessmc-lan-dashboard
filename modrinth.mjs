import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const apiOrigin = 'https://api.modrinth.com';
const cdnOrigin = 'https://cdn.modrinth.com';
const idPattern = /^[A-Za-z0-9]{4,24}$/;
const slugPattern = /^[A-Za-z0-9_-]{1,64}$/;
const filePattern = /^[A-Za-z0-9][A-Za-z0-9_.+ -]{0,99}\.jar$/i;
const shaPattern = /^[a-f0-9]{128}$/i;
const allowedEnvironments = new Set([
    'client_and_server', 'server_only', 'server_only_client_optional', 'dedicated_server_only',
    'client_or_server', 'client_or_server_prefers_both',
]);
const planLifetime = 5 * 60_000;
const downloadLimit = 64 * 1024 * 1024;
const totalLimit = 128 * 1024 * 1024;
const maxFiles = 12;
const installJournal = '.dashboard-modrinth-install.json';
const registryFile = '.dashboard-modrinth.json';

function fail(message, status = 400) {
    return Object.assign(new Error(message), { status });
}

function checkedId(value) {
    if (typeof value !== 'string' || !idPattern.test(value)) throw fail('Modrinth returned an invalid project, release or publisher ID.');
    return value;
}

function checkedFilename(value) {
    if (typeof value !== 'string' || !filePattern.test(value) || /^(?:con|aux|prn|nul|com[0-9]|lpt[0-9])\./i.test(value)) {
        throw fail('Modrinth returned a filename that is not suitable for this server.');
    }
    return value;
}

function checkedFileURL(value, projectId, versionId, filename) {
    try {
        const url = new URL(value);
        const expected = `/data/${projectId}/versions/${versionId}/${filename}`;
        if (url.origin === cdnOrigin && !url.username && !url.password && !url.search && !url.hash &&
            decodeURIComponent(url.pathname) === expected) return url;
    } catch {}
    throw fail('Modrinth returned a download URL outside the approved release directory.');
}

function supportsServer(environment) {
    return allowedEnvironments.has(environment);
}

function matchesRelease(version, server) {
    return version?.version_type === 'release' && version.status === 'listed' &&
        Array.isArray(version.loaders) && version.loaders.includes(server.type) &&
        Array.isArray(version.game_versions) && version.game_versions.includes(server.version) &&
        supportsServer(version.environment);
}

async function limitedRequest(url, request, timeout = 12_000) {
    try {
        const response = await request(url, {
            redirect: 'error', signal: AbortSignal.timeout(timeout),
            headers: { 'User-Agent': 'HeadlessMC-LAN-Dashboard/0.1' },
        });
        if (!response.ok || !response.body) {
            await response.body?.cancel();
            if (response.status === 404) throw fail('Modrinth could not find that project or version.', 404);
            if (response.status === 429) throw fail('Modrinth is rate-limiting requests. Try again later.', 429);
            throw fail('Modrinth did not return a successful response. Try again shortly.', 502);
        }
        return response;
    } catch (error) {
        if (error.status) throw error;
        throw fail('Could not reach the approved Modrinth host. Check the network and try again.', 502);
    }
}

async function metadata(path, request, params = {}) {
    const url = new URL(`/v2/${path}`, apiOrigin);
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    const response = await limitedRequest(url, request);
    const chunks = [];
    let size = 0;
    try {
        for await (const chunk of response.body) {
            size += chunk.byteLength;
            if (size > 2 * 1024 * 1024) throw fail('Modrinth returned too much metadata for this project.');
            chunks.push(chunk);
        }
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (error) {
        if (error.status) throw error;
        throw fail('Modrinth returned incomplete release metadata. Try again shortly.', 502);
    }
}

async function digest(path) {
    const hash = createHash('sha512');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex');
}

async function getFileInfo(path) {
    const info = await lstat(path).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
    });
    if (info && !info.isFile()) throw fail('A file is blocked by a link or directory in the server install folder.', 409);
    return info;
}

async function readManifest(path) {
    if (!(await getFileInfo(path))) return [];
    const values = JSON.parse(await readFile(path, 'utf8'));
    if (!Array.isArray(values)) throw fail('The Modrinth install manifest could not be read.', 409);
    return values;
}

async function download(file, path, request) {
    const response = await limitedRequest(file.url, request, 120_000);
    const hash = createHash('sha512');
    let size = 0;
    const check = new Transform({
        transform(chunk, encoding, finish) {
            size += chunk.byteLength;
            if (size > file.size) {
                finish(fail('Modrinth download exceeded its published size.', 502));
                return;
            }
            hash.update(chunk);
            finish(null, chunk);
        },
    });
    try {
        await pipeline(Readable.fromWeb(response.body), check, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
    } catch (error) {
        if (error.status) throw error;
        throw fail('The download could not be saved completely. Check network access and free disk space.', 502);
    }
    if (size !== file.size || hash.digest('hex') !== file.sha512) {
        throw fail('A download failed its published size or SHA-512 check. Nothing was installed.', 502);
    }
}

export class Modrinth {
    #plans = new Map();
    #request;

    constructor(request = fetch) { this.#request = request; }

    async plan(server, project) {
        if (!['paper', 'fabric', 'neoforge'].includes(server.type)) {
            throw fail('A vanilla server cannot load Modrinth mods or plugins. Select Paper, Fabric, or NeoForge.');
        }
        if (typeof project !== 'string' || !slugPattern.test(project.trim())) {
            throw fail('Enter the Modrinth project slug or ID.');
        }
        const records = new Map();
        const projectPromises = new Map();
        const getProject = async (key) => {
            if (!projectPromises.has(key)) projectPromises.set(key, metadata(`project/${key}`, this.#request));
            const result = await projectPromises.get(key);
            checkedId(result?.id);
            if (result.status !== 'approved' || !['mod', 'plugin'].includes(result.project_type)) {
                throw fail('This project is not an approved Modrinth mod or plugin.');
            }
            projectPromises.set(result.id, Promise.resolve(result));
            return result;
        };
        const lists = new Map();
        const latest = async (id) => {
            if (!lists.has(id)) lists.set(id, metadata(`project/${id}/version`, this.#request, {
                game_versions: JSON.stringify([server.version]),
                loaders: JSON.stringify([server.type]),
                include_changelog: 'false',
            }));
            const releases = await lists.get(id);
            if (!Array.isArray(releases)) throw fail('Modrinth release data is incomplete.');
            return releases.filter((release) => matchesRelease(release, server))
                .sort((first, second) => Date.parse(second.date_published) - Date.parse(first.date_published))[0];
        };
        const select = async (info, release) => {
            if (!matchesRelease(release, server) || release.project_id !== info.id) {
                throw fail('No listed release confirms support for this exact Minecraft version, loader, and dedicated server.');
            }
            const versionId = checkedId(release.id);
            const preferred = records.get(info.id);
            if (preferred) {
                if (preferred.versionId !== versionId) throw fail('Two dependencies require different releases of the same project.');
                return;
            }
            if (records.size >= maxFiles) throw fail('This project exceeds the dependency limit for one install.');
            if (!Array.isArray(release.files) || !Array.isArray(release.dependencies)) throw fail('Modrinth release data is incomplete.');
            const file = release.files.find((file) => file.primary) ?? release.files[0];
            const filename = checkedFilename(file?.filename);
            const publisherId = checkedId(release.author_id);
            if (!shaPattern.test(file?.hashes?.sha512) || !Number.isSafeInteger(file?.size) || file.size < 1 || file.size > downloadLimit ||
                ![null, undefined].includes(file.file_type)) {
                throw fail('The selected release does not provide a supported, size-bounded primary JAR with a SHA-512 digest.');
            }
            const url = checkedFileURL(file.url, info.id, versionId, filename);
            records.set(info.id, {
                projectId: info.id, projectTitle: String(info.title ?? info.id).slice(0, 120),
                projectUrl: `https://modrinth.com/${server.type === 'paper' ? 'plugin' : 'mod'}/${info.id}`,
                versionId, versionNumber: String(release.version_number ?? versionId).slice(0, 80),
                publisherId, publisherUrl: `https://modrinth.com/user/${publisherId}`,
                filename, sha512: file.hashes.sha512.toLowerCase(), size: file.size, url,
                incompatible: release.dependencies.filter((dependency) => dependency.dependency_type === 'incompatible'),
            });
            for (const dependency of release.dependencies) {
                if (dependency.dependency_type !== 'required') continue;
                const fixed = dependency.version_id
                    ? await metadata(`version/${checkedId(dependency.version_id)}`, this.#request) : null;
                const id = checkedId(dependency.project_id ?? fixed?.project_id);
                const target = await getProject(id);
                if (target.id !== id || fixed && fixed.id !== dependency.version_id) {
                    throw fail('Modrinth returned an inconsistent pinned dependency.');
                }
                await select(target, fixed ?? await latest(id));
            }
        };
        const root = await getProject(project.trim());
        await select(root, await latest(root.id));
        const files = [...records.values()];
        if (new Set(files.map((file) => file.filename.toLowerCase())).size !== files.length ||
            files.reduce((total, file) => total + file.size, 0) > totalLimit) {
            throw fail('The release plan contains conflicting filenames or exceeds the install size limit.');
        }
        const now = Date.now();
        for (const [id, plan] of this.#plans) if (plan.expires <= now) this.#plans.delete(id);
        if (this.#plans.size >= 24) throw fail('There are too many pending install plans. Let older plans expire before retrying.', 429);
        const planId = randomUUID();
        const expires = now + planLifetime;
        this.#plans.set(planId, { expires, serverId: server.id, files });
        return {
            planId, expiresAt: new Date(expires).toISOString(),
            files: files.map(({ url, incompatible, ...publicFile }) => publicFile),
        };
    }

    async assertSettled(directory, type) {
        if (type === 'vanilla') return;
        const target = join(directory, type === 'paper' ? 'plugins' : 'mods');
        if (await getFileInfo(join(target, installJournal))) {
            throw fail('An earlier Modrinth installation needs host-side recovery. Check the install journal before launching.', 409);
        }
    }

    async install(server, directory, planId) {
        const plan = this.#plans.get(planId);
        if (!plan || plan.expires <= Date.now() || plan.serverId !== server.id) {
            throw fail('This install plan expired or belongs to another server. Create a fresh plan.', 409);
        }
        this.#plans.delete(planId);
        await this.assertSettled(directory, server.type);
        const target = join(directory, server.type === 'paper' ? 'plugins' : 'mods');
        await mkdir(target, { mode: 0o700, recursive: true });
        if (!(await lstat(target)).isDirectory()) throw fail('The server install folder must be a real directory.', 409);
        const registry = join(target, registryFile);
        const installed = await readManifest(registry);
        for (const item of installed) {
            const path = join(target, checkedFilename(item.filename));
            if (!shaPattern.test(item.sha512) || !(await getFileInfo(path)) || await digest(path) !== item.sha512) {
                throw fail('An existing Modrinth installation has changed. Review the server install folder on the host.', 409);
            }
        }
        const byName = new Set(installed.map((item) => item.filename.toLowerCase()));
        const unknownJars = (await readdir(target)).filter((name) => /\.jar$/i.test(name) && !byName.has(name.toLowerCase()));
        if (unknownJars.length) throw fail('The install folder contains unmanaged JARs. Review them on the host before automatic compatibility checks.', 409);
        const union = [...installed, ...plan.files];
        for (const file of union) {
            if (!Array.isArray(file.incompatible)) throw fail('An existing install manifest lists an unverified release.', 409);
            for (const conflict of file.incompatible) {
                if (union.some((other) => other.projectId !== file.projectId &&
                    (conflict.version_id ? conflict.version_id === other.versionId : conflict.project_id === other.projectId))) {
                    throw fail('Modrinth lists an incompatibility between projects in this install.', 409);
                }
            }
        }
        const additions = [];
        for (const file of plan.files) {
            const previous = installed.find((item) => item.projectId === file.projectId);
            if (previous && previous.versionId !== file.versionId) {
                throw fail('This server already has a different version of a planned project. Review it on the host before upgrading.', 409);
            }
            if (!previous) additions.push(file);
        }
        const unique = new Set(installed.map((item) => item.filename.toLowerCase()));
        if (additions.some((file) => unique.has(file.filename.toLowerCase()))) {
            throw fail('A planned file would overwrite an existing installed JAR.', 409);
        }
        if (!additions.length) return { ok: true, installed: [] };
        const stage = join(directory, `.modrinth-stage-${randomUUID()}`);
        const journal = join(target, installJournal);
        await mkdir(stage, { mode: 0o700 });
        const linked = [];
        let keepJournal = false;
        let journalCreated = false;
        try {
            for (const file of additions) await download(file, join(stage, file.filename), this.#request);
            await writeFile(journal, JSON.stringify(additions.map(({ filename, sha512 }) => ({ filename, sha512 }))),
                { flag: 'wx', mode: 0o600 });
            journalCreated = true;
            for (const file of additions) {
                const destination = join(target, file.filename);
                const handle = await open(destination, 'wx', 0o600);
                linked.push(destination);
                await pipeline(createReadStream(join(stage, file.filename)), handle.createWriteStream());
                if (await digest(destination) !== file.sha512) throw fail('Installed file verification failed.', 502);
            }
            const newRegistry = join(stage, 'manifest.json');
            await writeFile(newRegistry, JSON.stringify([...installed, ...additions.map(({ url, ...metadata }) => metadata)], null, 2),
                { flag: 'wx', mode: 0o600 });
            await rename(newRegistry, registry);
        } catch (error) {
            const rollbacks = await Promise.allSettled(linked.map((path) => rm(path, { force: true })));
            keepJournal = rollbacks.some((entry) => entry.status === 'rejected');
            throw error;
        } finally {
            if (journalCreated && !keepJournal) await rm(journal, { force: true });
            await rm(stage, { recursive: true, force: true });
        }
        return { ok: true, installed: additions.map((file) => file.filename) };
    }
}
