'use strict';
// Das Soll einer Spritzen- oder Beutelgröße ohne Shop-SKU.
//
// Das Soll ändert man im Blatt der Sorte (lfSollAendern führt dorthin). Eine
// Größe ohne SKU steht dort nicht, und setSaleTarget nimmt nur Artikel mit SKU
// an. Ihr Soll hängt am Fach (setLabFachAlarm, PATCH /api/lab-fach/<id>), und
// das Laborfach zeigt und meldet es. Darum klappt für sie im Laborfach selbst
// ein − und + auf. Text und gehobene Funktionen, kein Browser.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const APP = quelle();
const HTML = quelle('index.html');
const CSS = quelle('styles.css');

const amFach = new Function(APP.match(/^const _lfSollAmFach = .*;$/m)[0] + '\nreturn _lfSollAmFach;')();

describe('Laborfach: Soll ohne Shop-SKU', () => {
  it('nur eine Spritzen- oder Beutelgröße ohne SKU hat ihr Soll am Fach', () => {
    assert.equal(amFach({ kind: 'SY', sku: '' }), true);
    assert.equal(amFach({ kind: 'KB', sku: '' }), true);
    assert.equal(amFach({ kind: 'SY', sku: 'SPRI-TEST-10' }), false, 'with a SKU, the Sorte sheet');
    assert.equal(amFach({ kind: 'PD', sku: '' }), false, 'petri: the Sorte sheet');
    assert.equal(amFach({ kind: 'LC', sku: '' }), false);
    assert.equal(amFach({ kind: 'SY', sku: '', group: true }), false, 'the collective Fach has no Soll');
  });

  it('ein Tipp aufs Soll klappt dann − und + auf, statt ins Blatt der Sorte zu führen', () => {
    const f = hebeFunktion('lfSollAendern', APP);
    assert.ok(f.indexOf('_lfSollAmFach(_lfSheet.fach)') < f.indexOf('lbSheetOpen'));
  });

  it('− und + speichern am Fach', () => {
    assert.match(hebeFunktion('lfSollStep', APP), /apiPatch\('\/api\/lab-fach\/' \+ id, \{ soll: neu \}\)/);
    assert.match(hebeFunktion('lfWire', APP), /\[data-lf-sollstep\]/);
  });

  it('der Stepper steht verborgen im Blatt und bleibt es, bis er aufklappt', () => {
    assert.match(HTML, /<div class="lb-step lb-step-soll" id="m-lf-sollstep" hidden>/);
    // .lb-step-soll setzt display: flex, und das schlägt [hidden] ohne eigene Regel.
    assert.match(CSS, /#m-lf-sollstep\[hidden\] \{\s*display: none;/);
  });

  it('das Blatt der Sorte bietet für so eine Größe kein Soll an, das es nicht speichern kann', () => {
    assert.match(hebeFunktion('_lbSheetZeile', APP), /const ohneSoll = i\.key\.startsWith\('SY'\) && !i\.shop;/);
  });
});
