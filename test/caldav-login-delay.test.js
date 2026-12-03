'use strict';
// Where a CalDAV request waits for its account's penalty.
//
// S-19 gives an account with repeated wrong passwords a wait before its next
// password check, and every waiting request counts against
// LOGIN_DELAY_MAX_PENDING, which all logins share. Past it, a login for a
// penalised account is answered 429 at once, the real admin's included.
//
// The /caldav branch of handleRequest applied that wait first, before
// handleCaldav had asked anything: whether CalDAV is on at all, whether the
// address is locked, whether it may still buy a hash. Anybody could therefore
// park the shared allowance full of requests for a chosen account, from one
// address and with CalDAV switched off, and the account's owner got 429 on the
// login page for as long as they kept it full. /api/auth/login has always
// taken its hashing token first, so one address can only park its own few.
//
// So handleCaldav now applies the wait itself, after its checks and after the
// token, and hands the token back when the wait is refused.
//
// server.js listens on require, so the branch and handleCaldav are lifted out
// of its source and run against the real throttle block.
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const SRC = quelle('server.js');

function abschnitt(von, bis) {
  const a = SRC.indexOf(von);
  const b = SRC.indexOf(bis, a);
  assert.ok(a > 0 && b > a, 'section "' + von + '" has moved');
  return SRC.slice(a, b);
}

// The throttle block, as test/login-kdf-budget.test.js lifts it.
function drosselBlock() {
  const start = SRC.indexOf('const LOGIN_MAX_ATTEMPTS');
  const ende = SRC.match(
    /function clearLoginAttemptsPerUser\(username\) \{\r?\n {2}loginAttemptsPerUser\.delete\(username\);\r?\n\}/
  );
  assert.ok(start >= 0 && ende && ende.index > start, 'the login throttle block has moved');
  return SRC.slice(start, ende.index + ende[0].length);
}

