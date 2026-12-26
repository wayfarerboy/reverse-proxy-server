import chalk from 'chalk';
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
  console.error(chalk.red(`[proxy] ${host || '?'} ${req.url} -> ${err.message}`));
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
function isMapped(v) { return typeof v === 'number' || (v && typeof v.port === 'number'); }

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
  if (mapped && typeof mapped === 'object') return [mapped.port, hostName, mapped.host];
  return [mapped, hostName];
};

// Per-host PWA manifest labels. Browsers scope an installed web app to its
// origin, so every Ask host installs its own app, but the base manifest calls
// them all "Pi Roam". A host's `manifests` config entry overrides `name` and
// `short_name` on the upstream manifest (the rest of the manifest, icons and
// cache header included, still comes from Pi Roam). Hosts without an entry
// pass through untouched.
const manifestOverrides = config.manifests || {};

const overrideManifest = (manifest, override) => {
  const out = { ...manifest };
  if (override.name) out.name = override.name;
  if (override.short_name) out.short_name = override.short_name;
  return out;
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
      up.on('end', () => {
        let manifest;
        try {
          manifest = JSON.parse(body);
        } catch {
          res.writeHead(200, { 'Content-Type': 'application/manifest+json' });
          res.end(body);
          return;
        }
        const json = JSON.stringify(
          overrideManifest(manifest, override),
          null,
          '\t',
        );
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
    if (
      (req.method === 'GET' || req.method === 'HEAD') &&
      getRoute(req) === '/manifest.webmanifest'
    ) {
      const override = manifestOverrides[getHost(req)];
      if (override) {
        serveManifest(req, res, port, otherHost, override);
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
    res.write('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="webterm"\r\n\r\n');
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
