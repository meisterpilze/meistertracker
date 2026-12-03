'use strict';
// Die Rohstoffe heißen in der Sprache der App.
//
// Die Karten unter Lager › Rohstoffe, die Meldung "wenig auf Lager" in der
// Tagesliste und die Rückmeldungen nach einer Lieferung nahmen ihre Namen aus
// einer englischen Liste (MAT_LABELS): auf Deutsch stand dort "Wheat bran"
// neben "Lieferung erfassen". Die Auswahllisten hatten die Übersetzungen schon
// (inv.*); jetzt nehmen alle Stellen sie von dort (matLabel).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ROOT, quelle, hebeFunktion, hebeKonstante } = require('./helpers/quelle');

const SRC = quelle();
const KONSTANTEN =
  ['MAT_LABELS', 'MAT_I18N'].map((k) => hebeKonstante(k, SRC)).join('\n') +
  '\n' +
  SRC.match(/^const matLabel = .*;$/m)[0];

function sprache(code) {
  global.window = {};
  delete require.cache[require.resolve(path.join(ROOT, 'lang', code + '.js'))];
  require(path.join(ROOT, 'lang', code + '.js'));
  return global.window.LANG[code];
}

describe('Rohstoffe in der Sprache der App', () => {
  it('nennt jeden Rohstoff mit seiner Übersetzung, auf Deutsch deutsch', () => {
    const DE = sprache('de');
    const t = (k, p) => String(DE[k]).replace(/\{(\w+)\}/g, (_, x) => (p && p[x] != null ? p[x] : ''));
    const { matLabel, MAT_LABELS } = new Function('t', KONSTANTEN + '\nreturn { matLabel, MAT_LABELS };')(t);
    for (const m of Object.keys(MAT_LABELS)) {
      assert.notEqual(matLabel(m), MAT_LABELS[m], m + ' steht noch englisch da');
      assert.ok(!/undefined/.test(matLabel(m)), m);
    }
    assert.equal(matLabel('wheatbran'), 'Weizenkleie');
    assert.equal(matLabel('unbekannt'), 'unbekannt', 'ohne Eintrag der Schlüssel, nicht nichts');
  });

  it('hat jede Übersetzung in allen drei Sprachen', () => {
    const { MAT_I18N } = new Function('t', KONSTANTEN + '\nreturn { MAT_I18N };')((k) => k);
    for (const code of ['de', 'en', 'pt']) {
      const L = sprache(code);
      for (const k of Object.values(MAT_I18N).concat([
        'inv.deliveryDone',
        'inv.adjustDone',
        'inv.lowAlert',
        'inv.lowAlertDetail',
        'inv.lowAlertBags',
        'inv.removeSupplierMsg'
      ]))
        assert.ok(L[k], code + ' ' + k);
    }
  });

  it('meldet "wenig auf Lager" in der Sprache der App, mit Zahlen wie sie dort geschrieben werden', () => {
    const t = (k, p) => (p ? k + JSON.stringify(p) : k);
    const alarme = new Function(
      'inventory',
      't',
      'fmtKg',
      'estBagsFromMat',
      'getSuppliersForMat',
      KONSTANTEN + '\n' + hebeFunktion('getInvAlerts', SRC) + '\nreturn getInvAlerts();'
    )(
      { stock: { wheatbran: 3.25 }, thresholds: { wheatbran: { minKg: 10 } } },
      t,
      (v, d) => Number(v).toFixed(d).replace('.', ','),
      () => ({ bags: 2 }),
      () => []
    );
    assert.equal(alarme.length, 1);
    assert.equal(alarme[0].text, 'inv.lowAlert{"mat":"inv.wheatBran"}');
    assert.equal(alarme[0].detail, 'inv.lowAlertDetail{"kg":"3,3","bags":"inv.lowAlertBags{\\"n\\":2}","min":"10"}');
  });

  it('lässt keine englischen Sätze mehr in den Rückmeldungen stehen', () => {
    for (const englisch of ["'Delivery logged", '`Low stock:', "'Adjusted '", "'Remove ' + s.name", 'kg remaining'])
      assert.ok(!SRC.includes(englisch), englisch);
    // Nur noch matLabel selbst greift auf die englische Liste zurück.
    assert.equal((SRC.match(/MAT_LABELS\[/g) || []).length, 1, 'ein Name direkt aus der englischen Liste');
    assert.match(SRC, /^const matLabel = \(m\) => \(MAT_I18N\[m\] \? t\(MAT_I18N\[m\]\) : MAT_LABELS\[m\] \|\| m\);$/m);
  });
});
