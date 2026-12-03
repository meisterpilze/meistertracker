'use strict';
// Körnerbrut, deren Beutel noch keinen Platz haben, ist Bestand.
//
// Seit #887 druckt die App die Etiketten neuer Körnerbrut, ohne nach dem Platz
// zu fragen; die Beutel kommen erst nach der Prüfung per Scan in ihr Fach. Der
// Server zählte im Laborbestand, im Körnerbrut-Plan, in den Fächern je Größe
// und beim Zählen nur Beutel mit Platz. Vier Beutel zu 3 kg, die gerade
// wachsen, standen als 0 kg da, und der Plan verlangte weiter, was schon
// angesetzt war. Die App (_grainKgOf) zählte dieselben Beutel mit.
//
// Ohne Platz heißt: kein ADD, MOVE oder REMOVE im Scan-Log. Ein verbrauchter
// oder kontaminierter Beutel ist weiter weg.
//
// Arten, Kennungen und Mengen sind ausgedacht.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('../db.js');

const TAG = 864e5;
const JETZT = new Date('2026-06-15T10:00:00.000Z');
const vor = (tage) => new Date(JETZT.getTime() - tage * TAG).toISOString();

const ERIKA = 7;

// Eine Körnerbrut-Charge: n Beutel zu kg, angesetzt vor `tage` Tagen, fertig
// nach `reif` Tagen. Kein Scan: so verlässt sie seit #887 den Drucker.
function koerner(d, strainId, batchId, n, kg, tage, reif = 14) {
  const bags = Array.from({ length: n }, (_, i) => ({ id: batchId + '-' + String(i + 1).padStart(2, '0'), bagKg: kg }));
  db.insertBatch(
    d,
    {
      batchId,
      strainId,
      qty: n,
      days: reif,
      substrate: {},
      bagKg: kg,
      batchType: 'grain',
      notes: '',
      created: vor(tage),
      due: vor(tage - reif),
      bags
    },
    null,
    // Wer sie angelegt hat: so legt die App jede Charge an (v132). Ein Beutel
    // ohne Platz zählt nur für eine Charge von nach #887, und das Datum allein
    // sagt das bei einer zurückdatierten nicht.
    ERIKA
  );
  return bags.map((b) => b.id);
}
const scan = (d, action, batch, bag, to, reason) =>
  db.appendScanEntries(d, [{ time: vor(0), action, batch, bag, from: null, to: to || null, reason: reason || null }]);

