'use strict';
// Eine Tür zu "Charge anlegen".
//
// Eine Charge ließ sich auf zwei Wegen anlegen, die verschieden aussahen:
// "Neue Charge" auf der Chargenseite und die Kachel "Beutel beimpfen" öffneten
// den geführten Ablauf (Sorte & Menge, Woraus, Prüfen); "+ Charge" in den
// Pilzsorten, im Bedarf, in der Tagesliste und an einer durchgewachsenen
// Körnerbrut öffneten einen älteren Dialog auf einem Schirm. Derselbe Auftrag,
// andere Felder ("Menge (Beutel)" mit Beutelgewicht gegen "Anzahl" mit
// Inkubationstagen), ein anderer Scan-Knopf, und die Knöpfe andersherum.
//
// Jetzt führt jede Tür in den geführten Ablauf, mit der Sorte schon gewählt.
// Eine Sorte, deren Rezept auf Körner lautet, macht Körnerbrut: die kommt in
// den Körnerbrut-Dialog, der denselben Ansatz kennt (createGrainBatch).
//
// Geprüft wird an den echten Funktionen gegen Attrappen: welche Tür öffnet was.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const SRC = quelle();

const SORTEN = [
  { id: 1, name: 'Beispiel Austernseitling', recBatchType: 'block', recIncDays: 18 },
  { id: 2, name: 'Beispiel Körnersorte', recBatchType: 'grain', recIncDays: 21 },
  { id: 3, name: 'Beispiel ohne Rezept', recBatchType: '' }
];

// Ein Lauf: die Funktionen aus app.js, alles, was sie rufen, als Attrappe, die
// mitschreibt. Zurück kommt die Liste der Aufrufe und der Stand der Felder.
function lauf(aufruf) {
  const calls = [];
  const note =
    (name) =>
    (...a) =>
      calls.push([name, ...a]);
  const felder = { 'ms-q-days': { value: '14' } };
  const WKB = { strainId: null };
  const code = [
    hebeFunktion('msQuickCharge', SRC),
    hebeFunktion('msQuickChargeNew', SRC),
    hebeFunktion('inoculateFromBatch', SRC),
    hebeFunktion('wkbOpenSorte', SRC)
  ].join('\n');
  new Function(
    'mushroomStrains',
    'batches',
    'document',
    'WKB',
    'wkbOpen',
    'wkbQuelleVorgabe',
    'wkbRender',
    'msQuickLabor',
    '_msqPickType',
    'msQuickOpen',
    code + '\n' + aufruf
  )(
    SORTEN,
    [
      { batchId: 'G-1001', strainId: 1 },
      { batchId: 'G-1002', strainId: 2 },
      { batchId: 'G-1003', strainId: null }
    ],
    { getElementById: (id) => felder[id] || null },
    WKB,
    note('wkbOpen'),
    note('wkbQuelleVorgabe'),
    () => calls.push(['wkbRender', WKB.strainId]),
    note('msQuickLabor'),
    note('_msqPickType'),
    note('msQuickOpen')
  );
  return { calls, felder, WKB, namen: calls.map((c) => c[0]) };
}

describe('Charge anlegen hat eine Tür', () => {
  it('öffnet für eine Sorte mit Block-Rezept den geführten Ablauf, Sorte gewählt', () => {
    const r = lauf('msQuickCharge(1);');
    assert.equal(r.namen[0], 'wkbOpen', 'der geführte Ablauf geht nicht auf');
    assert.equal(r.WKB.strainId, 1, 'die Sorte der Tür ist im Ablauf nicht gewählt');
    assert.deepEqual(r.calls.at(-1), ['wkbRender', 1], 'der Ablauf zeigt die gewählte Sorte nicht');
    assert.ok(!r.namen.includes('msQuickOpen'), 'der alte Dialog geht noch auf');
  });

  it('öffnet ihn auch für eine Sorte ohne Rezept, statt abzulehnen', () => {
    // "Neue Charge" bot diese Sorten im Ablauf immer an; "+ Charge" lehnte sie
    // mit "kein Rezept" ab. Eine Tür, eine Antwort.
    const r = lauf('msQuickCharge(3);');
    assert.equal(r.namen[0], 'wkbOpen');
    assert.equal(r.WKB.strainId, 3);
  });

  it('setzt eine Körner-Sorte als Körnerbrut an, mit den Tagen ihres Rezepts', () => {
    const r = lauf('msQuickCharge(2);');
    assert.deepEqual(r.calls.slice(0, 2), [
      ['msQuickLabor', 2],
      ['_msqPickType', 'KB']
    ]);
    assert.equal(r.felder['ms-q-days'].value, 21, 'die Inkubationstage kommen nicht aus dem Rezept');
    assert.ok(!r.namen.includes('wkbOpen'), 'Körnerbrut gehört nicht in den Block-Ablauf');
  });

  it('öffnet ohne Sorte den Ablauf (Verknüpfung "Neue Charge")', () => {
    assert.deepEqual(lauf('msQuickChargeNew();').namen, ['wkbOpen']);
  });

  it('führt von einer durchgewachsenen Körnerbrut über dieselbe Tür', () => {
    assert.equal(lauf("inoculateFromBatch('G-1001');").WKB.strainId, 1);
    assert.equal(lauf("inoculateFromBatch('G-1002');").namen[0], 'msQuickLabor');
    assert.deepEqual(lauf("inoculateFromBatch('G-1003');").namen, ['wkbOpen']);
  });

  it('lässt eine unbekannte Sorte im Ablauf bei der Vorgabe', () => {
    const r = lauf('wkbOpenSorte(99);');
    assert.deepEqual(r.namen, ['wkbOpen']);
    assert.equal(r.WKB.strainId, null);
  });
});

describe('Der alte Dialog ist weg', () => {
  it('kein Aufruf öffnet den Schnelldialog mehr als Charge', () => {
    assert.doesNotMatch(SRC, /msQuickOpen\('charge'/);
    assert.doesNotMatch(SRC, /mode === 'charge'/);
    assert.doesNotMatch(SRC, /\.mode === 'charge'/);
  });

  it('jede "+ Charge" ruft msQuickCharge, keine einen eigenen Weg', () => {
    // Die Knöpfe, die es heute gibt: Pilzsorten-Tabelle, Bedarf, Tagesliste.
    const tueren = SRC.match(/msQuickCharge\([^)]*\)/g) || [];
    assert.ok(tueren.length >= 4, 'weniger Türen als erwartet — ist eine verschwunden?');
    assert.match(hebeFunktion('bedarfKlick', SRC), /msQuickCharge\(ms\.id\)/);
  });
});
