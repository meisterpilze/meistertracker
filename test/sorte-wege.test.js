'use strict';
// Jeder Weg zu einer Sorte führt zu ihrem Blatt (Option C, Phase 3).
//
// Das Blatt einer Sorte gab es über Labor und Bedarf, und auf Chargen neben
// der Liste. Die Suche führte zur Tabelle in Pilzsorten und ließ eine Zeile
// aufleuchten; eine Zeile in Was ansteht öffnete gleich ein Formular; der Name
// einer Sorte, bei der nichts nachkommt, war im Bedarf kein Knopf. Jetzt öffnen
// alle dasselbe Blatt, über einer gewissen Seite: auf der Liste der Chargen
// deren eigene offene Sorte, sonst das Blatt über der Seite. Am Telefon füllt
// es den Schirm, und seine Knöpfe bleiben unten stehen.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeFunktion: _hf, hebeKonstante } = require('./helpers/quelle');

const APP = quelle();
const CSS = quelle('styles.css');

// sorteOeffnen gegen eine Seite, die gerade offen ist.
function oeffne({ seite = 'p-work', liste = true, gruppe = null, laden = [3], filter = { x: 1 } } = {}) {
  const log = [];
  let geladen = false;
  const welt = new Function(
    'log',
    'SEITE',
    'LISTE',
    'GRUPPE',
    'ARTEN',
    'FILTER',
    'laden',
    `const document = {
       querySelector: (sel) => (sel === '.page.active' ? { id: SEITE } : null),
       getElementById: (id) => (id === 'sp-batch-list' ? { classList: { contains: () => LISTE } } : null)
     };
     const t = (k) => k;
     const toast = (m, art) => log.push('toast:' + m + ':' + art);
     const lbSheetOpen = (id, teil) => log.push('blatt:' + id + ':' + teil);
     const msFormOeffnen = (id) => log.push('formular:' + id);
     const mushroomStrains = [{ id: 3 }, { id: 4 }];
     const renderBatches = () => log.push('chargen');
     const STAND = { offen: null, archiv: true };
     const _slStand = () => STAND;
     const SL_CHARGEN = {};
     const _lbChargenGruppe = (id) => (GRUPPE && GRUPPE.id === id ? GRUPPE : null);
     let _lbData = null;
     const _lbSpecies = () => (_lbData ? _lbData.map((strainId) => ({ strainId })) : []);
     const loadLabStock = () => {
       log.push('laden');
       return Promise.resolve().then(() => {
         _lbData = ARTEN;
         laden();
       });
     };
     let batchAttentionFilter = FILTER;
     let _chTeil = 'chargen';
     ${_hf('_lbArtOderSorte', APP)}
     ${_hf('sorteOeffnen', APP)}
     return { sorteOeffnen, STAND, setzeDaten: (a) => (_lbData = a), filter: () => batchAttentionFilter, teil: () => _chTeil };`
  )(log, seite, liste, gruppe, laden, filter, () => (geladen = true));
  return { ...welt, log, geladen: () => geladen };
}

describe('Eine Sorte öffnen, von wo auch immer', () => {
  it('fängt mit dem an, was die Seite meint: Labor im Labor und im Bedarf, sonst die Chargen', async () => {
    for (const [seite, teil] of [
      ['p-lab', 'labor'],
      ['p-bedarf', 'labor'],
      ['p-work', 'chargen'],
      ['p-strains', 'einstellungen']
    ]) {
      const w = oeffne({ seite });
      w.setzeDaten([3]);
      w.sorteOeffnen(3);
      assert.deepEqual(w.log, ['blatt:3:' + teil], seite);
    }
    const w = oeffne({ seite: 'p-lab' });
    w.setzeDaten([3]);
    w.sorteOeffnen(3, 'chargen');
    assert.deepEqual(w.log, ['blatt:3:chargen'], 'wer einen Teil sagt, bekommt ihn');
  });

  it('nimmt auf der Liste der Chargen deren offene Sorte, statt ein Blatt darüber zu legen', () => {
    const w = oeffne({ seite: 'p-batch', gruppe: { id: 3, key: 'id:3' } });
    w.sorteOeffnen(3, 'labor');
    assert.deepEqual(w.log, ['chargen']);
    assert.equal(w.STAND.offen, 'id:3');
    assert.equal(w.STAND.archiv, false);
    assert.equal(w.teil(), 'labor');
    assert.equal(w.filter(), null, 'ein Filter vom Dashboard würde sie verstecken');
  });

  it('legt auf Chargen doch das Blatt darüber, wenn die Sorte dort keine Charge hat oder die Liste nicht offen ist', () => {
    const ohne = oeffne({ seite: 'p-batch', gruppe: null });
    ohne.setzeDaten([3]);
    ohne.sorteOeffnen(3);
    assert.deepEqual(ohne.log, ['blatt:3:chargen']);
    const ansaetze = oeffne({ seite: 'p-batch', liste: false, gruppe: { id: 3, key: 'id:3' } });
    ansaetze.setzeDaten([3]);
    ansaetze.sorteOeffnen(3);
    assert.deepEqual(ansaetze.log, ['blatt:3:chargen']);
  });

  it('holt die Zahlen des Labors, wenn sie noch nicht da sind, und sagt es, wenn die Sorte fehlt', async () => {
    const w = oeffne({ seite: 'p-work', laden: [3] });
    w.sorteOeffnen(3);
    assert.deepEqual(w.log, ['laden']);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(w.log, ['laden', 'blatt:3:chargen']);
    // Weder das Labor noch Pilzsorten kennen sie: dann sagt es das.
    const fremd = oeffne({ seite: 'p-work', laden: [] });
    fremd.sorteOeffnen(9);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(fremd.log, ['laden', 'toast:todo.supplyNoSorte:err']);
    // Ohne die Zahlen des Labors steht ihr Blatt trotzdem, mit Einstellungen
    // und Stämmen (_lbArtOderSorte); vorher ging dann nur das Formular auf.
    const offline = oeffne({ seite: 'p-strains', laden: [] });
    offline.sorteOeffnen(4, 'einstellungen');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(offline.log, ['laden', 'blatt:4:einstellungen']);
  });
});

