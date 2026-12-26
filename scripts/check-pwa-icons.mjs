#!/usr/bin/env node
// Red-capable check: does a host serve a maskable install icon and a circular
// any-purpose icon, both shrunk to the 80% safe zone with the logo's edge
// colours extended outward?
//
// Reads the live manifest from the running proxy, downloads the two icons it
// declares, and compares them with the host's upstream logo:
//
//   maskable - fully opaque PNG; the four corner blocks are flat and carry the
//              logo's corner colour (edge extended outward); the icon differs
//              from the raw logo (the artwork was shrunk, not passed through).
//   circle   - PNG with alpha; transparent corners, opaque centre, partial
//              alpha (anti-aliased); about a circle's worth of opaque pixels;
//              its opaque interior matches the maskable icon.
//
// Exit 0: both icons are right. Exit 1: something is missing or wrong. Exit 2:
// could not run the check.
//
// Usage: node scripts/check-pwa-icons.mjs [host]   (default ask.colabworcs.com)
// Requires: the proxy running and ImageMagick (`magick`).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import config from '../config.mjs';

const HOST = process.argv[2] || 'ask.colabworcs.com';
const MATCH_TOLERANCE = 10;
const CORNER_BLOCK = 8;
const MIN_SHRINK_DIFF = 5;

const run = (cmd, args) =>
  execFileSync(cmd, args, { maxBuffer: 1 << 26, encoding: 'buffer' });

const liveGet = (urlPath) =>
  run('curl', [
    '-sk',
    '--resolve',
    `${HOST}:443:127.0.0.1`,
    `https://${HOST}${urlPath}`,
  ]);

const pngDims = (bytes) => {
  if (
    bytes.length < 24 ||
    bytes.readUInt32BE(0) !== 0x89504e47 ||
    bytes.toString('ascii', 12, 16) !== 'IHDR'
  )
    return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
};

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pwa-icons-'));
let fileSeq = 0;
const decode = (bytes) => {
  const file = path.join(work, `img-${fileSeq++}.png`);
  fs.writeFileSync(file, bytes);
  const dims = pngDims(bytes);
  const rgba = run('magick', [file, '-depth', '8', 'rgba:-']);
  return { dims, rgba };
};

