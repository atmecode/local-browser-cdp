#!/usr/bin/env node
// Start Chrome with remote debugging enabled for local-browser-cdp.
// Usage: node start.mjs [url ...]
// Optional env: CHROME_PATH, CHROME_PROFILE_DIR, CDP_HOST, CDP_PORT.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && !(key in process.env)) process.env[key] = value;
  }
}

loadEnv(path.join(__dirname, '.env'));

const CDP_HOST = process.env.CDP_HOST || '127.0.0.1';
const CDP_PORT = Number(process.env.CDP_PORT || 9222);
const CDP_BASE = `http://${CDP_HOST}:${CDP_PORT}`;
const PROFILE_DIR = process.env.CHROME_PROFILE_DIR
  ? path.resolve(process.env.CHROME_PROFILE_DIR)
  : path.join(__dirname, '.chrome-cdp-profile');

if (typeof fetch !== 'function') {
  console.error('This script needs Node.js 22 or newer.');
  process.exit(1);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findChrome() {
  if (process.env.CHROME_PATH) {
    return fs.existsSync(process.env.CHROME_PATH) ? process.env.CHROME_PATH : null;
  }

  let candidates = [];
  if (process.platform === 'win32') {
    candidates = [
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
    ];
  } else if (process.platform === 'darwin') {
    candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  } else {
    candidates = [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    ];
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // Ignore.
    }
  }
  return null;
}

async function cdpReady() {
  try {
    const res = await fetch(CDP_BASE + '/json/version');
    return res.ok;
  } catch {
    return false;
  }
}

async function main() {
  if (await cdpReady()) {
    console.log(`Chrome debug is already running at ${CDP_BASE}`);
    return;
  }

  const chromePath = findChrome();
  if (!chromePath) {
    console.error('Chrome was not found. Set CHROME_PATH to your Chrome executable and try again.');
    process.exit(1);
  }

  fs.mkdirSync(PROFILE_DIR, { recursive: true });

  const extraArgs = process.argv.slice(2);
  const args = [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${PROFILE_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
    ...extraArgs,
  ];

  console.log(`Starting Chrome debug on ${CDP_BASE}`);
  console.log(`Profile: ${PROFILE_DIR}`);

  const child = spawn(chromePath, args, { detached: true, stdio: 'ignore' });
  child.on('error', (err) => {
    console.error('Failed to start Chrome: ' + (err && err.message ? err.message : String(err)));
    process.exit(1);
  });
  child.unref();

  for (let i = 0; i < 100; i++) {
    await sleep(150);
    if (await cdpReady()) {
      console.log('Chrome debug is ready.');
      console.log('Open the page you want, then use your AI CLI. Keep this Chrome window open.');
      return;
    }
  }

  console.error(`Chrome did not open the debug port ${CDP_PORT} in time.`);
  process.exit(1);
}

main().catch((err) => {
  console.error('Failed to start Chrome debug: ' + (err && err.message ? err.message : String(err)));
  process.exit(1);
});
