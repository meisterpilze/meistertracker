'use strict';
// Changing your own password goes through the login's throttles.
//
// PATCH /api/auth/password checks the current password with scrypt. It sits
// behind a session, but a stolen session is exactly who would guess there, and
// the route had only a length cap: no per-source lock, no per-account wait, no
// hashing budget, and a wrong guess was not counted anywhere. Someone holding a
// session could try the real password at the rate limiter's 300 a minute and
// find it, which the session alone does not give them.
//
// The login throttle block and the route are cut out of server.js and run
// together; the database is a stand-in that counts the hashes.
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const SRC = quelle('server.js');

function laden() {
  const start = SRC.indexOf('const LOGIN_MAX_ATTEMPTS');
  const endeRe =
    /function clearLoginAttemptsPerUser\(username\) \{\r?\n {2}loginAttemptsPerUser\.delete\(username\);\r?\n\}/;
  const ende = SRC.match(endeRe);
  assert.ok(start >= 0 && ende && ende.index > start, 'the login throttle block has moved');
  const von = SRC.indexOf('  // PATCH /api/auth/password');
  const bis = SRC.indexOf('  // PATCH /api/users/:id/password', von);
  assert.ok(von > 0 && bis > von, 'the password route has moved');

  const zaehler = { verify: 0, geaendert: 0 };
  const ERIKA = { id: 1, username: 'erika', hash: 'h', salt: 's' };
  const db = {
    getUserByUsername: (database, name) => (name === 'erika' ? ERIKA : null),
    verifyPassword: (hash, salt, pw) => {
      zaehler.verify++;
      return pw === 'richtig-geheim';
    },
    hashPassword: () => ({ salt: 'neu', hash: 'neu' }),
    updateUserPassword: () => {
      zaehler.geaendert++;
    },
    revokeUserCredentials: () => {},
    createSession: () => 'token',
    isSafeError: () => false
  };
  const handle = new Function(
    'db',
    'log',
    'setInterval',
    `
    const database = null;
    const PASSWORD_MAX_LENGTH = 1024;
    const clearCaldavAuthCache = () => {};
    const setSessionCookie = () => {};
    const sendUnauthorized = (res) => jsonErr(res, 401, 'unauthorized');
    const checkAuth = (req) => req.session || null;
    function jsonBody(req, res, cb) {
      cb(null, JSON.parse(req.rohBody));
    }
    ${hebeFunktion('jsonOk', SRC)}
    ${hebeFunktion('jsonErr', SRC)}
    ${hebeFunktion('safeErr', SRC)}
    ${SRC.slice(start, ende.index + ende[0].length)}
    return function (req, res, url, clientIP) {
      ${SRC.slice(von, bis)}
      return false;
    };`
  )(
    db,
    () => {},
    () => ({ unref: () => {} })
  );
  return { handle, zaehler };
}

function anfrage(handle, body, ip = '192.0.2.10') {
  const req = Object.assign(new EventEmitter(), {
    method: 'PATCH',
    url: '/api/auth/password',
    headers: {},
    session: { user_id: 1, username: 'erika', role: 'user' },
    rohBody: JSON.stringify(body)
  });
  return new Promise((fertig) => {
    let status = null;
    const kopf = {};
    const res = {
      setHeader(k, v) {
        kopf[k] = v;
      },
      writeHead(code, h) {
        status = code;
        Object.assign(kopf, h || {});
        return res;
      },
      end(t) {
        let json = null;
        try {
          json = JSON.parse(t);
        } catch {
          /* no JSON */
        }
        fertig({ status, json, kopf });
      }
    };
    handle(req, res, '/api/auth/password', ip);
  });
}

const falsch = (i) => ({ currentPassword: 'geraten-' + i, newPassword: 'ganz-neues-passwort' });

describe('PATCH /api/auth/password', () => {
  let t;
  beforeEach(() => {
    t = laden();
  });

  it('stops guessing the current password after a few wrong tries, without hashing', async () => {
    const antworten = [];
    for (let i = 0; i < 12; i++) antworten.push((await anfrage(t.handle, falsch(i))).status);
    assert.equal(antworten[0], 401);
    assert.ok(antworten.includes(429), 'never throttled: ' + antworten.join(','));
    assert.ok(t.zaehler.verify <= 5, 'hashed ' + t.zaehler.verify + ' guesses');
    const gesperrt = await anfrage(t.handle, falsch(99));
    assert.equal(gesperrt.status, 429);
    assert.ok(gesperrt.json && typeof gesperrt.json.error === 'string' && gesperrt.json.error.length > 0);
    assert.doesNotMatch(gesperrt.json.error, /Error|stack|at /);
  });

  it('then refuses even the right password from that address until the lock is over', async () => {
    for (let i = 0; i < 5; i++) await anfrage(t.handle, falsch(i));
    const a = await anfrage(t.handle, { currentPassword: 'richtig-geheim', newPassword: 'ganz-neues-passwort' });
    assert.equal(a.status, 429);
    assert.equal(t.zaehler.geaendert, 0);
  });

  it('still changes the password for the right current one', async () => {
    const a = await anfrage(t.handle, { currentPassword: 'richtig-geheim', newPassword: 'ganz-neues-passwort' });
    assert.equal(a.status, 200, JSON.stringify(a.json));
    assert.equal(t.zaehler.geaendert, 1);
  });
});
