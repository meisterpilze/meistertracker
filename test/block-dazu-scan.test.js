'use strict';
// Einen Block zu einer gescannten Charge dazu: im Beutelfenster ein Knopf, der
// das Fenster zum Hinzufügen öffnet. Der neue Block kommt dorthin, wo der
// gescannte steht, und sein Etikett wird gleich gedruckt. Vorher ging das nur
// über die Chargenkarte, und die neuen Beutel standen danach in keiner Zone.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const APP = quelle();
const DE = quelle('lang/de.js');
const EN = quelle('lang/en.js');
const PT = quelle('lang/pt.js');
const hebe = (name) => hebeFunktion(name, APP);

describe('Block dazu aus dem Beutelfenster', () => {
  it('hat einen Knopf im Beutelfenster, für Körnerbrut als Beutel', () => {
    const r = hebe('renderBiActions');
    assert.match(r, /data-bi="addbag"/);
    assert.match(r, /b\.batchType === 'grain' \? 'bagInfo\.addBag' : 'bagInfo\.addBlock'/);
  });

  it('öffnet das Fenster zum Hinzufügen mit dem Platz des gescannten Beutels', () => {
    const f = hebe('biAddBag');
    assert.ok(
      f.indexOf("classList.remove('open')") < f.indexOf('openAddBags('),
      'erst das Beutelfenster zu, sonst liegt das neue dahinter'
    );
    assert.match(f, /openAddBags\(b\.batchId, \{ zone: cur\.removed \? null : cur\.loc \}\)/);
    assert.match(APP, /if \(a === 'addbag'\) return biAddBag\(\);/);
  });

  it('stellt die neuen Beutel an den Platz und druckt, erst nach dem Ja des Servers', () => {
    const c = hebe('confirmAddBags');
    const then = c.slice(c.indexOf('.then('), c.indexOf('.finally('));
    assert.ok(then.indexOf('if (r && r.error)') < then.indexOf('addBagsToLocation(b, newBags, zone'));
    assert.ok(then.indexOf('addBagsToLocation(') < then.indexOf('printNewBags()'), 'erst der Platz, dann das Etikett');
    assert.match(c, /const zone = _abZone;/, 'der Platz wird festgehalten, bevor gewartet wird');
  });

  it('ohne Platz bleibt alles wie von der Chargenkarte', () => {
    const o = hebe('openAddBags');
    assert.match(o, /_abZone = \(opts && opts\.zone\) \|\| null;/);
    assert.match(o, /t\(_abZone \? 'addBags\.addAndPrint' : 'addBags\.title'\)/);
    assert.match(APP, /if \(a === 'ch-bags'\) return openAddBags\(id\)/);
  });

  it('hat jeden neuen Text in allen drei Sprachen', () => {
    for (const k of ['bagInfo.addBlock', 'bagInfo.addBag', 'addBags.addAndPrint', 'addBags.addedAt']) {
      for (const [n, src] of [
        ['de', DE],
        ['en', EN],
        ['pt', PT]
      ])
        assert.ok(src.includes("'" + k + "':"), n + ' ' + k);
    }
  });
});