const failures = [];
const check = (ok, message) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${message}`);
  if (!ok) failures.push(message);
};

const fetchPng = (urlPath) => {
  try {
    return decode(liveGet(urlPath));
  } catch {
    return null;
  }
};

const manifest = JSON.parse(liveGet('/manifest.webmanifest').toString('utf8'));
const icons = Array.isArray(manifest.icons) ? manifest.icons : [];
const hasPurpose = (icon, wanted) =>
  String(icon.purpose || 'any')
    .split(/\s+/)
    .includes(wanted);
const sizeValue = (icon) => parseInt(String(icon.sizes || '0'), 10) || 0;
const maskableIcon =
  icons
    .filter((icon) => icon && hasPurpose(icon, 'maskable'))
    .sort((a, b) => sizeValue(b) - sizeValue(a))[0] || null;
const circleIcon =
  icons
    .filter((icon) => icon && hasPurpose(icon, 'any'))
    .sort((a, b) => sizeValue(b) - sizeValue(a))[0] || null;

console.log(`host: ${HOST}`);
console.log(
  'icons:',
  icons.map((icon) => `${icon.purpose || 'any'} ${icon.sizes} ${icon.src}`),
);

check(Boolean(maskableIcon), 'manifest declares a purpose "maskable" icon');
check(
  Boolean(circleIcon),
  'manifest declares a purpose "any" icon alongside the maskable one',
);

const workspace = (config.manifests || {})[HOST]?.workspace;
let source = workspace ? fetchPng(`/x/colab.branding/logo/${workspace}`) : null;
check(Boolean(source && source.dims), 'upstream logo could be fetched');

const maskable = maskableIcon ? fetchPng(maskableIcon.src) : null;
check(Boolean(maskable && maskable.dims), 'maskable icon downloads as PNG');

if (maskable && maskable.dims) {
  const { width: W, height: H } = maskable.dims;
  const { rgba } = maskable;
  check(
    maskableIcon.sizes === `${W}x${H}`,
    `maskable declared size matches its pixels (${W}x${H})`,
  );
  let minAlpha = 255;
  for (let i = 3; i < rgba.length; i += 4)
    if (rgba[i] < minAlpha) minAlpha = rgba[i];
  check(minAlpha === 255, `maskable is fully opaque (min alpha ${minAlpha})`);

  if (source && source.dims) {
    const { width: SW, height: SH } = source.dims;
    // Every corner block is edge-replicated from the logo's corner pixel.
    let cornersOk = SW === W && SH === H;
    for (const [cx, cy] of [
      [0, 0],
      [W - CORNER_BLOCK, 0],
      [0, H - CORNER_BLOCK],
      [W - CORNER_BLOCK, H - CORNER_BLOCK],
    ]) {
      const ex = cx === 0 ? 0 : SW - 1;
      const ey = cy === 0 ? 0 : SH - 1;
      const expected = [0, 1, 2].map(
        (c) => source.rgba[(ey * SW + ex) * 4 + c],
      );
      for (let y = cy; y < cy + CORNER_BLOCK; y++)
        for (let x = cx; x < cx + CORNER_BLOCK; x++)
          for (let c = 0; c < 3; c++)
            if (rgba[(y * W + x) * 4 + c] !== expected[c]) cornersOk = false;
    }
    check(
      cornersOk,
      'maskable corner blocks carry the logo corner colour, edge extended',
    );
    // The artwork was shrunk: the icon cannot equal the raw logo.
    if (SW === W && SH === H) {
      let sum = 0;
      for (let i = 0; i < W * H; i++)
        for (let c = 0; c < 3; c++)
          sum += Math.abs(rgba[i * 4 + c] - source.rgba[i * 4 + c]);
      const mean = sum / (W * H * 3);
      check(
        mean > MIN_SHRINK_DIFF,
        `maskable artwork is shrunk, not the raw logo (mean diff ${mean.toFixed(2)})`,
      );
    }
  }
}

const circle = circleIcon ? fetchPng(circleIcon.src) : null;
check(Boolean(circle && circle.dims), 'circle icon downloads as PNG');

if (circle && circle.dims) {
  const { width: W, height: H } = circle.dims;
  const { rgba } = circle;
  check(
    circleIcon.sizes === `${W}x${H}`,
    `circle declared size matches its pixels (${W}x${H})`,
  );
  const alpha = (x, y) => rgba[(y * W + x) * 4 + 3];
  const corners = [
    alpha(0, 0),
    alpha(W - 1, 0),
    alpha(0, H - 1),
    alpha(W - 1, H - 1),
  ];
  check(
    corners.every((a) => a === 0),
    `circle corners are transparent (alpha ${corners.join(',')})`,
  );
  const centreAlpha = alpha(W >> 1, H >> 1);
  check(centreAlpha === 255, `circle centre is opaque (alpha ${centreAlpha})`);
  let partial = 0;
  let opaque = 0;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] > 0 && rgba[i] < 255) partial++;
    if (rgba[i] === 255) opaque++;
  }
  check(partial > 0, `circle edge is anti-aliased (${partial} partial pixels)`);
  const opaqueFraction = opaque / (W * H);
  check(
    opaqueFraction > 0.72 && opaqueFraction < 0.82,
    `circle is cut to a circle (${(opaqueFraction * 100).toFixed(1)}% opaque)`,
  );
  if (maskable && maskable.dims && maskable.dims.width === W) {
    let maxDiff = 0;
    for (let i = 0; i < W * H; i++) {
      if (rgba[i * 4 + 3] !== 255) continue;
      for (let c = 0; c < 3; c++)
        maxDiff = Math.max(
          maxDiff,
          Math.abs(rgba[i * 4 + c] - maskable.rgba[i * 4 + c]),
        );
    }
    check(
      maxDiff <= MATCH_TOLERANCE,
      `circle interior matches the maskable artwork (max diff ${maxDiff})`,
    );
  }
}

fs.rmSync(work, { recursive: true, force: true });
if (failures.length) {
  console.log(`RED: ${failures.length} icon assertion(s) failed`);
  process.exit(1);
}
console.log('GREEN: maskable and circle icons are correct');
process.exit(0);
