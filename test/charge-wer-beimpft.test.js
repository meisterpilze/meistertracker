'use strict';
// Wer eine Charge angelegt, also beimpft hat (batches.created_by, v132).
//
// Die Benutzer-ID kommt aus der Sitzung beim Anlegen; readAll gibt den
// Benutzernamen als createdBy heraus, und das QR-Etikett druckt dessen erste
// zwei Buchstaben klein unten links. Ältere Chargen wissen es nicht: dann
// bleibt die Ecke leer.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('../db.js');
const { quelle, hebeFunktion, hebeKonstante } = require('./helpers/quelle');

function tmpDb() {
  const p = path.join(os.tmpdir(), 'mt_werbeimpft_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.db');
  return { path: p, db: db.openDb(p) };
}

function charge(id) {
  const now = new Date().toISOString();
  return {
    batchId: id,
    species: 'Testpilz (TP)',
    strain: 'XXX',
    qty: 1,
    days: 14,
    substrate: {},
    bagKg: 1,
    batchType: 'block',
    created: now,
    due: now,
    bags: [id + '-01']
  };
}

describe('Wer eine Charge angelegt hat', () => {
  let d, p;
  before(() => {
    ({ db: d, path: p } = tmpDb());
    d.prepare('INSERT INTO users(id,username,hash,salt,role,created) VALUES(?,?,?,?,?,?)').run(
      7,
      'erika',
      'x',
      'x',
      'user',
      new Date().toISOString()
    );
  });
  after(() => {
    d.close();
    fs.unlinkSync(p);
  });

  it('steht mit dem Benutzernamen in readAll', () => {
    db.insertBatch(d, charge('TP-010126-01'), [], 7);
    const b = db.readAll(d).batches.find((x) => x.batchId === 'TP-010126-01');
    assert.equal(b.createdBy, 'erika');
  });

  it('fehlt, wenn niemand angemeldet war', () => {
    db.insertBatch(d, charge('TP-010126-02'), [], null);
    const b = db.readAll(d).batches.find((x) => x.batchId === 'TP-010126-02');
    assert.equal(b.createdBy, null);
  });
});

describe('Die Initialen auf dem QR-Etikett', () => {
  const APP = quelle();
  const E = new Function(
    [
      'const labelDims = { widthDots: 456, heightDots: 256 };',
      'let _labelEmMap = null;',
      ...['_BADGE', 'LABEL_RAND', '_LABEL_EM'].map((k) => hebeKonstante(k, APP)),
      ...['labelTextW', '_bagInitialen'].map((f) => hebeFunktion(f, APP)),
      'return { _bagInitialen };'
    ].join('\n')
  )();

  it('zwei Buchstaben, groß, unten links in der Ecke', () => {
    const [i] = E._bagInitialen({ createdBy: 'erika' });
    assert.equal(i.text, 'ER');
    assert.equal(i.x, 20);
    assert.ok(i.y + i.fontH <= 256 - 12, 'nicht im unteren Rand');
    assert.equal(i.ecke, true);
  });

  it('nichts, wenn die Charge es nicht weiß', () => {
    assert.deepEqual(E._bagInitialen({ createdBy: null }), []);
    assert.deepEqual(E._bagInitialen({}), []);
  });
});
