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

The optional `workspace` is a Pi Roam workspace id. When set, the proxy probes
`/x/colab.branding/logo/<workspace>` on the upstream Pi Roam server, and when
that answers 200 its image type is declared as the first manifest icon
(`sizes: "any"`, `purpose: "any"`), keeping Pi Roam's own icons as fallback.
The probe is cached for a minute; a 404 or unreachable upstream leaves the
icons untouched. Only `GET`/`HEAD /manifest.webmanifest` on a listed host is
rewritten, and the page HTML of a listed host has its
`/manifest.webmanifest?v=N` link rewritten to the proxy's own
`MANIFEST_LINK_VERSION` (in `server.mjs`, `4` today) so browsers fetch the
override instead of the manifest they cached under Pi Roam's version; other
paths and hosts proxy as usual. Bump `MANIFEST_LINK_VERSION` whenever a host's
manifest override changes. Restart the server to pick up the change.

## Running the server

Add the server to `pm2` for automatic restarts (in this instance, we name the pm2 process `reverse-proxy`):

`pm2 start server.js --name reverse-proxy`

## Add a new domain

To add a new domain:

1. Add a new key (domain) and value (port number) to the `domains` object in the `config.json` file.
2. Create an SSL certificate for the new domain with certbot: `certbot certonly --standalone -d example.com`
3. Restart the server with `pm2 restart reverse-proxy` (or whatever you named the pm2 process).
