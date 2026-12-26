#!/usr/bin/env node
// Red-capable check: does Chrome install the branding logo or Pi Roam's icon?
//
// Reads the live manifest from the running proxy, then serves a localhost
// fixture with the *same icon declarations* (sizes/purpose/type) whose images
// are distinct solid colours (logo = red, 192 = green, 512 = blue) at the live
// images' real pixel dimensions. Installs it with Chrome's real PWA.install
// (needs `--enable-devtools-pwa-handler`) into a throwaway profile, then reads
// the icon Chrome stored under
// `<profile>/Default/Web Applications/Manifest Resources/<app_id>/Trusted Icons/`
// - the icon the installed app actually shows.
//
// Exit 0: the installed icon is the logo. Exit 1: it is not. Exit 2: error.
//
// Usage: node scripts/check-install-icon.mjs [host]   (default ask.colabworcs.com)
// Requires: the proxy running, Google Chrome, ImageMagick (`magick`).
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const HOST = process.argv[2] || 'ask.colabworcs.com';
const APP_NAME = 'IconLoopFixture';
const PORT = 8899;
const CDP_PORT = 9341;
const PROFILE = '/tmp/icon-loop-profile';
const WORK = '/tmp/icon-loop-out';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { maxBuffer: 1 << 26, ...opts });

const liveGet = (urlPath, extra = []) =>
  run('curl', [
    '-sk',
    '--resolve',
    `${HOST}:443:127.0.0.1`,
    ...extra,
    `https://${HOST}${urlPath}`,
  ]);

const imageDims = (bytes) => {
  if (
    bytes.length > 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  )
    return { w: bytes.readUInt32BE(16), h: bytes.readUInt32BE(20) };
  return null;
};

const solidPng = (w, h, colour, out) => {
  run('magick', ['-size', `${w}x${h}`, `xc:${colour}`, out]);
  return fs.readFileSync(out);
};

const meanColour = (file) => {
  const raw = run('magick', [
    file,
    '-resize',
    '64x64!',
    '-colorspace',
    'sRGB',
    '-depth',
    '8',
    'rgb:-',
  ]);
  let r = 0;
  let g = 0;
  let b = 0;
  const n = raw.length / 3;
  for (let i = 0; i < raw.length; i += 3) {
    r += raw[i];
    g += raw[i + 1];
    b += raw[i + 2];
  }
  return { r: r / n, g: g / n, b: b / n };
};

const classify = ({ r, g, b }) => {
  if (r > 200 && g < 60 && b < 60) return 'red (logo)';
  if (b > 200 && r < 60 && g < 60) return 'blue (Pi Roam 512)';
  if (g > 100 && r < 60 && b < 60) return 'green (Pi Roam 192)';
  return `other rgb(${r | 0},${g | 0},${b | 0})`;
};

const manifest = JSON.parse(liveGet('/manifest.webmanifest').toString('utf8'));
const icons = Array.isArray(manifest.icons) ? manifest.icons : [];

fs.rmSync(PROFILE, { recursive: true, force: true });
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });

// Fixture images: same real pixel dimensions as the live ones, distinct colour.
const served = new Map();
let logoDims = null;
for (const icon of icons) {
  const liveBytes = liveGet(icon.src);
  const dims = imageDims(liveBytes);
  if (!dims) continue; // SVG or unparseable: skip, it has no size to mirror
  let colour;
  if (
    icon.src.includes('/x/colab.branding/logo/') ||
    icon.src.includes('/__pwa-icon/')
  ) {
    colour = 'red';
    logoDims = logoDims || dims;
  } else if (dims.w === 192) colour = 'green';
  else if (dims.w === 512) colour = 'blue';
  else colour = 'yellow';
  if (served.has(icon.src)) continue;
  const file = path.join(WORK, `fixture-${served.size}.png`);
  served.set(icon.src, {
    bytes: solidPng(dims.w, dims.h, colour, file),
    dims,
    colour,
  });
}

// Fixture manifest: live declarations, fixture srcs.
const fixtureManifest = {
  ...manifest,
  id: '/',
  start_url: '/',
  scope: '/',
  icons: icons.map((icon) => {
    const s = served.get(icon.src);
    return {
      ...icon,
      src: s ? `/icon/${[...served.keys()].indexOf(icon.src)}` : icon.src,
    };
  }),
};
const fixtureSrcs = [...served.values()];

