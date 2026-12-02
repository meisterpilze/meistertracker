'use strict';
// Eine Charge umbenennen, während ihre Prüfung offen ist.
//
// renameBatch zog batch_checks.batch_id und die link_id der "Charge prüfen"-
// Glocken nicht mit. Der 15-Minuten-Lauf fand unter der alten Kennung keinen
// Beutel mehr und schloss die Prüfung als leer, obwohl alle Beutel noch
// standen, und "Geprüft" an der neuen Kennung nahm keine Glocke weg.
//
// Chargen, Beutel und Namen sind ausgedacht.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('../db.js');

const ALT = 'TZ-010126-01';
const NEU = 'TZ-010126-09';

describe('Charge umbenennen: die Prüfung geht mit', () => {
  let d, p, erika, max;
  beforeEach(() => {
    p = path.join(
      os.tmpdir(),
      'mt_umbenennen_pruefung_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.db'
    );
    d = db.openDb(p);
    const jetzt = new Date();
    const nutzer = d.prepare('INSERT INTO users(username, hash, salt, role, created) VALUES(?,?,?,?,?)');
    erika = Number(nutzer.run('erika', 'x', 'y', 'user', jetzt.toISOString()).lastInsertRowid);
    max = Number(nutzer.run('max', 'x', 'y', 'admin', jetzt.toISOString()).lastInsertRowid);
    for (const id of [ALT, ALT + '1']) {
      const bags = [1, 2, 3].map((n) => ({ id: id + '-' + n, bagKg: 1 }));
      db.insertBatch(
        d,
        {
          batchId: id,
          species: 'Testart Alpha',
          qty: 3,
          days: 14,
          bagKg: 1,
          batchType: 'block',
          created: jetzt.toISOString(),
          due: new Date(jetzt.getTime() + 14 * 864e5).toISOString(),
          bags
        },
        [],
        null
      );
      db.appendScanEntries(
        d,
        bags.map((b) => ({ time: jetzt.toISOString(), action: 'ADD', batch: id, bag: b.id, from: null, to: 'INC' }))
      );
    }
  });
  afterEach(() => {
    d.close();
    for (const s of ['', '-wal', '-shm']) fs.rmSync(p + s, { force: true });
  });

  const glocke = (userId, batchId) =>
    db.createNotificationOnce(d, {
      userId,
      type: 'batch_check',
      title: 'Charge prüfen: Testart Alpha ' + batchId,
      body: 'Testtext',
      linkType: 'batch_check',
      linkId: batchId
    });
  const offen = (batchId) =>
    d
      .prepare("SELECT COUNT(*) AS n FROM notifications WHERE type = 'batch_check' AND link_id = ? AND dismissed = 0")
      .get(batchId).n;

  it('die offene Prüfung und ihre Glocken zeigen auf die neue Kennung, der 15-Minuten-Lauf lässt sie offen', () => {
    const c = db.openBatchCheck(d, ALT, erika);
    glocke(erika, ALT);
    glocke(max, ALT);
    db.renameBatch(d, ALT, NEU, 'erika');
    assert.deepEqual(
      db.listBatchChecks(d).map((x) => [x.id, x.batchId]),
      [[c.id, NEU]]
    );
    assert.equal(offen(NEU), 2);
    assert.equal(offen(ALT), 0);
    assert.equal(db.closeEmptyBatchChecks(d), 0, 'die Beutel stehen noch');
    assert.equal(db.listBatchChecks(d).length, 1);
  });

  it('Geprüft nimmt die Glocken unter der neuen Kennung weg, Rückgängig bringt sie zurück', () => {
    const c = db.openBatchCheck(d, ALT, erika);
    glocke(erika, ALT);
    db.renameBatch(d, ALT, NEU, 'erika');
    assert.equal(db.closeBatchCheck(d, c.id, max), true);
    assert.equal(offen(NEU), 0);
    assert.equal(db.closeBatchCheck(d, c.id, max, true), true);
    assert.equal(offen(NEU), 1);
  });

  it('auch eine schon geprüfte geht mit; die einer Charge mit längerer Kennung bleibt', () => {
    const c = db.openBatchCheck(d, ALT, erika);
    db.closeBatchCheck(d, c.id, erika);
    const andere = db.openBatchCheck(d, ALT + '1', erika);
    glocke(erika, ALT + '1');
    db.renameBatch(d, ALT, NEU, 'erika');
    const zeilen = d.prepare('SELECT id, batch_id FROM batch_checks ORDER BY id').all();
    assert.deepEqual(
      zeilen.map((z) => [z.id, z.batch_id]),
      [
        [c.id, NEU],
        [andere.id, ALT + '1']
      ]
    );
    assert.equal(offen(ALT + '1'), 1);
  });
});
