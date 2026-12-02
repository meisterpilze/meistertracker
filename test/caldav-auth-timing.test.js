'use strict';
// How long CalDAV takes to say no, and what that says about the username.
//
// checkCaldavAuth skipped the password hash when no account had the name, so a
// wrong password for an unknown name came back in 5 ms and one for a real
// account in about 0.8 s: anybody could test usernames over /caldav, CalDAV on
// or not by default. /api/auth/login has hashed against DUMMY_PASSWORD_HASH for
// an unknown name all along; this does the same.
//
// It also decoded every header twice, as UTF-8 and as Latin-1, and hashed for
// each: two scrypt runs for every wrong password, though for ASCII the two
// decodings are the same text. Latin-1 is now only tried when the header holds
// a byte the two decode differently.
//
// The lifted function runs against stubs; what is counted is how often, and
// against what, it hashes.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const SRC = quelle('server.js');
const DUMMY = { hash: 'dummy-hash', salt: 'dummy-salt' };

function laden() {
  const hashes = [];
  const konten = { erika: { id: 1, username: 'erika', hash: 'h-erika', salt: 's-erika' } };
  const db = {
    findCaldavAppPassword: () => null,
    getUserByUsername: (_, u) => konten[u] || null,
    getUserByUsernameCaseInsensitive: (_, u) => konten[String(u).toLowerCase()] || null,
    verifyPassword: (hash, salt, pass) => {
      hashes.push(hash);
      return hash === 'h-erika' && pass === 'Erika-Passwort-12';
    }
  };
  const check = new Function(
    'db',
    'database',
    'crypto',
    'DUMMY_PASSWORD_HASH',
    'DUMMY_PASSWORD_SALT',
    `
    const USERNAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
    const CALDAV_AUTH_CACHE_TTL = 5 * 60 * 1000;
    const CALDAV_AUTH_CACHE_MAX = 200;
    const CALDAV_AUTH_PEPPER = crypto.randomBytes(32);
    const caldavAuthCache = new Map();
    ${hebeFunktion('caldavAuthCacheKey', SRC)}
    ${hebeFunktion('checkCaldavAuth', SRC)}
    return checkCaldavAuth;
    `
  )(db, {}, crypto, DUMMY.hash, DUMMY.salt);
  return { check, hashes };
}

const basic = (roh) => ({ headers: { authorization: 'Basic ' + Buffer.from(roh).toString('base64') } });

describe('checkCaldavAuth', () => {
  it('hashes once for an unknown name, as for a known one', () => {
    const { check, hashes } = laden();
    assert.equal(check(basic('niemand:falsch')), false);
    assert.deepEqual(hashes, [DUMMY.hash], 'an unknown name must cost what a wrong password costs');
  });

  it('hashes once for a wrong password on an ASCII header', () => {
    const { check, hashes } = laden();
    assert.equal(check(basic('erika:falsch')), false);
    assert.deepEqual(hashes, ['h-erika']);
  });

  it('still lets the right password in', () => {
    const { check, hashes } = laden();
    assert.equal(check(basic('erika:Erika-Passwort-12')).username, 'erika');
    assert.equal(hashes.length, 1);
  });

  it('tries Latin-1 when the header has a byte UTF-8 reads differently', () => {
    // "Passwört" sent as Latin-1, the way some clients do without a charset.
    const latin1 = Buffer.concat([Buffer.from('erika:Passw'), Buffer.from([0xf6]), Buffer.from('rt')]);
    const { check, hashes } = laden();
    assert.equal(check({ headers: { authorization: 'Basic ' + latin1.toString('base64') } }), false);
    assert.equal(hashes.length, 2, 'both decodings were tried');
  });

  it('costs the same for an unknown name on such a header', () => {
    const latin1 = Buffer.concat([Buffer.from('niemand:Passw'), Buffer.from([0xf6]), Buffer.from('rt')]);
    const { check, hashes } = laden();
    check({ headers: { authorization: 'Basic ' + latin1.toString('base64') } });
    assert.deepEqual(hashes, [DUMMY.hash, DUMMY.hash]);
  });
});