const page = `<!doctype html><html><head><meta charset="utf-8"><title>${APP_NAME}</title>
<link rel="manifest" href="/manifest.webmanifest"></head>
<body><h1>${APP_NAME}</h1></body></html>`;

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(page);
    return;
  }
  if (url === '/manifest.webmanifest') {
    res.writeHead(200, { 'Content-Type': 'application/manifest+json' });
    res.end(JSON.stringify(fixtureManifest));
    return;
  }
  if (url.startsWith('/icon/')) {
    const s = fixtureSrcs[Number(url.slice(6))];
    if (s) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(s.bytes);
      return;
    }
  }
  res.writeHead(404);
  res.end();
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${PROFILE}`,
    `--remote-debugging-port=${CDP_PORT}`,
    '--enable-devtools-pwa-handler',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

let failed = 2;
let ws;
try {
  let wsInfo;
  for (let i = 0; i < 60; i++) {
    try {
      wsInfo = await (
        await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)
      ).json();
      break;
    } catch {
      await sleep(200);
    }
  }
  if (!wsInfo) throw new Error('Chrome did not expose a CDP endpoint');
  ws = new WebSocket(wsInfo.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
    }
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const mid = ++id;
      pending.set(mid, { resolve, reject });
      ws.send(JSON.stringify({ id: mid, method, params, sessionId }));
    });

  const { targetId } = await send('Target.createTarget', {
    url: `http://127.0.0.1:${PORT}/`,
  });
  const { sessionId } = await send('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
  await send('Page.enable', {}, sessionId);
  await sleep(2500);
  const manifestId = `http://127.0.0.1:${PORT}/`;
  const resources = path.join(
    PROFILE,
    'Default',
    'Web Applications',
    'Manifest Resources',
  );
  const before = new Set(
    fs.existsSync(resources) ? fs.readdirSync(resources) : [],
  );
  await send('PWA.install', { manifestId }, sessionId);
  console.log('PWA.install: ok');

  // Our fixture is the one app dir created by the install; Chrome's default
  // Google apps are written at startup, before the snapshot.
  let appDir = null;
  for (let i = 0; i < 100 && !appDir; i++) {
    const fresh = (
      fs.existsSync(resources) ? fs.readdirSync(resources) : []
    ).filter((entry) => !before.has(entry));
    for (const entry of fresh) {
      const dir = path.join(resources, entry);
      if (
        fs.existsSync(path.join(dir, 'Trusted Icons')) ||
        fs.existsSync(path.join(dir, 'Icons'))
      ) {
        appDir = dir;
        break;
      }
    }
    if (!appDir) await sleep(300);
  }
  if (!appDir) throw new Error('no manifest resources were written');
  console.log('manifest resources:', appDir.split('/').pop());

  const pickTrusted = () => {
    for (const purpose of ['Icons Maskable', 'Icons']) {
      const dir = path.join(appDir, 'Trusted Icons', purpose);
      if (!fs.existsSync(dir)) continue;
      const files = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.png'))
        .sort((a, b) => parseInt(b, 10) - parseInt(a, 10));
      if (files.length) return path.join(dir, files[0]);
    }
    return null;
  };
  const trusted = pickTrusted();
  if (!trusted) throw new Error('no Trusted Icons were written');
  const trustedColour = classify(meanColour(trusted));
  console.log(
    'fixture logo:',
    logoDims ? `${logoDims.w}x${logoDims.h}` : 'none',
  );
  console.log(
    'installed (trusted) icon:',
    path.basename(path.dirname(trusted)),
    path.basename(trusted),
    '->',
    trustedColour,
  );

  const anyIcon = path.join(appDir, 'Icons', '512.png');
  if (fs.existsSync(anyIcon)) {
    console.log('purpose-any 512 icon ->', classify(meanColour(anyIcon)));
  }

  if (trustedColour.startsWith('red')) {
    console.log('GREEN: the installed icon is the branding logo');
    failed = 0;
  } else {
    console.log(
      `RED: the installed icon is ${trustedColour}, not the branding logo`,
    );
    failed = 1;
  }
  try {
    await send('PWA.uninstall', { manifestId }, sessionId);
  } catch {}
} catch (e) {
  console.log('LOOP ERROR:', e.message);
  failed = 2;
} finally {
  try {
    ws?.close();
  } catch {}
  chrome.kill();
  server.close();
  await sleep(500);
  try {
    fs.rmSync(PROFILE, { recursive: true, force: true, maxRetries: 10 });
  } catch {}
  for (const apps of [
    path.join(process.env.HOME, 'Applications', 'Chrome Apps.localized'),
  ]) {
    for (const p of fs.existsSync(apps) ? fs.readdirSync(apps) : []) {
      if (p.includes(APP_NAME))
        fs.rmSync(path.join(apps, p), { recursive: true, force: true });
    }
  }
}
process.exit(failed);
