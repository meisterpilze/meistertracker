'use strict';
// Pilzsorten als Liste, das Formular im Fenster (Option C, Phase 4).
//
// Die Seite Pilzsorten hatte ein langes Formular neben einer Tabelle, deren
// Zeilen je fünf Knöpfe trugen: "+ Charge", "+ Labor", "Bearb.", "✕" und den
// Namen ohne Knopf. Jetzt ist sie eine Liste; ein Tipp öffnet das Blatt der
// Sorte im Teil Einstellungen, wo sie bearbeitet und gelöscht wird, und "+ Neue
// Sorte" öffnet dasselbe Formular, im Fenster #m-ms. "Im Programm" bleibt, wo
// es war: die Knöpfe oben auf der Seite.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeFunktion: _hf } = require('./helpers/quelle');

const APP = quelle();
const HTML = quelle('index.html');
const CSS = quelle('styles.css');

function liste({ sorten, batches = [], cultures = [] }) {
  const body = { innerHTML: '' };
  new Function(
    'document',
    'mushroomStrains',
    'batches',
    'cultures',
    `const t = (k, p) => (p ? k + JSON.stringify(p) : k);
     const esc = (s) => String(s);
     const renderSortenSchalter = () => {};
     const renderStaemme = () => {};
     const _msFillRecCopyOptions = () => {};
     const msRecipeSummary = (ms) => '<rezept:' + ms.recBatchType + '>';
     const WK_AN_CHEV = '<svg/>';
     ${_hf('renderStrains', APP)}
     renderStrains();`
  )({ getElementById: (id) => (id === 'strains-body' ? body : null) }, sorten, batches, cultures);
  return body.innerHTML;
}

