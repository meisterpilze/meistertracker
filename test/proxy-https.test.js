'use strict';
// Behind a reverse proxy (DEPLOYMENT.md Path B): which requests count as HTTPS,
// and where the app listens.
//
// nginx ends TLS and talks plain HTTP to the app, so `protocol` is 'http' there
// and stays so. Every decision taken from it went the plaintext way: the session
// cookie was a bare `session` without Secure, the __Host- prefix was never used,
// and no Strict-Transport-Security header went out, although every browser
// reached the app over HTTPS. The proxy says so in X-Forwarded-Proto, which the
// app never read.
//
// And the app listened on 0.0.0.0. With TRUST_PROXY set, it takes the client
// address from X-Real-IP, so anybody who could reach port 3000 directly could
// send their own and slip every per-address limit.
//
// Now, with TRUST_PROXY set, X-Forwarded-Proto: https counts as HTTPS for the
// cookie and for HSTS, and HOST defaults to 127.0.0.1. Without TRUST_PROXY
// nothing changes, and the header is not read at all.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const SRC = quelle('server.js');

describe('where the app listens', () => {
  const zeile = (() => {
    const m = SRC.match(/^const HOST =[\s\S]*?;$/m);
    assert.ok(m, 'const HOST has moved');
    return m[0];
  })();
  const host = (env) => new Function('process', 'log', zeile + '\nreturn HOST;')({ env }, () => {});

  it('stays on every interface without a proxy, for the phones in the growing rooms', () => {
    assert.equal(host({}), '0.0.0.0');
    assert.equal(host({ TRUST_PROXY: 'false' }), '0.0.0.0');
  });

  it('listens on loopback only when TRUST_PROXY is set', () => {
    assert.equal(host({ TRUST_PROXY: 'true' }), '127.0.0.1');
    assert.equal(host({ TRUST_PROXY: '1' }), '127.0.0.1');
  });

  it('takes HOST as given, proxy or not', () => {
    assert.equal(host({ TRUST_PROXY: 'true', HOST: '0.0.0.0' }), '0.0.0.0');
    assert.equal(host({ HOST: '127.0.0.1' }), '127.0.0.1');
  });
});

describe('the session cookie', () => {
  function laden(protocol, TRUST_PROXY) {
    return new Function(
      'protocol',
      'TRUST_PROXY',
      `
      const SESSION_TTL_SECONDS = 604800;
      ${[
        'requestIsHttps',
        'sessionCookieName',
        'getSessionToken',
        'cookieFlags',
        'setSessionCookie',
        'clearSessionCookie'
      ]
        .map((n) => hebeFunktion(n, SRC))
        .join('\n')}
      return { requestIsHttps, getSessionToken, setSessionCookie, clearSessionCookie };
      `
    )(protocol, TRUST_PROXY);
  }
  const anfrage = (headers) => ({ headers });
  const antwort = (req) => {
    const res = { req, headers: {}, setHeader: (k, v) => (res.headers[k.toLowerCase()] = v) };
    return res;
  };
  const cookie = (t, headers) => {
    const res = antwort(anfrage(headers));
    t.setSessionCookie(res, 'abc123');
    return res.headers['set-cookie'];
  };

  it('is unchanged without TRUST_PROXY, whatever the header says', () => {
    const http = laden('http', false);
    const c = cookie(http, { 'x-forwarded-proto': 'https' });
    assert.match(c, /^session=abc123; /);
    assert.doesNotMatch(c, /Secure/);
    assert.equal(http.getSessionToken(anfrage({ cookie: 'session=abc123' })), 'abc123');
    const https = laden('https', false);
    assert.match(cookie(https, {}), /^__Host-session=abc123; .*Secure;/);
    assert.equal(https.getSessionToken(anfrage({ cookie: 'session=abc123' })), null);
  });

  it('is __Host- and Secure behind a proxy that says HTTPS', () => {
    const t = laden('http', true);
    const c = cookie(t, { 'x-forwarded-proto': 'https' });
    assert.match(c, /^__Host-session=abc123; HttpOnly; SameSite=Strict; Path=\/; Secure; Max-Age=604800$/);
    // And a bare `session` someone planted over plaintext is not taken.
    assert.equal(t.getSessionToken(anfrage({ 'x-forwarded-proto': 'https', cookie: 'session=abc123' })), null);
    assert.equal(
      t.getSessionToken(anfrage({ 'x-forwarded-proto': 'https', cookie: '__Host-session=abc123' })),
      'abc123'
    );
  });

  it('stays plain behind a proxy that says HTTP, or nothing', () => {
    const t = laden('http', true);
    assert.match(cookie(t, { 'x-forwarded-proto': 'http' }), /^session=abc123; /);
    assert.doesNotMatch(cookie(t, {}), /Secure/);
  });

  it('reads the first value and ignores case', () => {
    const t = laden('http', true);
    assert.equal(t.requestIsHttps(anfrage({ 'x-forwarded-proto': 'HTTPS, http' })), true);
    assert.equal(t.requestIsHttps(anfrage({ 'x-forwarded-proto': 'http, https' })), false);
  });

  it('is cleared with Secure behind a proxy that says HTTPS', () => {
    const t = laden('http', true);
    const res = antwort(anfrage({ 'x-forwarded-proto': 'https' }));
    t.clearSessionCookie(res);
    for (const c of res.headers['set-cookie']) assert.match(c, /Secure;/);
  });

  it('falls back to the transport for a response without its request', () => {
    const t = laden('https', true);
    const res = { headers: {}, setHeader: (k, v) => (res.headers[k.toLowerCase()] = v) };
    t.setSessionCookie(res, 'abc123');
    assert.match(res.headers['set-cookie'], /^__Host-session=/);
  });
});

describe('HSTS and the other cookie', () => {
  it('sends HSTS for a request that came in over HTTPS, through the proxy or not', () => {
    const h = hebeFunktion('handleRequest', SRC);
    assert.match(h, /if \(requestIsHttps\(req\)\) res\.setHeader\('Strict-Transport-Security'/);
  });

  it('marks the shop-connect cookie Secure the same way', () => {
    assert.doesNotMatch(SRC, /mt_oauth=[^\n]*protocol === 'https'/);
    assert.equal((SRC.match(/mt_oauth=[^\n]*requestIsHttps\(req\)/g) || []).length, 2);
  });
});
