import chalk from 'chalk';
import { spawn } from 'child_process';
import { readFileSync } from 'fs';
import http from 'http';
import https from 'https';
import httpProxy from 'http-proxy';
import { createSecureContext } from 'tls';

import config from './config.mjs';

// xfwd: send X-Forwarded-For/-Proto/-Host so backends behind this proxy can see
// the real client IP and the https origin (Nextcloud's .well-known redirects and
// secure cookies depend on it).
const proxy = httpProxy.createProxyServer({ ws: true, xfwd: true });

// Cross-origin access for public HLS origins. Listeners' browsers on the
// radio.* domains fetch the playlist and segments cross-origin, and hls.js
// (plus the app's own playlist fetch for pinned sync) fail without CORS. Only
// the stream host is opened up, and it is public unauthenticated media, so a
// wildcard origin is safe and covers dev/staging/production. Every other
// proxied host is untouched.
const CORS_HOSTS = new Set(['stream.bikeworcester.org.uk']);

// `/webrtc/*` on the stream host is not media. Those paths reach the Bike Bus
// Radio control server (via Caddy), which answers with its own exact-origin
// allow-list (app issue #1087) and accepts a non-simple `PUT
// /api/roster/entry`. That wildcard HLS policy must not be applied to it:
// advertising `Access-Control-Allow-Methods: GET, HEAD, OPTIONS` failed every
// listener's Earlier/Later write at the preflight, so a listener could never
// bend the sender, and rewriting `Access-Control-Allow-Origin` to `*` threw
// away the control server's `Vary: Origin`. Exempting the prefix lets its own
// CORS headers through untouched, in both directions (preflight and response).
const isControlPath = (req) => {
  const route = (req.url || '').split('?')[0];
  return route === '/webrtc' || route.startsWith('/webrtc/');
};

const corsHeadersFor = (req) => {
  if (!CORS_HOSTS.has(getHost(req))) return null;
  if (isControlPath(req)) return null;
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, Content-Type',
    'Access-Control-Expose-Headers':
      'Content-Length, Content-Range, Accept-Ranges, Content-Type, Cache-Control',
    'Access-Control-Max-Age': '86400',
  };
};

// Without a user 'error' listener, http-proxy's default onError THROWS when a
// backend refuses a connection (ECONNREFUSED), crashing the whole proxy process
// (pm2 saw 660 restarts from this). Attach our own handler to keep serving and
// return 502 to the client instead of dying.
proxy.on('error', (err, req, res) => {
  const host = req.headers && req.headers.host;
  console.error(
    chalk.red(`[proxy] ${host || '?'} ${req.url} -> ${err.message}`),
  );
  if (res && typeof res.writeHead === 'function' && !res.headersSent) {
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end('Bad Gateway');
  } else if (res && res.destroy) {
    res.destroy(); // websocket upgrade path
  }
});

// Add the CORS headers to actual backend responses (playlist and segments).
proxy.on('proxyRes', (proxyRes, req) => {
  const headers = corsHeadersFor(req);
  if (headers) Object.assign(proxyRes.headers, headers);
});

const getCertKey = (domain) => ({
  key: readFileSync(
    `${config.etcPath}/certbot/certs/live/${domain}/privkey.pem`,
  ),
  cert: readFileSync(
    `${config.etcPath}/certbot/certs/live/${domain}/fullchain.pem`,
  ),
});

const callbacks = {};
Object.keys(config.domains)
  .filter((val) => isMapped(config.domains[val]) && !val.includes('/'))
  .forEach((domain) => {
    console.log(
      chalk.cyan(domain),
      '>>>',
      chalk.magentaBright.dim(`localhost:${config.domains[domain]}`),
    );
    callbacks[domain] = createSecureContext(getCertKey(domain));
  });

const options = {
  SNICallback: (domain, cb) => {
    const result = callbacks[domain];
    cb(null, result);
  },
};

const CLI_HOST = 'cli.generamics.co.uk';

// HTTP basic auth gate for operator-only domains. Hosts not listed here are
// served without a gate.
const AUTH_HOSTS = {
  [CLI_HOST]: () => config.cliAuth,
};

