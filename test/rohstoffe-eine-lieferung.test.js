'use strict';
// Rohstoffe: ein Knopf für die Lieferung, die Alarmschwelle an einer Stelle.
//
// Auf der Seite stand "+ Lieferung erfassen" achtmal: oben als Leitknopf und
// auf jeder der sieben Karten noch einmal. Die auf den Karten öffneten dasselbe
// Formular wie der oben, ohne den Rohstoff mitzugeben, für den sie standen. Die
// Alarmschwelle stand auf jeder Karte als Text und darunter in einer Tabelle
// als Feld: zwei Orte für eine Zahl.
//
// Jetzt ist die Karte selbst der Weg zur Lieferung, mit ihrem Rohstoff schon
// gewählt, und die Schwelle ist ein Feld auf der Karte. Die Tabelle ist weg.
// Maismehl hatte eine Karte, aber keinen Eintrag im Formular; der Server nahm
// es längst an (VALID_MATS).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeFunktion, hebeKonstante } = require('./helpers/quelle');

const SRC = quelle();
const HTML = quelle('index.html');

const KONSTANTEN =
  ['MAT_LABELS', 'MAT_I18N', 'MAT_COLORS', 'MAT_BG', 'MAT_BORDER'].map((k) => hebeKonstante(k, SRC)).join('\n') +
  '\n' +
  SRC.match(/^const matLabel = .*;$/m)[0];

// renderInvStock gegen Attrappen: zurück kommt das HTML der Karten.
function karten(inventory) {
  const box = { innerHTML: '' };
  new Function(
    'document',
    'inventory',
    't',
    'esc',
    'safeHref',
    'estBagsFromMat',
    'getSuppliersForMat',
    'renderThresholds',
    KONSTANTEN + '\n' + hebeFunktion('renderInvStock', SRC) + '\nrenderInvStock();'
  )(
    { getElementById: (id) => (id === 'inv-cards' ? box : null) },
    inventory,
    (k, p) => k + (p ? JSON.stringify(p) : ''),
    (s) => String(s),
    () => '',
    () => ({ bags: null, bagKg: 3, isGrain: false }),
    () => [],
    () => {}
  );
  return box.innerHTML;
}

const lager = () => ({
  stock: { hardwood: 12, wheatbran: 0, gypsum: 3, grain: 0 },
  thresholds: { hardwood: { minKg: 50 }, gypsum: { minKg: 5 } },
  avgComposition: { hwPct: 75, wbPct: 25, rhPct: 63, bagKg: 3, grainBagKg: 1, grainRhPct: 52 }
});

describe('Rohstoffe: eine Lieferung', () => {
  it('hat keinen "Lieferung erfassen"-Knopf mehr auf den Karten', () => {
    const html = karten(lager());
    assert.doesNotMatch(html, /inv\.logDelivery/, 'eine Karte trägt wieder den Knopf');
    assert.doesNotMatch(html, /openStab\('inv',\s*'delivery'\)/);
  });

  it('macht jede Karte zum Weg zur Lieferung, mit ihrem Rohstoff', () => {
    const html = karten(lager());
    const mats = [...html.matchAll(/data-del-mat="([a-z]+)"/g)].map((m) => m[1]);
    const alle = Object.keys(new Function(KONSTANTEN + '\nreturn MAT_LABELS;')());
    assert.deepEqual(mats, alle);
  });

  it('wählt im Formular den Rohstoff der Karte', () => {
    const optionen = ['hardwood', 'corn', 'grain'].map((value) => ({ value }));
    const sel = { value: 'hardwood', options: optionen };
    const calls = [];
    new Function(
      'document',
      'openStab',
      'delMatChange',
      hebeFunktion('invLieferungFuer', SRC) + '\ninvLieferungFuer("corn");'
    )(
      { getElementById: (id) => (id === 'del-mat' ? sel : null) },
      (...a) => calls.push(['openStab', ...a]),
      () => calls.push(['delMatChange', sel.value])
    );
    assert.deepEqual(calls, [
      ['openStab', 'inv', 'delivery'],
      ['delMatChange', 'corn']
    ]);
  });

  it('bietet im Formular jeden Rohstoff an, der eine Karte hat', () => {
    // Sonst öffnet eine Karte das Formular auf einem anderen Rohstoff.
    const alle = Object.keys(new Function(KONSTANTEN + '\nreturn MAT_LABELS;')());
    for (const sel of ['del-mat', 'adj-mat']) {
      const block = HTML.match(new RegExp('<select id="' + sel + '">[\\s\\S]*?</select>'))[0];
      const werte = [...block.matchAll(/value="([a-z]+)"/g)].map((m) => m[1]);
      for (const mat of alle) assert.ok(werte.includes(mat), sel + ' bietet ' + mat + ' nicht an');
    }
  });
});

describe('Rohstoffe: die Alarmschwelle an einer Stelle', () => {
  it('steht als Feld auf jeder Karte, auch ohne gesetzte Schwelle', () => {
    const html = karten(lager());
    assert.match(html, /value="50" data-inv-alarm="hardwood"/);
    assert.match(html, /value="0" data-inv-alarm="corn"/);
  });

  it('hat keine zweite Tabelle mehr darunter', () => {
    const f = hebeFunktion('renderThresholds', SRC);
    assert.doesNotMatch(f, /<table>/);
    assert.doesNotMatch(f, /updateThreshold/);
  });

  it('wird vom Feld auf der Karte gespeichert', () => {
    assert.match(
      SRC,
      /\$\('inv-cards'\)\.addEventListener\('change'[\s\S]{0,200}updateThreshold\(feld\.dataset\.invAlarm, 'minKg', feld\.value\)/
    );
  });
});