describe('Die Wege dorthin', () => {
  it('die Suche: eine Sorte öffnet ihr Blatt und leuchtet nicht mehr in Pilzsorten auf', () => {
    const typen = new Function(
      'sorteOeffnen',
      'gsNav',
      'gsStab',
      'kbZeige',
      'goToBatch',
      `return ${hebeKonstante('GS_TYPES', APP)
        .replace(/^const GS_TYPES = /, '')
        .replace(/;$/, '')};`
    );
    const geoeffnet = [];
    const art = typen(
      (id) => geoeffnet.push(id),
      () => {},
      () => {},
      () => {},
      () => {}
    ).find((k) => k.type === 'strain');
    art.go({ type: 'strain', id: 'Testart Alpha', key: 4 });
    assert.deepEqual(geoeffnet, [4]);
    assert.equal(art.flash, undefined);
  });

  it('Was ansteht, die Woche: der Name der Sorte öffnet ihr Blatt, der Knopf daneben tut, was er tat', () => {
    const zeile = new Function(
      'esc',
      'tp',
      'zoneDisplayName',
      '_planBtn',
      '_strainByKey',
      `${_hf('_planSorte', APP)}
       ${APP.match(/^const _planSorteAttrs = .*;$/m)[0]}
       ${_hf('_dashPlanRowHtml', APP)}
       return _dashPlanRowHtml;`
    )(
      (s) => String(s),
      (k, n) => n + ' Beutel',
      (z) => z,
      (it) => `<button class="btn" data-action="labmin-make" data-strain="${it.task.strainId}">np.go</button>`,
      () => null
    );
    const h = zeile({ kind: 'labmin', label: 'Testart Alpha', detail: '3 Petri', task: { strainId: 1 } });
    assert.match(
      h,
      /<button type="button" class="fs-sm todo-sorte" data-action="sorte-open" data-strain="1" data-teil="labor">Testart Alpha<\/button>/
    );
    assert.match(h, /<button class="btn" data-action="labmin-make" data-strain="1">np\.go<\/button>/);
    const charge = zeile({ kind: 'grain', label: 'C-1001', task: { strainId: 1 } });
    assert.doesNotMatch(charge, /todo-sorte/, 'eine Charge ist keine Sorte');
  });

  it('Was ansteht: ein Tipp mit sorte-open öffnet die Sorte, im Teil der Zeile', () => {
    assert.match(
      APP,
      /if \(action === 'sorte-open'\) \{\s*sorteOeffnen\(parseInt\(el\.dataset\.strain, 10\), el\.dataset\.teil\);\s*return;\s*\}/
    );
  });

  it('der Bedarf: jede Sorte dort öffnet ihr Blatt über denselben Weg', () => {
    assert.match(_hf('bedarfKlick', APP), /else if \(d\.bdArt\) sorteOeffnen\(Number\(d\.bdArt\)\);/);
  });
});

describe('Das Blatt als Ort einer Sorte', () => {
  it('lässt seine Knöpfe unten stehen, wenn die Zeilen rollen', () => {
    assert.match(CSS, /#m-lb \.modal \{\s*padding-bottom: 0;\s*\}/);
    assert.match(CSS, /#m-lb \.modal-btns \{\s*position: sticky;\s*bottom: 0;[^}]*background: var\(--c-surface\);/);
  });

  it('füllt am Telefon den Schirm', () => {
    const i = CSS.indexOf('@media (max-width: 768px) {\n  #m-ms .modal,\n  #m-lb .modal {');
    assert.ok(i > 0, 'keine Regel für das Blatt am Telefon');
    const block = CSS.slice(i, CSS.indexOf('\n}\n', i));
    assert.match(block, /width: 100%;\s*max-width: none;\s*height: 100dvh;\s*max-height: none;\s*border-radius: 0;/);
    assert.match(block, /env\(safe-area-inset-bottom, 0px\)/);
  });

  it('macht den Namen einer Sorte in der Woche groß genug für einen Finger', () => {
    assert.match(CSS, /\.todo-sorte \{[^}]*min-height: var\(--tap-sm\);/);
  });

  it('nimmt beim Öffnen einen Teil mit, und ohne ihn das Labor', () => {
    assert.match(_hf('lbSheetOpen', APP), /\{ teil: teil \|\| 'labor' \}/);
  });
});
