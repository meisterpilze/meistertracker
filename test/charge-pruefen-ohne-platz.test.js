'use strict';
// Charge prüfen, wenn die Beutel der Charge noch keinen Platz haben.
//
// Seit #887 und #891 stehen die Beutel einer neuen Charge nirgends, bis jemand
// ihr Fach scannt. "Charge prüfen" zählte nur Beutel mit Platz
// (batchStockBags): ein kontaminierter Körnerbeutel vor dem Einstellen öffnete
// keine Prüfung, obwohl seine Nachbarn daneben standen, und eine Prüfung, die
// doch aufging, schloss der 15-Minuten-Lauf als "leer". Die Karte sagte "Kein
// Beutel mehr da".
//
// Beutel, Chargen und Namen hier sind ausgedacht.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { kontaminationsrouten } = require('./helpers/kontaminationsrouten');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const CHARGE = 'GS-010126-01';
const BENUTZER = [
  { id: 7, username: 'erika' },
  { id: 8, username: 'max', role: 'admin' }
];
const BEUTEL = [1, 2, 3, 4].map((n) => CHARGE + '-' + n);

describe('Charge prüfen: Beutel ohne Platz stehen noch da', () => {
  let r;
  beforeEach(() => {
    r = kontaminationsrouten({ benutzer: BENUTZER });
    const jetzt = new Date();
    // Gedruckt, nichts eingestellt: so verlässt Körnerbrut seit #887 den Drucker.
    r.db.insertBatch(
      r.database,
      {
        batchId: CHARGE,
        species: 'Testart Alpha',
        qty: 4,
        days: 14,
        bagKg: 3,
        batchType: 'grain',
        created: jetzt.toISOString(),
        due: new Date(jetzt.getTime() + 14 * 864e5).toISOString(),
        bags: BEUTEL.map((id) => ({ id, bagKg: 3 }))
      },
      [],
      null
    );
  });
  afterEach(() => r.schliessen());

  const raus = (bag) =>
    r.db.appendScanEntries(r.database, [
      { time: new Date().toISOString(), action: 'REMOVE', batch: CHARGE, bag, from: null, to: null, reason: 'test' }
    ]);

  it('zählt sie, und nicht, was ausgebucht oder kontaminiert ist', () => {
    assert.deepEqual(r.db.batchStockBags(r.database, CHARGE).sort(), BEUTEL);
    raus(BEUTEL[0]);
    r.db.appendScanEntries(r.database, [
      { time: new Date().toISOString(), action: 'MOVE', batch: CHARGE, bag: BEUTEL[1], from: null, to: 'CONTAM' }
    ]);
    assert.deepEqual(r.db.batchStockBags(r.database, CHARGE).sort(), BEUTEL.slice(2));
  });

  it('ein kontaminierter Beutel vor dem Einstellen öffnet die Prüfung für die anderen drei', async () => {
    const a = await r.anfrage('POST', '/api/contamination-reports', {
      severity: 'minor',
      auto_move: true,
      bags: [{ bag_id: BEUTEL[0], batch_id: CHARGE, report_uuid: 'u-1' }]
    });
    assert.equal(a.status, 200);
    assert.equal(a.json.bookedOutCount, 1);
    assert.deepEqual(a.json.batchChecks, [{ id: 1, batchId: CHARGE, left: 3 }]);
    const glocke = r.database.prepare("SELECT body FROM notifications WHERE type = 'batch_check' LIMIT 1").get();
    assert.match(glocke.body, /die anderen 3 Beutel/);
  });

  it('der 15-Minuten-Lauf lässt sie offen, solange Beutel ohne Platz stehen', () => {
    r.db.openBatchCheck(r.database, CHARGE, 7);
    assert.equal(r.db.closeEmptyBatchChecks(r.database), 0);
    assert.equal(r.db.listBatchChecks(r.database).length, 1);
    for (const bag of BEUTEL) raus(bag);
    assert.equal(r.db.closeEmptyBatchChecks(r.database), 1, 'erst wenn wirklich nichts mehr da ist');
  });
});

describe('Charge prüfen: die Karte nennt die Beutel ohne Platz', () => {
  const APP = quelle();
  it('als eigene Zeile, gezählt wie am Server', () => {
    const orte = new Function(
      `const t = (k) => k;
      const placementByBag = () => new Map([
        ['TZ-1-1', { bag: 'TZ-1-1', batch: 'TZ-1', action: 'ADD', to: 'INC' }],
        ['TZ-1-2', { bag: 'TZ-1-2', batch: null, action: 'REMOVE', to: null }]
      ]);
      const batchById = (id) => (id === 'TZ-1' ? { batchId: 'TZ-1', bags: ['TZ-1-1', 'TZ-1-2', 'tz-1-3', 'TZ-1-4'] } : null);
      const ZONE_BY_ID = { INC: { role: 'incubation' } };
      const toZone = (l) => String(l).split(':')[0];
      const chargeOrtName = (l) => l;
      ${hebeFunktion('chargeOrte', APP)}
      return chargeOrte('TZ-1');`
    )();
    assert.deepEqual(orte, [
      { loc: null, n: 2, name: 'bagInfo.notPlaced' },
      { loc: 'INC', n: 1, name: 'INC' }
    ]);
  });
});
