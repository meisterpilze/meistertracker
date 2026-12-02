'use strict';
// Körnerbrut zählen: alles oder nichts.
//
// zaehleKoernerbrut buchte jede Größe für sich: das Ausbuchen der einen, die
// neue Charge der nächsten und deren Einlagern, jedes in seiner eigenen
// Transaktion. Scheiterte ein späterer Schritt (etwa weil es keine Zone für
// Körnerbrut gibt), blieb das Frühere gebucht, und die Rückgängig-Taste bekam
// dessen Kennungen nie: es ließ sich nur noch von Hand zurücknehmen.
//
// Arten, Kennungen und Mengen sind ausgedacht.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../db.js');

describe('Körnerbrut zählen: scheitert ein Teil, bleibt alles, wie es war', () => {
  let d, dir, a;
  const jetzt = new Date('2026-11-17T12:00:00.000Z');
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kbz-ganz-'));
    d = db.openDb(path.join(dir, 'test.db'));
    a = Number(db.createMushroomStrain(d, { name: 'Testart Alpha', kuerzel: 'TA' }));
    const bags = [1, 2, 3].map((n) => ({ id: 'G-TA-01-0' + n, bagKg: 1 }));
    db.insertBatch(d, {
      batchId: 'G-TA-01',
      strainId: a,
      qty: 3,
      days: 14,
      substrate: {},
      bagKg: 1,
      batchType: 'grain',
      notes: '',
      created: '2026-11-01T08:00:00.000Z',
      due: '2026-11-05T00:00:00.000Z',
      bags
    });
    db.appendScanEntries(
      d,
      bags.map((b) => ({ time: '2026-11-01T09:00:00.000Z', action: 'ADD', batch: 'G-TA-01', bag: b.id, to: 'SPAWN' }))
    );
  });
  afterEach(() => {
    d.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const fach = (slot) =>
    (
      db
        .labStock(d, jetzt)
        .find((s) => s.strainId === a)
        .fach.find((f) => f.slot === slot) || { have: 0 }
    ).have;

  it('ohne Zone für Körnerbrut: kein Ausbuchen der einen Größe, keine Charge der anderen', () => {
    // Keine Zone mehr, in die eine Charge aus der Zählung käme.
    d.prepare("UPDATE zones SET role = 'fruiting' WHERE role IN ('spawn', 'incubation')").run();
    const version = db.getDataVersion(d);
    assert.throws(
      () =>
        db.zaehleKoernerbrut(
          d,
          [
            { strainId: a, kg: 1, count: 1 },
            { strainId: a, kg: 5, count: 2 }
          ],
          null,
          jetzt
        ),
      /keine Zone/
    );
    assert.equal(d.prepare("SELECT COUNT(*) AS n FROM scan_log WHERE reason = 'count'").get().n, 0);
    assert.equal(d.prepare("SELECT COUNT(*) AS n FROM batches WHERE batch_id LIKE '%-ZAEHL-%'").get().n, 0);
    assert.equal(fach('KB1'), 3, 'auch der Bestand im Speicher steht wieder');
    assert.equal(db.getDataVersion(d), version);
  });

  it('gelingt alles, ist alles gebucht und kommt mit den Kennungen fürs Rückgängig zurück', () => {
    const r = db.zaehleKoernerbrut(
      d,
      [
        { strainId: a, kg: 1, count: 1 },
        { strainId: a, kg: 5, count: 2 }
      ],
      null,
      jetzt
    );
    assert.equal(r.removed.length, 2);
    assert.equal(r.added.length, 1);
    assert.equal(fach('KB1'), 1);
    assert.equal(fach('KB5'), 2);
    db.zaehlungZurueck(d, r, null);
    assert.equal(fach('KB1'), 3);
    assert.equal(fach('KB5'), 0);
  });
});
