#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { access, copyFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = new Set(process.argv.slice(2));
const supported = new Set(['--help', '-h', '--no-install', '--no-init', '--no-start']);
for (const arg of args) {
  if (!supported.has(arg)) {
    console.error(`Unknown option: ${arg}\nRun "node setup.mjs --help" for supported options.`);
    process.exit(2);
  }
}

if (args.has('--help') || args.has('-h')) {
  console.log(`Usage: node setup.mjs [options]

Installs the pinned packages, creates dashboard.config.json if needed,
prompts for a dashboard password on first run, and starts the dashboard.
Set HEADLESS_DASHBOARD_INIT_PASSWORD before first setup to use your own password.

Options:
  --no-install  Skip "npm ci" (packages must already be installed)
  --no-init     Skip first-time dashboard password setup
  --no-start    Prepare everything and exit without starting the dashboard
  -h, --help    Show this help`);
  process.exit(0);
}

const [major, minor] = process.versions.node.split('.').map(Number);
if (major !== 24 || minor < 7) {
  console.error(`Node.js 24 LTS (24.7.0 or newer) is required. Current version: ${process.versions.node}.\nInstall Node.js 24 from https://nodejs.org/ and run setup again.`);
  process.exit(1);
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { cwd: here, stdio: 'inherit', ...options });
  if (result.error) {
    console.error(`Could not run ${command}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const configPath = resolve(process.env.HEADLESS_DASHBOARD_CONFIG ?? join(here, 'dashboard.config.json'));
const dataDir = resolve(process.env.HEADLESS_DASHBOARD_DATA ?? join(here, '.dashboard-data'));
const passwordFile = join(dataDir, 'dashboard-password.json');

if (!args.has('--no-install')) {
  console.log('Installing pinned dashboard dependencies...');
  const npmArgs = ['ci', '--ignore-scripts', '--omit=optional', '--no-audit', '--no-fund'];
  if (process.platform !== 'win32') {
    run('npm', npmArgs);
  } else {
    const bundledNpm = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsSync(bundledNpm)) run(process.execPath, [bundledNpm, ...npmArgs]);
    else run(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `npm.cmd ${npmArgs.join(' ')}`]);
  }
}

try {
  await access(configPath, constants.F_OK);
  console.log('Using existing dashboard configuration.');
} catch {
  await copyFile(join(here, 'dashboard.config.example.json'), configPath);
  console.log('Created dashboard.config.json from the safe loopback example.');
}

if (!args.has('--no-init')) {
  let hasPassword = true;
  try {
    await access(passwordFile, constants.F_OK);
  } catch {
    hasPassword = false;
  }
  if (hasPassword) {
    console.log('Dashboard password is already configured.');
  } else {
    run(process.execPath, [join(here, 'server.mjs'), 'init']);
  }
}

if (args.has('--no-start')) {
  console.log('\nSetup complete. Start the dashboard with:');
  console.log(process.platform === 'win32' ? '  start-dashboard.cmd' : '  npm start');
  process.exit(0);
}

console.log('\nStarting the dashboard. Press Ctrl+C to stop.');
console.log('Open the URL printed below and sign in with your dashboard password.\n');
run(process.execPath, [join(here, 'server.mjs')]);
