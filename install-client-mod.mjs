import { createHash, randomUUID } from 'node:crypto';
import { copyFile, lstat, readFile, realpath, rename, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const bundledJar = new URL('./radar-mod/hmc-dashboard-radar-1.0.0.jar', import.meta.url);
const specificsFile = 'hmc-specifics-1.21.11-3.0.1-fabric-release.jar';
const specificsSha256 = '91f04a9dd247be13d3826592012842fcdfd86d44a30d05f07df8d7aa8f680d4a';

async function digest(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

async function install(gameDirectory) {
  if (!gameDirectory || !isAbsolute(gameDirectory)) {
    throw new Error('Usage: npm run install:client-mod -- <absolute Minecraft profile game directory>');
  }
  const mods = join(await realpath(gameDirectory), 'mods');
  if (await realpath(mods).catch(() => null) !== mods) throw new Error('Use the mods folder in the approved Fabric profile.');
  if (await digest(join(mods, specificsFile)).catch(() => null) !== specificsSha256) {
    throw new Error(`Install the official pinned ${specificsFile} before running this command.`);
  }
  const target = join(mods, 'hmc-dashboard-radar-1.0.0.jar');
  const details = await lstat(target).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (details && !details.isFile()) throw new Error('Use a regular file at the dashboard client mod destination.');
  const checksum = await digest(bundledJar);
  if (details && await digest(target) === checksum) return { target, checksum, updated: false };
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await copyFile(bundledJar, temporary);
    await rename(temporary, target);
  } finally { await rm(temporary, { force: true }); }
  return { target, checksum, updated: true };
}

install(process.argv[2]).then(result => console.log(JSON.stringify(result))).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