// Every function handleCaldav calls on the way to its first answer. The ones
// that only exist on the far side of a correct password are stubs.
function laden({ enabled, korrekt }) {
  const zweiteHaelfte = /^function caldavLogin\(/m.test(SRC) ? hebeFunktion('caldavLogin', SRC) : '';
  return new Function(
    'db',
    'database',
    'log',
    'setInterval',
    'setTimeout',
    'checkCaldavAuth',
    `
    const USERNAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
    const getClientIP = (req) => req.socket.remoteAddress;
    const sanitizePart = (s) => s;
    const protocol = 'https';
    const TRUST_PROXY = false;
    ${hebeFunktion('requestIsHttps', SRC)}
    ${drosselBlock()}
    ${hebeFunktion('extractBasicAuthUsername', SRC)}
    ${hebeFunktion('handleCaldav', SRC)}
    ${zweiteHaelfte}
    function route(req, res) {
      ${abschnitt('// ── CalDAV requests ──', '// ── OAuth 2.0 well-known endpoints')}
      return false;
    }
    return { route, recordLoginFailurePerUser, takeLoginKdfToken, pending: () => loginDelaysPending, LOGIN_DELAY_MAX_PENDING, LOGIN_KDF_BURST };
    `
  )(
    { readCaldavConfig: () => ({ enabled }), caldavSlug: (u) => u },
    {},
    () => {},
    () => ({ unref() {} }),
    // A wait is held, not run: what matters is how many are pending.
    () => 0,
    (req) => (korrekt && req.headers.authorization === korrekt ? { username: 'erika', role: 'admin' } : false)
  );
}

const basic = (u, p) => 'Basic ' + Buffer.from(u + ':' + p).toString('base64');

// One request, and what has been answered so far. `fertig` says whether it
// was answered synchronously, before any wait.
function anfrage(t, adresse, auth, method = 'PROPFIND') {
  const req = Object.assign(new EventEmitter(), {
    method,
    url: '/caldav/',
    headers: { authorization: auth, host: 'localhost', depth: '0' },
    socket: { encrypted: true, remoteAddress: adresse }
  });
  const res = {
    status: null,
    headersSent: false,
    setHeader() {},
    writeHead(code) {
      this.status = code;
      this.headersSent = true;
    },
    end() {
      this.fertig = true;
    }
  };
  t.route(req, res);
  return res;
}

describe('the CalDAV branch and the shared wait', () => {
  let t;
  beforeEach(() => {
    t = laden({ enabled: false });
    // An account somebody has already guessed at: past LOGIN_DELAY_AFTER.
    for (let i = 0; i < 12; i++) t.recordLoginFailurePerUser('erika');
  });

  it('answers 503 at once when CalDAV is off, and parks nothing', () => {
    for (let i = 0; i < 70; i++) {
      const res = anfrage(t, '198.51.100.7', basic('erika', 'falsch' + i));
      assert.equal(res.status, 503, 'request ' + i);
    }
    assert.equal(t.pending(), 0, 'no request may wait for an account on a door that is closed');
  });

  it('lets one address park no more than its hashing budget', () => {
    t = laden({ enabled: true });
    for (let i = 0; i < 12; i++) t.recordLoginFailurePerUser('erika');
    const antworten = [];
    for (let i = 0; i < t.LOGIN_DELAY_MAX_PENDING; i++) {
      antworten.push(anfrage(t, '198.51.100.7', basic('erika', 'falsch' + i)));
    }
    assert.ok(t.pending() <= t.LOGIN_KDF_BURST, t.pending() + ' requests from one address are waiting');
    assert.equal(antworten.filter((r) => r.status === 429).length, t.LOGIN_DELAY_MAX_PENDING - t.pending());
  });

  it('keeps room in the shared allowance for the account owner elsewhere', () => {
    t = laden({ enabled: true });
    for (let i = 0; i < 12; i++) t.recordLoginFailurePerUser('erika');
    for (let i = 0; i < t.LOGIN_DELAY_MAX_PENDING; i++) anfrage(t, '198.51.100.7', basic('erika', 'falsch' + i));
    // The owner's own request is not refused for want of room; it waits its
    // turn like any other login for this account.
    const res = anfrage(t, '203.0.113.20', basic('erika', 'richtig'));
    assert.notEqual(res.status, 429);
    assert.ok(t.pending() > 0);
  });

  it('gives the token back when the wait is refused', () => {
    t = laden({ enabled: true });
    for (let i = 0; i < 12; i++) t.recordLoginFailurePerUser('erika');
    // Fill the shared allowance from many addresses, one request each.
    for (let i = 0; t.pending() < t.LOGIN_DELAY_MAX_PENDING; i++) {
      anfrage(t, '198.51.100.' + (i + 1), basic('erika', 'falsch'));
    }
    const res = anfrage(t, '203.0.113.20', basic('erika', 'richtig'));
    assert.equal(res.status, 429);
    let n = 0;
    while (t.takeLoginKdfToken('203.0.113.20')) n++;
    assert.equal(n, t.LOGIN_KDF_BURST, 'a refused wait hashed nothing, so it may cost nothing');
  });
});

describe('the order inside handleCaldav', () => {
  const f = () => hebeFunktion('handleCaldav', SRC);

  it('asks whether CalDAV is on, then for a hash, then waits', () => {
    const quelltext = f();
    const an = quelltext.indexOf('caldavCfg.enabled');
    const token = quelltext.indexOf('takeLoginKdfToken(caldavIP)');
    const warten = quelltext.indexOf('afterLoginDelay(');
    assert.ok(an > 0 && token > an && warten > token, 'the checks come before the wait');
  });

  it('is the only place the CalDAV branch waits', () => {
    const zweig = abschnitt('// ── CalDAV requests ──', '// ── OAuth 2.0 well-known endpoints');
    assert.doesNotMatch(zweig, /afterLoginDelay/);
  });
});