// HTTP basic auth gate for the cli.generamics.co.uk domain (terminal + panel).
const authorized = (req) => {
  const authCreds = AUTH_HOSTS[getHost(req)];
  if (!authCreds) return true; // not a gated host
  const { user, pass } = authCreds();
  if (!user) return true; // no credential configured -> allow
  const auth = req.headers['authorization'] || '';
  const [scheme, b64] = auth.split(' ');
  if (scheme !== 'Basic' || !b64) return false;
  let decoded;
  try {
    decoded = Buffer.from(b64, 'base64').toString('utf8');
  } catch {
    return false;
  }
  const i = decoded.indexOf(':');
  if (i === -1) return false;
  return decoded.slice(0, i) === user && decoded.slice(i + 1) === pass;
};

// A mapping is a bare port (local upstream) or { host, port } (remote).
// Declared with `function` so it hoists above the startup log below.
function isMapped(v) {
  return typeof v === 'number' || (v && typeof v.port === 'number');
}

const getHost = (req) => req.headers.host.split(':')[0];
const getRoute = (req) => req.url.split('?')[0];
const getHostname = (req) => {
  const host = getHost(req);
  let route = getRoute(req);
  route = route.endsWith('/') ? route.substr(0, route.length - 1) : route;
  const mapFrom = host + route;
  // longest-prefix match: a key maps if it equals mapFrom or is a path-prefix of
  // it (so a '/term' key also covers '/term', '/term/', '/term/ws', '/term/token').
  let best = null;
  for (const key of Object.keys(config.domains)) {
    if (!isMapped(config.domains[key])) continue;
    if (mapFrom === key || mapFrom.startsWith(key + '/')) {
      if (!best || key.length > best.length) best = key;
    }
  }
  return best || host;
};

const getPort = (req) => {
  const hostName = getHostname(req);
  const mapped = config.domains[hostName];
  if (mapped && typeof mapped === 'object')
    return [mapped.port, hostName, mapped.host];
  return [mapped, hostName];
};

// Per-host PWA manifest labels. Browsers scope an installed web app to its
// origin, so every Ask host installs its own app, but the base manifest calls
// them all "Pi Roam". A host's `manifests` config entry overrides `name` and
// `short_name` on the upstream manifest (the rest of the manifest, icons and
// cache header included, still comes from Pi Roam). Hosts without an entry
// pass through untouched.
const manifestOverrides = config.manifests || {};

// The manifest link version the proxy writes into a rewritten host's page head,
// replacing Pi Roam's own `/manifest.webmanifest?v=3` (`INSTALLABLE_HEAD`). A
// host with a `manifests` entry gets a manifest the proxy rewrote, so the
// browser must be asked for a URL other than the one it cached under Pi Roam's
// version. Bump this whenever a host's manifest override changes (`name`,
// `short_name`, `workspace`, `icons`).
const MANIFEST_LINK_VERSION = '6';
const MANIFEST_LINK = /\/manifest\.webmanifest\?v=\d+/g;
const rewriteManifestLink = (html) =>
  html.replace(
    MANIFEST_LINK,
    `/manifest.webmanifest?v=${MANIFEST_LINK_VERSION}`,
  );

// Per-host install icon: a manifest entry may name a Pi Roam `workspace`, whose
// branding logo the Pi Roam branding plugin serves at
// `/x/colab.branding/logo/<workspace>`. When that route answers 200, the logo
// is read and declared in `icons` at its real pixel size, and a square logo
// replaces Pi Roam's own icons: Chrome installs the best size match, so Pi
// Roam's 512 would beat a 256px logo in the any-purpose set, and its maskable
// 512 wins the maskable branch macOS prefers for the installed app icon. A
// raster icon declared `sizes: "any"` is not usable as the install icon
// (Chromium parses it as 0x0 and the install job stores a 0px icon). A
// non-square logo cannot be a trusted icon (the ratio limit is 1), so it is
// only added alongside Pi Roam's icons. The route is probed and the answer
// cached for a minute, so a manifest fetch does not cost a Pi Roam request
// every time and a logo set later shows within a minute. Any probe failure
// just leaves the icons alone.
//
// A square raster logo is declared as two proxy-generated icons instead:
//   purpose "maskable" - the artwork scaled to the central 80% safe zone with
//     the logo's edge colours replicated outward, fully opaque (Android fills
//     the launcher mask edge-to-edge only for a maskable icon; an `any`-only
//     icon gets shrunk onto a white circular badge).
//   purpose "any"      - the same shrunk + extended art cut to a circle with
//     anti-aliased transparent corners.
// Both are served from `/__pwa-icon/<workspace>/<circle|maskable>.png`, built
// with ImageMagick and cached for the same minute as the probe. If the build
// fails, the single `any` logo entry is declared as before.
const LOGO_PATH = '/x/colab.branding/logo';
const PWA_ICON_PATH = '/__pwa-icon';
const PWA_ICON_ROUTE = /^\/__pwa-icon\/([^/]+)\/(circle|maskable)\.png$/;
const LOGO_PROBE_TTL_MS = 60_000;
const LOGO_MAX_BYTES = 512 * 1024;
const MAGICK_TIMEOUT_MS = 5000;
const MAGICK_INPUT = {
  'image/png': 'png:-',
  'image/jpeg': 'jpeg:-',
  'image/webp': 'webp:-',
};
const logoProbes = new Map();
const pwaIcons = new Map();
const pwaIconJobs = new Map();

