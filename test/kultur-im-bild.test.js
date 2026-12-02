'use strict';
// Eine aufgebrauchte Schale, die im Bild liegen bleibt, kommt nicht von selbst
// zurück in den Bestand.
//
// Als Herkunft gescannt, sagt der erste Scan einer aufgebrauchten Kultur "ist
// sie da? nochmal scannen", und ein zweiter Scan binnen einer Minute holt sie
// zurück (kulturNochmalGescannt). Die Kamera nimmt dasselbe Etikett aber nach
// drei Sekunden (SCAN_DEDUP_MS) von selbst wieder an, wenn es so lange vor ihr
// liegt. Wer die Schale beim Lesen der Meldung im Bild ließ, hatte sie danach
// wieder im Bestand und als Herkunft eingetragen, ohne es gewollt zu haben.
//
// Jetzt zählt die Kamera, ob ein Etikett seit seinem letzten Lesen aus dem Bild
// war (_camGesehen, _camImBildGeblieben). Ein Lesen, bei dem es die ganze Zeit
// zu sehen war, ist kein zweiter Scan. Aus dem Bild genommen und wieder davor
// gehalten, oder vom Handscanner, ist es einer. Kennungen sind ausgedacht.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const APP = quelle();

function zeile(re, name) {
  const m = APP.match(re);
  assert.ok(m, name + ' nicht in der Quelle gefunden — der Test muss mitgeführt werden');
  return m[0];
}

// Kamera und Kultur-Abfrage zusammen, wie im Rückruf der Kamera in openCamScan:
// jedes Bild geht durch _camGesehen; ein angenommenes Lesen fragt
// _camImBildGeblieben und ruft damit, was processScan für eine Kultur ruft.
function welt(status) {
  const w = { jetzt: 1_000_000, status: [], kultur: { id: 'PD-TA-021226-01', status } };
  const teile = new Function(
    'w',
    `const Date = { now: () => w.jetzt };
    const t = (k) => k;
    const setCultureStatus = (id, st) => { w.status.push(st); w.kultur.status = st; };
    const showUndoBar = () => {};
    ${zeile(/^const KULTUR_NOCHMAL_MS = \d+;$/m, 'KULTUR_NOCHMAL_MS')}
    ${zeile(/^let _kulturNochmal = \{ id: null, at: 0 \};$/m, '_kulturNochmal')}
    ${zeile(/^let _scanImBildGeblieben = false;$/m, '_scanImBildGeblieben')}
    ${zeile(/^const CAM_WEG_BILDER = \d+;$/m, 'CAM_WEG_BILDER')}
    ${zeile(/^let _camSicht = .*;$/m, '_camSicht')}
    ${hebeFunktion('_camGesehen')}
    ${hebeFunktion('_camImBildGeblieben')}
    ${hebeFunktion('kulturNochmalGescannt')}
    return {
      CAM_WEG_BILDER,
      gesehen: _camGesehen,
      // Ein angenommenes Lesen von der Kamera (blieb wie im Rückruf) oder,
      // ohne Scanner, vom Handscanner.
      lesen(scanner, code) {
        _scanImBildGeblieben = scanner ? _camImBildGeblieben(code) : false;
        try {
          return kulturNochmalGescannt(w.kultur);
        } finally {
          _scanImBildGeblieben = false;
        }
      }
    };`
  )(w);
  return Object.assign(w, teile);
}

const KAMERA = { name: 'kamera' };
const CODE = '1000042';

