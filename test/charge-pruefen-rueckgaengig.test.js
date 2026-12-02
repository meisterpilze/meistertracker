'use strict';
// Charge prüfen: Rückgängig bringt die Glocken dieser Prüfung zurück, nicht
// die einer älteren.
//
// "Geprüft" nimmt die Glocke bei allen weg, Rückgängig holt sie wieder. Das
// Zurückholen traf jede "Charge prüfen"-Glocke der Charge, also auch die einer
// früheren Prüfung, die längst erledigt war: nach dem Rückgängig hatte jeder
// zwei Glocken für eine offene Prüfung.
//
// Chargen, Beutel und Namen sind ausgedacht.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('../db.js');

const CHARGE = 'TZ-010126-01';
const STUNDE = 36e5;

describe('Charge prüfen: Rückgängig holt nur die eigenen Glocken', () => {
  let d, p, erika, max;
  beforeEach(() => {
    p = path.join(os.tmpdir(), 'mt_pruefen_undo_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.db');
    d = db.openDb(p);
    const jetzt = new Date().toISOString();
    const nutzer = d.prepare('INSERT INTO users(username, hash, salt, role, created) VALUES(?,?,?,?,?)');
    erika = Number(nutzer.run('erika', 'x', 'y', 'user', jetzt).lastInsertRowid);
    max = Number(nutzer.run('max', 'x', 'y', 'admin', jetzt).lastInsertRowid);
    db.appendScanEntries(
      d,
      [1, 2, 3].map((n) => ({
        time: jetzt,
        action: 'ADD',
        batch: CHARGE,
        bag: CHARGE + '-' + n,
        from: null,
        to: 'INC'
      }))
    );
  });
  afterEach(() => {
    d.close();
    for (const s of ['', '-wal', '-shm']) fs.rmSync(p + s, { force: true });
  });

  // Eine Prüfung mit ihrer Glocke für jeden, wie die Meldung sie anlegt, vor
  // `vorStunden` Stunden. Gibt die Prüfung und diesen Zeitpunkt zurück.
  function pruefung(vorStunden) {
    const c = db.openBatchCheck(d, CHARGE, erika);
    for (const userId of [erika, max])
      db.createNotificationOnce(d, {
        userId,
        type: 'batch_check',
        title: 'Charge prüfen: ' + CHARGE,
        body: 'Testtext',
        linkType: 'batch_check',
        linkId: CHARGE
      });
    const damals = new Date(Date.now() - vorStunden * STUNDE).toISOString();
    d.prepare('UPDATE batch_checks SET opened_at = ?, last_report = ? WHERE id = ?').run(damals, damals, c.id);
    d.prepare("UPDATE notifications SET created = ? WHERE type = 'batch_check' AND dismissed = 0").run(damals);
    return { id: c.id, damals };
  }
  const offen = () =>
    d
      .prepare(
        "SELECT user_id, created FROM notifications WHERE type = 'batch_check' AND dismissed = 0 ORDER BY user_id"
      )
      .all()
      .map((x) => [x.user_id, x.created]);

  it('nach einer zweiten Prüfung: je eine Glocke, nicht auch die der ersten', () => {
    const erste = pruefung(3);
    db.closeBatchCheck(d, erste.id, max);
    const zweite = pruefung(1);
    db.closeBatchCheck(d, zweite.id, max);
    assert.deepEqual(offen(), []);
    assert.equal(db.closeBatchCheck(d, zweite.id, max, true), true);
    assert.deepEqual(offen(), [
      [erika, zweite.damals],
      [max, zweite.damals]
    ]);
  });

  it('die erste zurück, nachdem die zweite schon zu ist: auch nur ihre eigenen', () => {
    const erste = pruefung(3);
    db.closeBatchCheck(d, erste.id, max);
    const zweite = pruefung(1);
    db.closeBatchCheck(d, zweite.id, max);
    assert.equal(db.closeBatchCheck(d, erste.id, max, true), true);
    assert.deepEqual(offen(), [
      [erika, erste.damals],
      [max, erste.damals]
    ]);
  });
});
