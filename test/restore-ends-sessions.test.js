'use strict';
// What restoring a backup does to the people logged in.
//
// A backup is the whole database, and that includes the tables of who may come
// in: sessions, OAuth access and refresh tokens, and authorization codes not yet
// exchanged. Restoring it put every one of those rows back. A worker deleted
// after the backup was taken had their cookie answered with 401 in the morning;
// after the restore it worked again, and a 30-day refresh token revoked by a
// password change came back with it.
//
// So the restore route now ends all of them, for everybody, and clears the
// CalDAV password cache, which can still hold a password the backup does not.
// The admin who restored gets a fresh session under the same name, if the
// backup knows that name, so the page that sent the restore stays logged in.
// Passwords, app passwords and the MCP token are secrets rather than grants:
// they stay as the backup has them, and the answer says so.
//
// All names and values here are invented.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../db.js');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const SRC = quelle('server.js');

function tmpDb() {
  const p = path.join(
    os.tmpdir(),
    'mt_restore_creds_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.db'
  );
  return { path: p, db: db.openDb(p) };
}

// A database as a backup would bring it back: two accounts, each with a
// session, both kinds of OAuth token, a code, and an app password.
function wieAusDemBackup(d) {
  const ids = {};
  for (const [name, role] of [
    ['erika', 'admin'],
    ['max', 'user']
  ]) {
    db.createUser(d, name, 'ein langes Testpasswort ' + name, role);
    const id = db.getUserByUsername(d, name).id;
    ids[name] = id;
    db.createSession(d, id);
    db.createOAuthToken(d, {
      token: 'access-' + name,
      tokenType: 'access',
      clientId: 'c-' + name,
      userId: id,
      expiresInSeconds: 3600
    });
    db.createOAuthToken(d, {
      token: 'refresh-' + name,
      tokenType: 'refresh',
      clientId: 'c-' + name,
      userId: id,
      expiresInSeconds: 30 * 24 * 3600
    });
    db.createOAuthCode(d, {
      code: 'code-' + name,
      clientId: 'c-' + name,
      userId: id,
      redirectUri: 'http://127.0.0.1:9999/cb',
      codeChallenge: 'x'.repeat(43)
    });
    db.createCaldavAppPassword(d, id, 'Telefon');
  }
  return ids;
}

const zaehlen = (d, tabelle) => d.prepare('SELECT COUNT(*) n FROM ' + tabelle).get().n;

describe('db.revokeAllCredentials', () => {
  let d, p;
  beforeEach(() => {
    ({ db: d, path: p } = tmpDb());
    wieAusDemBackup(d);
  });
  afterEach(() => {
    d.close();
    fs.rmSync(p, { force: true });
  });

  it('ends every session, token and code, for every account', () => {
    db.revokeAllCredentials(d);
    assert.equal(zaehlen(d, 'sessions'), 0);
    assert.equal(zaehlen(d, 'oauth_tokens'), 0);
    assert.equal(zaehlen(d, 'oauth_codes'), 0);
    assert.equal(db.getOAuthRefreshToken(d, 'refresh-max'), null, 'the 30-day refresh token is the one that matters');
  });

  it('keeps the accounts and the app passwords, which the answer names instead', () => {
    db.revokeAllCredentials(d);
    assert.equal(zaehlen(d, 'users'), 2);
    assert.equal(zaehlen(d, 'caldav_app_passwords'), 2);
  });
});

describe('endSessionsAfterRestore', () => {
  let d, p, ids, cacheGeleert, cookies;

  function laden() {
    return new Function(
      'db',
      'database',
      'clearCaldavAuthCache',
      'setSessionCookie',
      hebeFunktion('endSessionsAfterRestore', SRC) + '\nreturn endSessionsAfterRestore;'
    )(
      db,
      d,
      () => cacheGeleert++,
      (res, token) => cookies.push(token)
    );
  }

  beforeEach(() => {
    ({ db: d, path: p } = tmpDb());
    ids = wieAusDemBackup(d);
    cacheGeleert = 0;
    cookies = [];
  });
  afterEach(() => {
    d.close();
    fs.rmSync(p, { force: true });
  });

  it('ends what the backup brought back and keeps the restoring admin logged in', () => {
    const r = laden()({ authUser: { user_id: 99, username: 'erika', role: 'admin' } }, {});
    assert.deepEqual(r, { loggedIn: true });
    assert.equal(cacheGeleert, 1, 'the CalDAV cache can still hold a password the backup does not');
    assert.equal(zaehlen(d, 'oauth_tokens'), 0);
    assert.equal(zaehlen(d, 'oauth_codes'), 0);
    assert.equal(cookies.length, 1);
    const neu = db.getSession(d, cookies[0]);
    assert.ok(neu, 'the fresh cookie resolves');
    assert.equal(neu.username, 'erika');
    assert.equal(neu.user_id, ids.erika, 'the account of that name in the restored database, not the old id');
    assert.equal(zaehlen(d, 'sessions'), 1, 'and it is the only session left');
  });

  it('logs the admin out too when the backup has no account of that name', () => {
    const r = laden()({ authUser: { user_id: 3, username: 'musterfrau', role: 'admin' } }, {});
    assert.deepEqual(r, { loggedIn: false });
    assert.equal(cookies.length, 0);
    assert.equal(zaehlen(d, 'sessions'), 0);
  });
});

describe('the restore route', () => {
  const route = (() => {
    const a = SRC.indexOf("req.url.startsWith('/api/backup/restore')");
    const b = SRC.indexOf('// POST /api/print ', a);
    assert.ok(a > 0 && b > a, 'the restore route has moved');
    return SRC.slice(a, b);
  })();

  it('ends the sessions once the swap has succeeded, and only then', () => {
    const tausch = route.indexOf('swapRestoredDatabase(tmpPath)');
    const fehlschlag = route.indexOf('if (!getauscht.ok)', tausch);
    const beenden = route.indexOf('endSessionsAfterRestore(req, res)');
    assert.ok(tausch > 0 && fehlschlag > tausch, 'the swap has moved');
    assert.ok(beenden > fehlschlag, 'a refused swap keeps the database it had, and its sessions with it');
    assert.ok(beenden < route.indexOf('jsonOk(res', beenden), 'the fresh cookie has to go out with the answer');
  });

  it('tells the admin what the backup brought back', () => {
    assert.match(route, /credentialsFromBackup: \['passwords', 'caldavAppPasswords', 'mcpToken'\]/);
    assert.match(route, /loggedIn: /);
  });

  it('leaves swapRestoredDatabase alone', () => {
    assert.doesNotMatch(hebeFunktion('swapRestoredDatabase', SRC), /endSessionsAfterRestore|revokeAllCredentials/);
  });
});
