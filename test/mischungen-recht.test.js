'use strict';
// Mischungen speichern als eigenes Recht: ein Admin gibt es einzelnen Leuten in
// Admin › Benutzer, ohne sie zum Admin zu machen. Wie can_ship und can_release.
// Alle Namen hier sind erfunden.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('../db.js');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const APP = quelle();
const SERVER = quelle('server.js');

function tmpDb() {
  const p = path.join(os.tmpdir(), 'mt_canmix_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.db');
  return { path: p, db: db.openDb(p) };
}

describe('das Recht in der Datenbank', () => {
  let d;
  let p;
  before(() => {
    ({ db: d, path: p } = tmpDb());
  });
  after(() => {
    d.close();
    fs.unlinkSync(p);
  });

  it('gibt es niemandem von selbst, und es lässt sich geben und nehmen', () => {
    const { salt, hash } = db.hashPassword('beispiel-passwort');
    d.prepare("INSERT INTO users(username,hash,salt,role,created) VALUES('max',?,?,'user',?)").run(
      hash,
      salt,
      new Date().toISOString()
    );
    const id = d.prepare("SELECT id FROM users WHERE username='max'").get().id;
    const row = () => db.listUsers(d).find((u) => u.id === id);
    assert.equal(row().can_mix, 0, 'nobody starts with it');
    db.setUserCanMix(d, id, true);
    assert.equal(row().can_mix, 1);
    db.setUserCanMix(d, id, false);
    assert.equal(row().can_mix, 0, 'and it can be taken back');
  });

  it('gilt für Admins immer und sonst nur mit der 1', () => {
    assert.equal(db.mayMix({ role: 'admin', can_mix: 0 }), true);
    assert.equal(db.mayMix({ role: 'user', can_mix: 1 }), true);
    assert.equal(db.mayMix({ role: 'user', can_mix: 0 }), false);
    assert.equal(db.mayMix({ role: 'user', can_mix: '1' }), false);
    assert.equal(db.mayMix(null), false);
  });
});

describe('der Server', () => {
  it('liest das Recht mit der Sitzung und sagt es dem Telefon', () => {
    assert.match(quelle('db.js'), /u\.can_release, u\.can_mix\n\s+FROM sessions s/);
    assert.match(SERVER, /canMix: db\.mayMix\(session\)/);
  });

  it('prüft es beim Speichern, Umbenennen und Entfernen einer Mischung', () => {
    const i = SERVER.indexOf("if (req.method === 'POST' && req.url === '/api/recipes') {");
    const j = SERVER.indexOf("if (req.method === 'GET' && req.url === '/api/substrate-moisture')", i);
    const block = SERVER.slice(i, j);
    assert.equal((block.match(/requireMixing\(req, res\)/g) || []).length, 3);
    assert.doesNotMatch(block, /requireAdmin\(/);
  });

  it('lässt es nur einen Admin vergeben', () => {
    const i = SERVER.indexOf('// PATCH /api/users/:id');
    const block = SERVER.slice(i, i + 800);
    assert.ok(block.indexOf('requireAdmin(') < block.indexOf('setUserCanMix'));
  });
});

describe('das Telefon', () => {
  it('bietet das Speichern an, wer das Recht hat', () => {
    const darf = (user) =>
      new Function('currentUser', hebeFunktion('wkmDarfSichern', APP) + '\nreturn wkmDarfSichern();')(user);
    assert.equal(darf({ role: 'admin' }), true);
    assert.equal(darf({ role: 'user', canMix: true }), true);
    assert.equal(darf({ role: 'user', canMix: false }), false);
    assert.equal(darf({ role: 'user' }), false);
    assert.equal(darf(null), false);
  });

  it('hat in Admin › Benutzer einen Schalter dafür', () => {
    assert.match(APP, /data-action="toggle-mix"/);
    assert.match(hebeFunktion('onUsersTableClick', APP), /toggleUserMix\(mid, mix\.checked\)/);
    assert.match(hebeFunktion('toggleUserMix', APP), /JSON\.stringify\(\{ canMix \}\)/);
  });
});
