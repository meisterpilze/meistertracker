'use strict';
// CalDAV behind a reverse proxy (DEPLOYMENT.md Path B).
//
// handleCaldav turns Basic auth over plain HTTP away, so a password does not
// cross the network in the clear. It asked the socket: `req.socket.encrypted`.
// Behind nginx the socket is always plain, because nginx ends TLS and talks
// HTTP to the app, so every calendar client got 403 "CalDAV requires HTTPS"
// although it had connected over HTTPS. The cookie and HSTS already asked
// requestIsHttps, which reads X-Forwarded-Proto when TRUST_PROXY is set; now
// CalDAV asks the same.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const SRC = quelle('server.js');

// handleCaldav up to the first check after the HTTPS one: the KDF budget,
// which here always says no. A request that gets past the HTTPS check is
// answered 429, one that does not 403.
function laden({ protocol, TRUST_PROXY }) {
  return new Function(
    'protocol',
    'TRUST_PROXY',
    `
    const db = { readCaldavConfig: () => ({ enabled: true }) };
    const database = {};
    const getClientIP = () => '198.51.100.7';
    const extractBasicAuthUsername = () => null;
    const checkLoginAllowed = () => true;
    const takeLoginKdfToken = () => false;
    ${hebeFunktion('requestIsHttps', SRC)}
    ${hebeFunktion('handleCaldav', SRC)}
    return handleCaldav;
    `
  )(protocol, TRUST_PROXY);
}

function anfrage(handleCaldav, headers, encrypted = false) {
  const req = { method: 'PROPFIND', url: '/caldav/', headers, socket: { encrypted } };
  const res = {
    status: null,
    body: '',
    setHeader() {},
    writeHead(code) {
      this.status = code;
    },
    end(text) {
      this.body = text || '';
    }
  };
  handleCaldav(req, res);
  return res;
}

describe('CalDAV and HTTPS', () => {
  it('lets a client in that reached nginx over HTTPS', () => {
    const h = laden({ protocol: 'http', TRUST_PROXY: true });
    const res = anfrage(h, { host: '<your-name>.duckdns.org', 'x-forwarded-proto': 'https' });
    assert.notEqual(res.status, 403, res.body);
    assert.equal(res.status, 429, 'it went on to the next check');
  });

  it('still turns plain HTTP away behind the proxy', () => {
    const h = laden({ protocol: 'http', TRUST_PROXY: true });
    const res = anfrage(h, { host: '<your-name>.duckdns.org', 'x-forwarded-proto': 'http' });
    assert.equal(res.status, 403);
    assert.equal(res.body, 'CalDAV requires HTTPS');
  });

  it('does not believe the header without TRUST_PROXY', () => {
    const h = laden({ protocol: 'http', TRUST_PROXY: false });
    const res = anfrage(h, { host: '<server-ip>', 'x-forwarded-proto': 'https' });
    assert.equal(res.status, 403);
  });

  it('lets HTTPS in when the app ends TLS itself, and plain HTTP from this machine', () => {
    assert.equal(anfrage(laden({ protocol: 'https', TRUST_PROXY: false }), { host: '<server-ip>' }, true).status, 429);
    assert.equal(anfrage(laden({ protocol: 'http', TRUST_PROXY: false }), { host: 'localhost:3000' }).status, 429);
  });
});