// A logo image's pixel size, read from its bytes: PNG IHDR, JPEG SOF, or WebP
// VP8 / VP8L / VP8X header. Returns null when the image cannot be sized.
const imageSize = (buf, type) => {
  if (type === 'image/png') {
    if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (type === 'image/jpeg') {
    let at = 2;
    while (at + 9 < buf.length) {
      if (buf[at] !== 0xff) return null;
      const marker = buf[at + 1];
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      )
        return {
          height: buf.readUInt16BE(at + 5),
          width: buf.readUInt16BE(at + 7),
        };
      if (
        marker === 0xd8 ||
        marker === 0x01 ||
        (marker >= 0xd0 && marker <= 0xd7)
      ) {
        at += 2;
        continue;
      }
      at += 2 + buf.readUInt16BE(at + 2);
    }
    return null;
  }
  if (type === 'image/webp') {
    if (buf.length < 30 || buf.toString('ascii', 0, 4) !== 'RIFF') return null;
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X')
      return {
        width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)),
        height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16)),
      };
    if (chunk === 'VP8 ')
      return {
        width: buf.readUInt16LE(26) & 0x3fff,
        height: buf.readUInt16LE(28) & 0x3fff,
      };
    if (chunk === 'VP8L') {
      const bits = buf.readUInt32LE(21);
      return {
        width: 1 + (bits & 0x3fff),
        height: 1 + ((bits >> 14) & 0x3fff),
      };
    }
    return null;
  }
  return null;
};

const probeLogo = (otherHost, port, workspace) => {
  const key = `${otherHost}:${port}/${workspace}`;
  const cached = logoProbes.get(key);
  if (cached && cached.expiresAt > Date.now())
    return Promise.resolve(cached.logo);
  return new Promise((resolve) => {
    let settled = false;
    const remember = (logo) => {
      if (settled) return;
      settled = true;
      logoProbes.set(key, { logo, expiresAt: Date.now() + LOGO_PROBE_TTL_MS });
      resolve(logo);
    };
    const src = `${LOGO_PATH}/${workspace}`;
    const probe = http.request(
      {
        host: otherHost,
        port,
        path: src,
        method: 'GET',
      },
      (up) => {
        const type = String(up.headers['content-type'] || '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        if (up.statusCode !== 200 || !type) {
          up.resume();
          remember(null);
          return;
        }
        const chunks = [];
        let size = 0;
        up.on('data', (chunk) => {
          size += chunk.length;
          if (size > LOGO_MAX_BYTES) {
            up.destroy();
            remember(null);
            return;
          }
          chunks.push(chunk);
        });
        up.on('end', () => {
          if (type === 'image/svg+xml') {
            remember({ src, sizes: 'any', type, square: false });
            return;
          }
          const bytes = Buffer.concat(chunks);
          const dims = imageSize(bytes, type);
          if (!dims || !dims.width || !dims.height) {
            remember(null);
            return;
          }
          remember({
            src,
            sizes: `${dims.width}x${dims.height}`,
            type,
            square: dims.width === dims.height,
            dims,
            bytes,
          });
        });
      },
    );
    probe.setTimeout(2000, () => {
      remember(null);
      probe.destroy();
    });
    probe.on('error', () => remember(null));
    probe.end();
  });
};