describe('Körnerbrut ohne Platz im Laborbestand', () => {
  let d, p, sid;
  beforeEach(() => {
    p = path.join(os.tmpdir(), 'mt_kb_ohne_platz_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.db');
    d = db.openDb(p);
    // 5 kg je Block, 4 % Körnerbrut: 0,2 kg je Block.
    sid = Number(db.createMushroomStrain(d, { name: 'Testart Alpha', kuerzel: 'TA', recBagKg: 5, recSpawnPct: 4 }));
  });
  afterEach(() => {
    d.close();
    for (const s of ['', '-wal', '-shm']) fs.rmSync(p + s, { force: true });
  });
  const art = () => db.labStock(d, JETZT).find((s) => s.strainId === sid);
  const gskg = () => art().items.find((i) => i.key === 'GSKG');
  const fach = (slot) => art().fach.find((f) => f.slot === slot);

  it('frisch angesetzt: wächst, und der Plan rechnet sie ein', () => {
    // 30 Blöcke pro Woche = 6 kg; fertig nach 14 Tagen: Soll 6 × 21 / 7 = 18 kg.
    db.updateMushroomStrain(d, sid, { weekBlocks: 30 });
    koerner(d, sid, 'G-TA-140626-01', 4, 3, 1);
    const i = gskg();
    assert.equal(i.have, 0);
    assert.equal(i.growing, 12, '4 Beutel × 3 kg');
    assert.equal(i.soll, 18);
    assert.equal(i.make, 6, 'nur, was am Soll noch fehlt');
  });

  // Vor #887 bekam jede neue Charge ihren Platz beim Drucken. Ein älterer
  // Beutel ohne Platz ist einer, den niemand ein- oder ausgescannt hat: längst
  // verbraucht oder weg. Gezählt, ging er als Ware an den Shop, und eine alte
  // Charge stand wieder als neu da.
  it('ein Beutel ohne Platz aus einer Charge von vor #887 ist nicht da', () => {
    const anlegen = (batchId, created, wer) =>
      db.insertBatch(
        d,
        {
          batchId,
          strainId: sid,
          qty: 2,
          days: 14,
          substrate: {},
          bagKg: 3,
          batchType: 'grain',
          notes: '',
          created,
          due: new Date(Date.parse(created) + 14 * TAG).toISOString(),
          bags: [1, 2].map((i) => ({ id: batchId + '-0' + i, bagKg: 3 }))
        },
        null,
        wer
      );
    anlegen('G-TA-010526-01', vor(45), null);
    assert.equal(gskg().have, 0, 'zwei alte Beutel, nie gescannt, zählten als 6 kg');
    assert.deepEqual(db.batchStockBags(d, 'G-TA-010526-01'), []);
    // Seit #887 angelegt, auch ohne bekannten Ersteller: zählt.
    anlegen('G-TA-021226-01', '2026-12-02T08:00:00.000Z', null);
    assert.equal(gskg().growing, 6);
    assert.equal(db.batchStockBags(d, 'G-TA-021226-01').length, 2);
  });

  it('fertig und noch ohne Platz: ist da', () => {
    koerner(d, sid, 'G-TA-200526-01', 2, 3, 26);
    assert.equal(gskg().have, 6);
    assert.equal(gskg().growing, 0);
  });

  it('im Fach je Größe: wachsend und fertig, wie die Kilogramm', () => {
    koerner(d, sid, 'G-TA-140626-01', 4, 3, 1);
    koerner(d, sid, 'G-TA-200526-01', 2, 1, 26);
    assert.deepEqual([fach('KB3').have, fach('KB3').growing], [0, 4]);
    assert.deepEqual([fach('KB1').have, fach('KB1').growing], [2, 0]);
    assert.deepEqual([art().kb.have, art().kb.growing], [2, 4], 'das Sammeletikett der Art');
  });

  it('verbraucht, kontaminiert und eingestellt zählen wie bisher', () => {
    const [a, b, c] = koerner(d, sid, 'G-TA-200526-01', 4, 1, 26);
    scan(d, 'REMOVE', 'G-TA-200526-01', a, null, 'spawn:TA-150626-01');
    scan(d, 'MOVE', 'G-TA-200526-01', b, 'CONTAM');
    scan(d, 'ADD', 'G-TA-200526-01', c, 'SPAWN');
    assert.equal(gskg().have, 2, 'der eingestellte und der ohne Platz');
    assert.equal(fach('KB1').have, 2);
  });

  it('alt wird auch, was noch keinen Platz hat', () => {
    db.updateMushroomStrain(d, sid, { weekBlocks: 0, grainMaxDays: 30 });
    koerner(d, sid, 'G-TA-060526-01', 2, 3, 40);
    const plan = db.grainPlan(d, JETZT).get(sid);
    assert.equal(plan.oldKg, 6);
  });

  it('zählen: die App erwartet die Beutel ohne Platz mit, und nimmt sie heraus, wenn sie fehlen', () => {
    const ids = koerner(d, sid, 'G-TA-200526-01', 3, 1, 26);
    assert.equal(fach('KB1').have, 3, 'so steht es vorbelegt in der Zählung');
    const gleich = db.zaehleKoernerbrut(d, [{ strainId: sid, kg: 1, count: 3 }], null, JETZT);
    assert.deepEqual(gleich.changes, [], 'stimmt: nichts gebucht, keine Charge aus der Zählung');
    const weniger = db.zaehleKoernerbrut(d, [{ strainId: sid, kg: 1, count: 1 }], null, JETZT);
    assert.equal(weniger.removed.length, 2);
    const raus = d.prepare('SELECT bag, "from" AS von FROM scan_log WHERE reason = \'count\' ORDER BY id').all();
    assert.deepEqual(
      raus.map((r) => [r.bag, r.von]),
      [
        [ids[0], null],
        [ids[1], null]
      ]
    );
    assert.equal(fach('KB1').have, 1);
  });

  it('was der Shop verkauft, zählt die Beutel ohne Platz mit', () => {
    // Auch ungeprüft geht Körnerbrut an Billbee (test/koernerbrut-verkauf.test.js),
    // so sagen das Fach und der Shop dieselbe Zahl.
    koerner(d, sid, 'G-TA-200526-01', 2, 1, 26);
    const r = db.listSyringeStock(d, JETZT).find((x) => x.strainId === sid && x.type === 'GS' && x.kg === 1);
    assert.equal(r.count, 2);
  });
});
