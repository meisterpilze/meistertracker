'use strict';
// Charge prüfen: der gemeldete Beutel ist keiner der "anderen".
//
// Mit auto_move: false bleibt ein gemeldeter Beutel im Bestand stehen, und die
// Prüfung zählte ihn mit. Die Glocke bat dann, "die anderen 4 Beutel"
// anzusehen, wo es drei waren, und war der kaputte der letzte der Charge, ging
// eine Prüfung für "den anderen Beutel" auf, den es nicht gab.
//
// Beutel, Chargen und Namen hier sind ausgedacht.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { kontaminationsrouten } = require('./helpers/kontaminationsrouten');

const CHARGE = 'TZ-010126-01';
const BENUTZER = [
  { id: 7, username: 'erika' },
  { id: 8, username: 'max', role: 'admin' }
];

describe('Charge prüfen: ohne Ausbuchen zählt der gemeldete Beutel nicht mit', () => {
  let r;
  beforeEach(() => {
    r = kontaminationsrouten({ benutzer: BENUTZER });
  });
  afterEach(() => r.schliessen());

  const stehen = (n) =>
    r.db.appendScanEntries(
      r.database,
      Array.from({ length: n }, (_, i) => ({
        time: new Date().toISOString(),
        action: 'ADD',
        batch: CHARGE,
        bag: CHARGE + '-' + (i + 1),
        from: null,
        to: 'INC'
      }))
    );
  const melden = (...nummern) =>
    r.anfrage('POST', '/api/contamination-reports', {
      severity: 'minor',
      auto_move: false,
      bags: nummern.map((n) => ({ bag_id: CHARGE + '-' + n, batch_id: CHARGE, report_uuid: 'u-' + n }))
    });
  const glocke = () =>
    r.database.prepare("SELECT body FROM notifications WHERE type = 'batch_check' ORDER BY id LIMIT 1").get();

  it('einer von vier gemeldet, nicht ausgebucht: die anderen drei', async () => {
    stehen(4);
    const a = await melden(1);
    assert.equal(a.status, 200);
    assert.equal(a.json.bookedOutCount, 0, 'er steht noch');
    assert.deepEqual(a.json.batchChecks, [{ id: 1, batchId: CHARGE, left: 3 }]);
    assert.match(glocke().body, /die anderen 3 Beutel/);
  });

  it('zwei in einer Meldung: die anderen zwei', async () => {
    stehen(4);
    const a = await melden(1, 2);
    assert.deepEqual(a.json.batchChecks, [{ id: 1, batchId: CHARGE, left: 2 }]);
  });

  it('der letzte Beutel der Charge: keine Prüfung, keine Glocke', async () => {
    stehen(1);
    const a = await melden(1);
    assert.deepEqual(a.json.batchChecks, []);
    assert.equal(r.db.listBatchChecks(r.database).length, 0);
    assert.equal(glocke(), undefined);
  });
});