// Run ImageMagick over the logo bytes on stdin and resolve its PNG stdout.
// Rejects on a non-zero exit, a spawn error, or the timeout.
const magick = (args, input) =>
  new Promise((resolve, reject) => {
    const child = spawn('magick', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    const timer = setTimeout(() => child.kill('SIGKILL'), MAGICK_TIMEOUT_MS);
    const settle = (fn, value) => {
      clearTimeout(timer);
      fn(value);
    };
    child.on('error', (e) => settle(reject, e));
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('close', (code) =>
      code === 0
        ? settle(resolve, Buffer.concat(out))
        : settle(
            reject,
            new Error(
              `magick exited ${code}: ${Buffer.concat(err).toString().trim()}`,
            ),
          ),
    );
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });

// Scale the artwork to 80% about the centre with the logo's edge colours
// replicated outward, then either leave it opaque (maskable) or cut it to an
// anti-aliased circle with transparent corners (any).
const buildPwaIcon = (logo, variant) => {
  const { width: W, height: H } = logo.dims;
  const args = [
    MAGICK_INPUT[logo.type] || 'png:-',
    '-alpha',
    'off',
    '-virtual-pixel',
    'edge',
    '-distort',
    'SRT',
    `${W / 2},${H / 2} 0.8 0`,
    '-alpha',
    'off',
  ];
  if (variant === 'circle') {
    const N = 4 * Math.max(W, H);
    const centre = N / 2 - 0.5;
    const radius = N / 2 - 1;
    args.push(
      '(',
      '-size',
      `${N}x${N}`,
      'xc:black',
      '-fill',
      'white',
      '-draw',
      `circle ${centre},${centre} ${centre},${centre - radius}`,
      '-resize',
      `${W}x${H}`,
      ')',
      '-alpha',
      'off',
      '-compose',
      'CopyOpacity',
      '-composite',
    );
  }
  args.push('png:-');
  return magick(args, logo.bytes);
};

// A generated icon, cached for a minute. A failed build is cached as null for
// the same minute so a broken ImageMagick does not re-run on every request.
const pwaIcon = (otherHost, port, workspace, logo, variant) => {
  const key = `${otherHost}:${port}/${workspace}/${variant}`;
  const cached = pwaIcons.get(key);
  if (cached && cached.expiresAt > Date.now())
    return Promise.resolve(cached.bytes);
  const running = pwaIconJobs.get(key);
  if (running) return running;
  const job = buildPwaIcon(logo, variant)
    .catch((e) => {
      console.error(
        chalk.red(`[pwa-icon] ${workspace}/${variant} -> ${e.message}`),
      );
      return null;
    })
    .then((bytes) => {
      pwaIcons.set(key, {
        bytes,
        expiresAt: Date.now() + LOGO_PROBE_TTL_MS,
      });
      pwaIconJobs.delete(key);
      return bytes;
    });
  pwaIconJobs.set(key, job);
  return job;
};

const overrideManifest = async (manifest, override, otherHost, port) => {
  const out = { ...manifest };
  if (override.name) out.name = override.name;
  if (override.short_name) out.short_name = override.short_name;
  if (override.workspace) {
    const logo = await probeLogo(otherHost, port, override.workspace);
    if (logo) {
      const logoIcon = {
        src: logo.src,
        sizes: logo.sizes,
        purpose: 'any',
        type: logo.type,
      };
      const icons = Array.isArray(out.icons) ? out.icons : [];
      if (logo.square) {
        const canGenerate = Boolean(logo.bytes && logo.dims);
        const generated = canGenerate
          ? await Promise.all([
              pwaIcon(otherHost, port, override.workspace, logo, 'circle'),
              pwaIcon(otherHost, port, override.workspace, logo, 'maskable'),
            ])
          : [null, null];
        if (generated[0] && generated[1]) {
          const src = (variant) =>
            `${PWA_ICON_PATH}/${override.workspace}/${variant}.png`;
          out.icons = [
            {
              src: src('circle'),
              sizes: logo.sizes,
              purpose: 'any',
              type: 'image/png',
            },
            {
              src: src('maskable'),
              sizes: logo.sizes,
              purpose: 'maskable',
              type: 'image/png',
            },
          ];
        } else {
          out.icons = [logoIcon];
        }
      } else if (
        !icons.some((existing) => existing && existing.src === logo.src)
      ) {
        out.icons = [logoIcon, ...icons];
      }
    }
  }
  return out;
};

// Serve `/__pwa-icon/<workspace>/<circle|maskable>.png` for a configured host.
// The icon is built (or read from cache) from the upstream logo; any failure
// answers 404 so the manifest keeps the plain logo fallback.
const servePwaIcon = async (req, res, port, otherHost, workspace, variant) => {
  let bytes = null;
  try {
    const logo = await probeLogo(otherHost, port, workspace);
    if (logo && logo.square && logo.bytes && logo.dims)
      bytes = await pwaIcon(otherHost, port, workspace, logo, variant);
  } catch {
    bytes = null;
  }
  if (!bytes) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'image/png',
    'Cache-Control': 'public, max-age=3600',
    'Content-Length': bytes.length,
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(req.method === 'HEAD' ? undefined : bytes);
};

const serveManifest = (req, res, port, otherHost, override) => {
  const upstream = http.request(
    {
      host: otherHost,
      port,
      path: req.url,
      method: 'GET',
      headers: { host: req.headers.host || 'localhost' },
    },
    (up) => {
      if (up.statusCode !== 200) {
        res.writeHead(up.statusCode || 502, up.headers);
        up.pipe(res);
        return;
      }
      let body = '';
      up.setEncoding('utf8');
      up.on('data', (chunk) => {
        body += chunk;
      });
      up.on('end', async () => {
        let manifest;
        try {
          manifest = JSON.parse(body);
        } catch {
          res.writeHead(200, { 'Content-Type': 'application/manifest+json' });
          res.end(body);
          return;
        }
        let rewritten;
        try {
          rewritten = await overrideManifest(
            manifest,
            override,
            otherHost,
            port,
          );
        } catch {
          rewritten = manifest;
        }
        const json = JSON.stringify(rewritten, null, '\t');
        res.writeHead(200, {
          'Content-Type': 'application/manifest+json',
          'Cache-Control':
            up.headers['cache-control'] || 'public, max-age=86400',
          'Content-Disposition': 'inline',
          'X-Content-Type-Options': 'nosniff',
          'Content-Length': Buffer.byteLength(json),
        });
        res.end(req.method === 'HEAD' ? undefined : json);
      });
    },
  );
  upstream.on('error', () => {
    proxy.web(req, res, { target: { host: otherHost, port } });
  });
  upstream.end();
};

const serveHtml = (req, res, port, otherHost) => {
  const headers = { ...req.headers };
  delete headers['accept-encoding'];
  const upstream = http.request(
    {
      host: otherHost,
      port,
      path: req.url,
      method: 'GET',
      headers,
    },
    (up) => {
      const type = up.headers['content-type'] || '';
      if (
        up.statusCode !== 200 ||
        !type.includes('text/html') ||
        up.headers['content-encoding']
      ) {
        res.writeHead(up.statusCode || 502, up.headers);
        up.pipe(res);
        return;
      }
      let body = '';
      up.setEncoding('utf8');
      up.on('data', (chunk) => {
        body += chunk;
      });
      up.on('end', () => {
        const html = rewriteManifestLink(body);
        const out = { ...up.headers };
        delete out['transfer-encoding'];
        out['content-length'] = Buffer.byteLength(html);
        res.writeHead(200, out);
        res.end(req.method === 'HEAD' ? undefined : html);
      });
    },
  );
  upstream.on('error', () => {
    proxy.web(req, res, { target: { host: otherHost, port } });
  });
  upstream.end();
};

const server = https.createServer(options, (req, res) => {
  if (!authorized(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="webterm"' });
    res.end('Unauthorized');
    return;
  }
  // Answer CORS preflight in the proxy: the backend file server 405s OPTIONS.
  const corsHeaders = corsHeadersFor(req);
  if (corsHeaders && req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders);
    res.end();
    return;
  }
  const [port, mapFrom, otherHost = '127.0.0.1'] = getPort(req);
  if (typeof port === 'number') {
    const override = manifestOverrides[getHost(req)];
    if ((req.method === 'GET' || req.method === 'HEAD') && override) {
      const route = getRoute(req);
      const iconMatch = route.match(PWA_ICON_ROUTE);
      if (iconMatch && override.workspace === iconMatch[1]) {
        servePwaIcon(req, res, port, otherHost, iconMatch[1], iconMatch[2]);
        return;
      }
      if (route === '/manifest.webmanifest') {
        serveManifest(req, res, port, otherHost, override);
        return;
      }
      if (route === '/' || (req.headers.accept || '').includes('text/html')) {
        serveHtml(req, res, port, otherHost);
        return;
      }
    }
    console.log('https', getHost(req), getRoute(req));
    proxy.web(req, res, { target: { host: otherHost, port } });
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Unmapped url: ' + mapFrom);
});

server.on('upgrade', (req, res) => {
  if (!authorized(req)) {
    res.write(
      'HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="webterm"\r\n\r\n',
    );
    res.destroy();
    return;
  }
  const [port, mapFrom, otherHost = '127.0.0.1'] = getPort(req);
  if (typeof port === 'number') {
    console.log('wss', getHost(req), getRoute(req));
    proxy.ws(req, res, { target: { host: otherHost, port } });
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Unmapped url: ' + mapFrom);
});

server.listen(443);
console.log(chalk.green('✓ Server started'));