describe('Kultur als Herkunft, die Schale bleibt im Bild', () => {
  it('liest die Kamera sie nach drei Sekunden wieder, bleibt sie aufgebraucht', () => {
    const w = welt('used');
    w.gesehen(KAMERA, CODE);
    assert.equal(w.lesen(KAMERA, CODE), false, 'der erste Scan fragt');
    // Die Pause nach dem Scan: die Kamera liest nicht, es gibt keine Bilder.
    // Danach liegt die Schale weiter im Bild, manchmal unscharf.
    for (let i = 0; i < 40; i++) w.gesehen(KAMERA, i % 4 === 3 ? null : CODE);
    w.jetzt += 3000;
    assert.equal(w.lesen(KAMERA, CODE), false);
    for (let i = 0; i < 40; i++) w.gesehen(KAMERA, CODE);
    w.jetzt += 3000;
    assert.equal(w.lesen(KAMERA, CODE), false);
    assert.deepEqual(w.status, [], 'nie zurück in den Bestand');
    assert.equal(w.kultur.status, 'used');
  });

  it('auch wenn daneben ein anderes Etikett im Bild ist', () => {
    const w = welt('used');
    w.gesehen(KAMERA, CODE);
    w.lesen(KAMERA, CODE);
    for (let i = 0; i < 40; i++) w.gesehen(KAMERA, i % 2 ? CODE : '1000043');
    w.jetzt += 3000;
    assert.equal(w.lesen(KAMERA, CODE), false);
    assert.deepEqual(w.status, []);
  });

  it('aus dem Bild genommen und wieder davor gehalten: der zweite Scan holt sie zurück', () => {
    const w = welt('used');
    w.gesehen(KAMERA, CODE);
    w.lesen(KAMERA, CODE);
    for (let i = 0; i < 5; i++) w.gesehen(KAMERA, CODE);
    for (let i = 0; i <= w.CAM_WEG_BILDER; i++) w.gesehen(KAMERA, null);
    w.gesehen(KAMERA, CODE);
    w.jetzt += 4000;
    assert.equal(w.lesen(KAMERA, CODE), true);
    assert.deepEqual(w.status, ['active']);
  });

  it('nach einem Lesen, das nicht zählte, reicht weiterhin einmal aus dem Bild und zurück', () => {
    const w = welt('used');
    w.gesehen(KAMERA, CODE);
    w.lesen(KAMERA, CODE);
    for (let i = 0; i < 30; i++) w.gesehen(KAMERA, CODE);
    w.jetzt += 3000;
    assert.equal(w.lesen(KAMERA, CODE), false);
    for (let i = 0; i <= w.CAM_WEG_BILDER; i++) w.gesehen(KAMERA, null);
    w.gesehen(KAMERA, CODE);
    w.jetzt += 3000;
    assert.equal(w.lesen(KAMERA, CODE), true);
  });

  it('die Kamera zu und wieder auf ist ein neuer Scan', () => {
    const w = welt('sold');
    w.gesehen(KAMERA, CODE);
    w.lesen(KAMERA, CODE);
    const neu = { name: 'kamera, neu geöffnet' };
    w.gesehen(neu, CODE);
    w.jetzt += 4000;
    assert.equal(w.lesen(neu, CODE), true);
  });

  it('der Handscanner liest nie dauernd: zweimal gescannt ist zweimal gescannt', () => {
    const w = welt('used');
    w.gesehen(KAMERA, CODE); // die Kamera lag dabei auch noch auf dem Etikett
    assert.equal(w.lesen(null, CODE), false);
    w.jetzt += 2000;
    assert.equal(w.lesen(null, CODE), true);
  });
});

describe('Kultur im Bild: im Rückruf der Kamera', () => {
  const kamera = APP.slice(APP.indexOf('function (decoded) {', APP.indexOf('function openCamScan(')));
  const rueckruf = kamera.slice(0, kamera.indexOf('.then(function () {'));

  it('jedes Bild zählt, mit Etikett oder ohne, vor jedem Verwerfen', () => {
    const gesehen = rueckruf.indexOf('_camGesehen(scanner, decoded);');
    assert.ok(gesehen > 0, 'ein gelesenes Bild');
    assert.ok(gesehen < rueckruf.indexOf("classList.contains('open')) return;"), 'vor der Zielliste');
    assert.ok(gesehen < rueckruf.indexOf('SCAN_DEDUP_MS'), 'vor dem Doppel-Filter');
    assert.match(rueckruf, /function \(\) \{\s*if \(scanner === _camScanner\) _camGesehen\(scanner, null\);\s*\}/);
  });

  it('processScan erfährt, ob das Etikett im Bild geblieben ist, und danach nicht mehr', () => {
    assert.match(
      rueckruf,
      /_scanImBildGeblieben = _camImBildGeblieben\(decoded\);\s*try \{\s*processScan\(decoded\);[\s\S]*?\} finally \{\s*_scanImBildGeblieben = false;\s*\}/
    );
  });

  for (const code of ['de', 'en', 'pt']) {
    it(code + ': die Meldung sagt, wie der zweite Scan geht', () => {
      const w = {};
      new Function('window', quelle('lang/' + code + '.js'))(w);
      const text = w.LANG[code]['scanFb.cultureScanAgain'];
      assert.match(text, { de: /aus dem Bild/, en: /out of view/, pt: /da imagem/ }[code]);
    });
  }
});
