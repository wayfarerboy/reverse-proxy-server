# Reverse proxy server

This is a simple reverse proxy server that forwards requests, dependent on the port number, to a specified server.

## Installation

Install the required packages:
`npm install`

Install `certbot`:
`sudo apt-get install certbot`

## Configuration

Copy `config.example.json` to `config.json` and adjust the configuration to your needs. You can add as many domains as you want. The `etcPath` value should be the path to the `etc` directory containing the `certbot` certificates.

## Per-host manifest labels and install icon

Installed web apps are scoped to their origin, so each host can give the
browser a manifest with its own `name`, `short_name` and install icon. Add a
`manifests` entry to `config.mjs` keyed by host name (no port; the rest of the
manifest still comes from the upstream server):

```js
manifests: {
  'ask.example.org': {
    name: 'Ask Example',
    short_name: 'Example',
    workspace: '00000000-0000-0000-0000-000000000000',
  },
},
```

The optional `workspace` is a Pi Roam workspace id. When set, the proxy reads
`/x/colab.branding/logo/<workspace>` on the upstream Pi Roam server, and when
that answers 200 it builds the host's install icon from that logo. A square
raster logo becomes two icons served by the proxy at the logo's real pixel size
(read from the PNG/JPEG/WebP bytes; a raster icon declared `sizes: "any"`
cannot be the install icon because Chrome parses it as 0x0 and stores a 0px
icon):

- `purpose: "maskable"`, `GET /__pwa-icon/<workspace>/maskable.png` - the
  artwork scaled to the central 80% safe zone with the logo's edge colours
  replicated outward, fully opaque. Android fills the launcher mask edge-to-edge
  only for a maskable icon; an `any`-only icon gets shrunk onto a white circular
  badge.
- `purpose: "any"`, `GET /__pwa-icon/<workspace>/circle.png` - the same shrunk
  and edge-extended art cut to a circle with anti-aliased transparent corners.

Both replace Pi Roam's own icons, because Chrome installs the best size match
and Pi Roam's 512 would beat a 256px logo in the any-purpose set (and its
maskable 512 wins the maskable branch macOS prefers). A non-square logo is only
added alongside Pi Roam's icons, since a trusted icon must be square. The probe,
the logo bytes and the generated icons are cached for a minute; a 404,
unreachable upstream or failed ImageMagick build falls back to declaring the
logo itself as the single `any` icon. Building the icons needs ImageMagick
(`magick`) on the PATH. Only
`GET`/`HEAD /manifest.webmanifest` on a listed host is
rewritten, and the page HTML of a listed host has its
`/manifest.webmanifest?v=N` link rewritten to the proxy's own
`MANIFEST_LINK_VERSION` (in `server.mjs`, `6` today) so browsers fetch the
override instead of the manifest they cached under Pi Roam's version; other
paths and hosts proxy as usual. Bump `MANIFEST_LINK_VERSION` whenever a host's
manifest override changes. Restart the server to pick up the change.

Two red-capable checks, both requiring the proxy running and ImageMagick:

- `scripts/check-pwa-icons.mjs [host]` reads the live manifest, downloads the
  maskable and circle icons and compares them with the upstream logo: the
  maskable icon fully opaque with the logo's corner colours edge-extended and
  the artwork shrunk, the circle icon with transparent corners, opaque centre,
  anti-aliased edge and an interior matching the maskable icon. Exit 0 green, 1
  red.
- `scripts/check-install-icon.mjs [host]` mirrors the live manifest's icon
  declarations on a localhost fixture with solid-colour images and installs it
  with Chrome's `PWA.install`, then reads the icon Chrome stored under the
  throwaway profile's `Trusted Icons` (the icon the installed app shows). Exit 0
  means the logo won, 1 means it did not. Requires Google Chrome.

## Running the server

Add the server to `pm2` for automatic restarts (in this instance, we name the pm2 process `reverse-proxy`):

`pm2 start server.js --name reverse-proxy`

## Add a new domain

To add a new domain:

1. Add a new key (domain) and value (port number) to the `domains` object in the `config.json` file.
2. Create an SSL certificate for the new domain with certbot: `certbot certonly --standalone -d example.com`
3. Restart the server with `pm2 restart reverse-proxy` (or whatever you named the pm2 process).