describe('Pilzsorten als Liste', () => {
  const SORTEN = [
    {
      id: 1,
      name: 'Testart Alpha',
      kuerzel: 'TA',
      latin: 'Testus alphus',
      description: 'Testgenetik',
      recBatchType: 'block'
    },
    { id: 2, name: 'Testart Beta', kuerzel: 'TB', imProgramm: false }
  ];

  it('hat eine Zeile je Sorte, die ihr Blatt öffnet, mit Kürzel und dem, was an ihr hängt', () => {
    const h = liste({ sorten: SORTEN, batches: [{ strainId: 1 }, { strainId: 1 }], cultures: [{ strainId: 1 }] });
    assert.match(
      h,
      /^<button type="button" class="ms-zeile" data-ms-oeffnen="1" data-find="strain:1"><span class="ms-zeile-name">Testart Alpha<i class="ms-zeile-latein">Testus alphus<\/i><\/span><span class="sl-id">TA<\/span><span class="ms-zeile-unter">Testgenetik · <rezept:block> · 2 strains\.batches · 1 strains\.cultures<\/span><svg\/><\/button>/
    );
  });

  it('zeigt am Namen, was nicht im Programm ist, und trägt keine Knöpfe mehr in der Zeile', () => {
    const h = liste({ sorten: SORTEN });
    assert.match(
      h,
      /class="ms-zeile ms-off" data-ms-oeffnen="2"[^>]*><span class="ms-zeile-name">Testart Beta <small class="lb-paused">lb\.paused<\/small><\/span><span class="sl-id">TB<\/span><svg\/>/
    );
    assert.doesNotMatch(h, /onclick=|msQuickCharge|msQuickLabor|editMStrain|deleteMStrain/);
  });

  it('sagt, wenn es noch keine gibt', () => {
    assert.equal(liste({ sorten: [] }), '<div class="empty">strains.empty</div>');
  });

  it('steht auf der Seite mit "+ Neue Sorte", unter den Knöpfen für das Programm, ohne das Formular', () => {
    const seite = HTML.slice(HTML.indexOf('id="p-strains"'), HTML.indexOf('<!-- ══ LAB ══ -->'));
    assert.match(seite, /<button type="button" class="btn btn-p" id="ms-neu" data-i18n="strains\.new">/);
    assert.match(seite, /<div class="ms-liste" id="strains-body"><\/div>/);
    assert.ok(seite.indexOf('id="ms-schalter"') < seite.indexOf('id="strains-body"'));
    assert.doesNotMatch(seite, /id="ms-name"|<table/);
    // Die Karte Stämme ist auch weg: sie stehen im Teil Einstellungen der Sorte.
    assert.doesNotMatch(seite, /id="staemme-card"|id="st-sorte"/);
  });

  it('öffnet mit einer Zeile das Blatt im Teil Einstellungen, mit "+ Neue Sorte" das leere Formular', () => {
    assert.match(
      APP,
      /\$\('strains-body'\)\.addEventListener\('click', \(e\) => \{\s*const z = e\.target\.closest\('\[data-ms-oeffnen\]'\);\s*if \(z\) sorteOeffnen\(Number\(z\.dataset\.msOeffnen\), 'einstellungen'\);/
    );
    assert.match(APP, /\$\('ms-neu'\)\.addEventListener\('click', \(\) => msFormOeffnen\(null\)\);/);
  });

  it('ist eine Zeile, die ein Finger trifft', () => {
    assert.match(CSS, /\.ms-zeile \{[^}]*min-height: var\(--tap\);/);
  });
});

describe('Das Formular einer Pilzsorte, im Fenster', () => {
  function fenster({ ja = true } = {}) {
    const log = [];
    const klassen = new Set();
    const titelAttr = {};
    // Zwei Felder des Formulars: was darin steht, sagt, ob etwas geändert ist.
    const felder = [
      { type: 'text', value: '' },
      { type: 'checkbox', checked: false }
    ];
    const els = {
      'm-ms': { classList: { add: (k) => klassen.add(k), remove: (k) => klassen.delete(k) } },
      'm-ms-title': { textContent: '', setAttribute: (k, v) => (titelAttr[k] = v) },
      'ms-name': { focus: () => log.push('fokus') }
    };
    const api = new Function(
      'document',
      'log',
      'JA',
      `const t = (k) => k;
       const cancelMStrain = () => log.push('leer');
       const editMStrain = (id) => log.push('fuellen:' + id);
       const confirm2 = (titel, text, knopf, ja) => {
         log.push('frage:' + titel + ':' + knopf);
         if (JA) ja();
       };
       let _msFormStand = '';
       ${APP.match(/^const _msFormWerte = [\s\S]*?;$/m)[0]}
       ${_hf('msFormOeffnen', APP)}
       ${_hf('msFormZu', APP)}
       ${_hf('msFormVerlassen', APP)}
       return { msFormOeffnen, msFormZu, msFormVerlassen };`
    )(
      {
        getElementById: (id) => els[id],
        querySelectorAll: (sel) => (sel === '#m-ms input, #m-ms select, #m-ms textarea' ? felder : [])
      },
      log,
      ja
    );
    return {
      ...api,
      log,
      felder,
      offen: () => klassen.has('open'),
      titel: () => els['m-ms-title'].textContent,
      titelAttr
    };
  }

  it('geht leer auf für eine neue Sorte, gefüllt für eine, die man bearbeitet', () => {
    const neu = fenster();
    neu.msFormOeffnen(null);
    assert.deepEqual(neu.log, ['leer', 'fokus']);
    assert.equal(neu.titel(), 'strains.newTitle');
    assert.ok(neu.offen());
    const alt = fenster();
    alt.msFormOeffnen(3);
    assert.deepEqual(alt.log, ['leer', 'fuellen:3', 'fokus']);
    assert.equal(alt.titel(), 'strains.editTitle');
    // Mit seinem Schlüssel: ein Sprachwechsel lässt "bearbeiten" stehen.
    assert.equal(alt.titelAttr['data-i18n'], 'strains.editTitle');
    assert.match(_hf('editMStrain', APP), /setAttribute\('data-i18n', 'strains\.saveChanges'\)/);
  });

  it('fragt vor dem Verwerfen, wenn etwas geändert ist, und nur dann', () => {
    const still = fenster();
    still.msFormOeffnen(3);
    still.msFormVerlassen();
    assert.equal(still.offen(), false, 'nichts geändert: geht gleich zu');
    assert.ok(!still.log.some((x) => x.startsWith('frage:')));
    const nein = fenster({ ja: false });
    nein.msFormOeffnen(3);
    nein.felder[0].value = 'Testart Neu';
    nein.msFormVerlassen();
    assert.ok(nein.log.includes('frage:strains.discardTitle:strains.discard'));
    assert.equal(nein.offen(), true, 'nicht verworfen: es bleibt offen');
    const ja = fenster({ ja: true });
    ja.msFormOeffnen(null);
    ja.felder[1].checked = true;
    ja.msFormVerlassen();
    assert.equal(ja.offen(), false);
  });

  it('geht zu und vergisst, was darin stand', () => {
    const f = fenster();
    f.msFormOeffnen(3);
    f.msFormZu();
    assert.equal(f.offen(), false);
    assert.equal(f.log.at(-1), 'leer');
  });

  it('steht nach dem Blatt, mit denselben Feldern wie vorher, und Abbrechen ist immer da', () => {
    const lb = HTML.indexOf('id="m-lb"');
    const ms = HTML.indexOf('id="m-ms"');
    assert.ok(lb > 0 && ms > lb, 'nach #m-lb, damit es über dem Blatt aufgeht');
    const fenster = HTML.slice(ms, HTML.indexOf('<!-- Ein Regal-Artikel', ms));
    for (const id of [
      'ms-name',
      'ms-latin',
      'ms-kuerzel',
      'ms-desc',
      'ms-rec-type',
      'ms-min-mc',
      'ms-inc-max',
      'ms-week-blocks',
      'ms-edit-id'
    ])
      assert.match(fenster, new RegExp('id="' + id + '"'), id);
    assert.match(
      fenster,
      /<div class="modal-btns">\s*<button type="button" class="btn" id="ms-cancel-btn" data-i18n="strains\.cancel">Abbrechen<\/button>\s*<button type="button" class="btn btn-p" id="ms-save-btn"/
    );
    assert.doesNotMatch(_hf('editMStrain', APP) + _hf('cancelMStrain', APP), /ms-cancel-btn/);
  });

  it('geht mit Abbrechen, einem Tipp daneben und Escape zu', () => {
    assert.match(APP, /\$\('ms-cancel-btn'\)\.addEventListener\('click', msFormZu\);/);
    assert.match(
      APP,
      /\$\('m-ms'\)\.addEventListener\('click', \(e\) => \{\s*if \(e\.target\.id === 'm-ms'\) msFormVerlassen\(\);/
    );
    assert.match(APP, /'m-ms': \(\) => msFormVerlassen\(\),/);
    // Escape: erst das Formular, dann das Blatt darunter, je mit ihrem Schließen.
    assert.match(APP, /'m-worklist',[\s\S]{0,400}'m-ms',\s*'m-lb'\s*\];/);
    assert.match(APP, /else if \(id === 'm-ms'\) msFormVerlassen\(\);\s*else if \(id === 'm-lb'\) lbSheetClose\(\);/);
  });

  it('schließt nach dem Speichern und zeigt das Neue im Blatt; gelöscht geht auch das Blatt zu', () => {
    const speichern = _hf('saveMStrain', APP);
    assert.match(
      speichern,
      /renderStrains\(\);\s*msFormZu\(\);[\s\S]*if \(_lbSheet\) lbSheetRender\(\);\s*renderBatches\(\);\s*loadLabStock\(\);/
    );
    // Was der Teil Einstellungen zeigt, steht gleich nach dem Speichern an der Sorte.
    for (const k of ['recFruitDays', 'minMc', 'minPd', 'minLc', 'minSpawnKg', 'recSpawnPct'])
      assert.match(speichern, new RegExp(k + ': num\\(rec\\.' + k));
    assert.match(
      _hf('deleteMStrain', APP),
      /if \(_lbSheet && _lbSheet\.strainId === id\) lbSheetClose\(\);\s*renderBatches\(\);/
    );
  });

  it('ist breiter als ein Fenster sonst, und am Telefon so groß wie der Schirm', () => {
    assert.match(CSS, /#m-ms \.modal \{\s*max-width: 640px;/);
    assert.match(CSS, /@media \(max-width: 768px\) \{\s*#m-ms \.modal,\s*#m-lb \.modal \{\s*width: 100%;/);
    assert.match(CSS, /#m-ms \.modal-btns \{\s*position: sticky;\s*bottom: 0;/);
  });
});

describe('Der Teil Einstellungen im Blatt über der Seite', () => {
  it('steht dort wie auf Chargen, ohne Hilfe zum Labor und ohne den Knopf zum Ansetzen', () => {
    const r = _hf('lbSheetRender', APP);
    assert.match(r, /const labor = teil === 'labor';/);
    assert.match(r, /teil === 'einstellungen'\s*\?\s*ms\s*\?\s*sorteEinstHtml\(ms\)/);
    assert.match(_hf('lbSheetKnopf', APP), /\(st\.teil \|\| 'labor'\) === 'labor'/);
    assert.match(APP, /if \(lbKlick\(e\) \|\| sorteEinstKlick\(e\)\) return;/);
  });
});

describe('Was die Durchsicht fand (Option C, Phase 4)', () => {
  it('"Jetzt anlegen" öffnet das leere Formular über der Liste', () => {
    const log = [];
    new Function('go', 'msFormOeffnen', _hf('goCreateStrain', APP) + '\ngoCreateStrain();')(
      (p) => log.push('seite:' + p),
      (id) => log.push('formular:' + id)
    );
    assert.deepEqual(log, ['seite:strains', 'formular:null']);
  });

  it('Escape schließt nur das oberste: das Blatt auf Chargen bleibt, wenn ein Fenster zuging', () => {
    assert.match(APP, /else el\.classList\.remove\('open'\);[\s\S]{0,200}e\.preventDefault\(\);\s*return;/);
    assert.match(APP, /if \(e\.key === 'Escape' && !e\.defaultPrevented && chSheet\(\)/);
  });

  it('lässt in der Liste die zweite Zeile vor dem Pfeil enden, und die drei Teile passen auf 320 px', () => {
    assert.match(CSS, /\.ms-zeile-unter \{[^}]*grid-column: 1 \/ 3;/);
    assert.match(CSS, /@media \(max-width: 374px\) \{\s*\.sorte-teil \{\s*gap: 4px;\s*padding: 0 8px;/);
  });
});

describe('Die Stämme einer Sorte, im Teil Einstellungen', () => {
  // Sie standen in einer Karte unten auf Pilzsorten, alle Sorten untereinander.
  function blatt({ staemme = [], batches = [], cultures = [], getippt = {} } = {}) {
    return new Function(
      'STAEMME',
      'batches',
      'cultures',
      'GETIPPT',
      `const t = (k, p) => (p ? k + JSON.stringify(p) : k);
       const esc = (s) => String(s);
       const _stammGetippt = GETIPPT;
       const staemmeFor = (id) => STAEMME.filter((s) => s.strainId === id);
       ${_hf('stammNameSauber', APP)}
       ${_hf('stammGleich', APP)}
       ${_hf('_stammZaehler', APP)}
       ${_hf('stammBlattHtml', APP)}
       return stammBlattHtml;`
    )(staemme, batches, cultures, getippt);
  }
  const MS = { id: 1, name: 'Testart Alpha' };

  it('zeigt ihre Stämme mit Verwendung, Umbenennen und Löschen, und ein Feld für einen neuen', () => {
    const h = blatt({
      staemme: [{ id: 7, strainId: 1, name: 'Teststamm A' }],
      batches: [{ strainId: 1, strainText: 'Teststamm A' }]
    })(MS);
    assert.match(h, /^<div class="sl-einst-staemme"><div class="sl-einst-t">stamm\.manage<\/div>/);
    assert.match(h, /Teststamm A<span class="fs-meta stamm-use">stamm\.used\{"n":1\}<\/span>/);
    assert.match(h, /data-st-act="rename" data-id="7"/);
    assert.match(h, /data-st-act="delete" data-id="7"/);
    assert.match(h, /<input type="text" maxlength="60" autocomplete="off" data-st-neu="1" value=""/);
    assert.match(h, /data-st-act="add" data-sorte="1">stamm\.add</);
  });

  it('bietet an, was an Chargen steht, aber nicht in der Liste, und sagt, wenn es keine gibt', () => {
    const vorschlag = blatt({ batches: [{ strainId: 1, strainText: 'Teststamm B' }] })(MS);
    assert.match(vorschlag, /data-st-act="adopt" data-sorte="1" data-name="Teststamm B"/);
    const leer = blatt()(MS);
    assert.match(leer, /<div class="fs-meta stamm-leer">stamm\.empty<\/div>/);
    assert.match(leer, /data-st-neu="1"/, 'auch ohne Stämme ein Feld für den ersten');
  });

  it('behält, was im Feld getippt ist, wenn das Blatt neu gezeichnet wird', () => {
    assert.match(blatt({ getippt: { 1: 'Teststamm C' } })(MS), /data-st-neu="1" value="Teststamm C"/);
  });

  it('legt mit dem Knopf und mit Enter an, und zeichnet nach jeder Änderung den offenen Teil neu', () => {
    assert.match(
      APP,
      /else if \(b\.dataset\.stAct === 'add'\) stammBlattAnlegen\(parseInt\(b\.dataset\.sorte, 10\)\);/
    );
    assert.match(
      APP,
      /const inp = e\.target\.closest\('\[data-st-neu\]'\);\s*if \(!inp\) return;\s*e\.preventDefault\(\);\s*stammBlattAnlegen\(/
    );
    assert.match(APP, /if \(inp\) _stammGetippt\[inp\.dataset\.stNeu\] = inp\.value;/);
    const neu = _hf('renderStaemme', APP);
    assert.match(neu, /if \(_lbSheet && _lbSheet\.teil === 'einstellungen'\) lbSheetRender\(\);/);
    assert.match(neu, /if \(_chTeil === 'einstellungen' && document\.getElementById\('p-batch'\)/);
    assert.match(_hf('sorteEinstHtml', APP), /<\/dl>` \+\s*\/\/[^\n]*\n\s*stammBlattHtml\(ms\) \+/);
  });
});
