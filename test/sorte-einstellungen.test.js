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
    for (const k of ['recFruitDays', 'recSpawnPct']) assert.match(speichern, new RegExp(k + ': num\\(rec\\.' + k));
    // Das Soll ändert das Formular nicht mehr (12/2026): es schickt es nicht und
    // überschreibt es an der Sorte nicht mit 0.
    assert.doesNotMatch(speichern + _hf('_msReadRecipe', APP), /minMc|minPd|minLc|minSpawnKg/);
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
    assert.match(r, /teil === 'einstellungen'\s*\?\s*ms\s*\?\s*sorteEinstHtml\(ms, 'm-lb'\)/);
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
    })(MS, 'm-lb');
    assert.match(h, /^<div class="sl-einst-staemme"><div class="sl-einst-t">stamm\.manage<\/div>/);
    assert.match(h, /Teststamm A<span class="fs-meta stamm-use">stamm\.used\{"n":1\}<\/span>/);
    assert.match(h, /data-st-act="rename" data-id="7"/);
    assert.match(h, /data-st-act="delete" data-id="7"/);
    // Mit seinem Ort, und ohne value: das Getippte steht nicht im Markup.
    assert.match(
      h,
      /<input type="text" maxlength="60" autocomplete="off" data-st-neu="1" data-st-ort="m-lb" placeholder=/
    );
    assert.doesNotMatch(h, /value=/);
    assert.match(h, /data-st-act="add" data-sorte="1">stamm\.add</);
  });

  it('bietet an, was an Chargen steht, aber nicht in der Liste, und sagt, wenn es keine gibt', () => {
    const vorschlag = blatt({ batches: [{ strainId: 1, strainText: 'Teststamm B' }] })(MS);
    assert.match(vorschlag, /data-st-act="adopt" data-sorte="1" data-name="Teststamm B"/);
    const leer = blatt()(MS);
    assert.match(leer, /<div class="fs-meta stamm-leer">stamm\.empty<\/div>/);
    assert.match(leer, /data-st-neu="1"/, 'auch ohne Stämme ein Feld für den ersten');
  });

  it('zählt nur, was zu dieser Sorte gehört', () => {
    const h = blatt({
      staemme: [{ id: 7, strainId: 1, name: 'Teststamm A' }],
      batches: [
        { strainId: 1, strainText: 'Teststamm A' },
        { strainId: 2, strainText: 'Teststamm A' }
      ]
    })(MS);
    assert.match(h, /stamm\.used\{"n":1\}/);
  });

  it('legt mit dem Feld neben dem Knopf an, und mit Enter, aber nicht beim Bestätigen einer Eingabe', () => {
    assert.match(
      APP,
      /else if \(b\.dataset\.stAct === 'add'\) \{\s*const zeile = b\.closest\('\.stamm-add'\);\s*stammBlattAnlegen\(zeile && zeile\.querySelector\('\[data-st-neu\]'\)\);/
    );
    assert.match(
      APP,
      /if \(e\.key !== 'Enter' \|\| e\.repeat \|\| e\.isComposing \|\| e\.keyCode === 229 \|\| !e\.target\.closest\) return;\s*const inp = e\.target\.closest\('\[data-st-neu\]'\);\s*if \(!inp\) return;\s*e\.preventDefault\(\);\s*stammBlattAnlegen\(inp\);/
    );
    // Das Feld "+ Neu" in den Dialogen ebenso.
    assert.match(
      APP,
      /if \(e\.key !== 'Enter' \|\| e\.isComposing \|\| e\.keyCode === 229 \|\| !e\.target\.closest\) return;\s*const inp = e\.target\.closest\('\[data-stamm-neu\]'\);/
    );
    assert.match(APP, /if \(inp\) _stammGetippt\[_stammKey\(inp\)\] = inp\.value;/);
  });

  it('zeichnet nach jeder Änderung den offenen Teil neu, aber nicht mehr mit jeder Pilzsorten-Liste', () => {
    const neu = _hf('renderStaemme', APP);
    assert.match(neu, /if \(_lbSheet && _lbSheet\.teil === 'einstellungen'\) lbSheetRender\(\);/);
    assert.match(neu, /if \(_chTeil === 'einstellungen' && document\.getElementById\('p-batch'\)/);
    assert.doesNotMatch(_hf('renderStrains', APP), /renderStaemme/);
    assert.match(_hf('sorteEinstHtml', APP), /<\/dl>` \+\s*\/\/[^\n]*\n\s*stammBlattHtml\(ms, ort\) \+/);
    // Ein Blatt über einer beliebigen Seite folgt Änderungen anderer Geräte.
    assert.match(_hf('refresh', APP), /if \(_lbSheet && _lbSheet\.teil === 'einstellungen'\) lbSheetRender\(\);/);
  });
});

describe('Ein Stamm anlegen, ohne dass ein Feld verloren geht (nach Prüfung und Review)', () => {
  // Ein Feld wie im Browser: Wert, Fokus, Cursor, und wo es steht.
  const feld = (strainId, ort, wert, log, root) => ({
    value: wert,
    dataset: { stNeu: String(strainId), stOrt: ort },
    selectionStart: null,
    selectionEnd: null,
    focus() {
      log.push('fokus:' + ort);
    },
    setSelectionRange(a, b) {
      log.push('cursor:' + a + '-' + b);
    },
    closest: (sel) => (sel === '#m-lb-items, #ch-list' ? root : null),
    parentNode: { querySelector: () => root.knopf }
  });
  function welt() {
    const log = [];
    const api = new Function(
      'log',
      `const t = (k) => k;
       const toast = (m, art) => log.push('toast:' + m);
       let laeuft = null;
       const stammAnlegen = (id, name) => {
         log.push('anlegen:' + id + ':' + name);
         return new Promise((ok) => (laeuft = () => ok({ id: 9, name })));
       };
       const _stammGetippt = {};
       ${APP.match(/^const _stammKey = .*;$/m)[0]}
       ${_hf('_stammVergessen', APP)}
       ${_hf('stammNameSauber', APP)}
       ${_hf('stammFelderZurueck', APP)}
       const _stammLaeuft = new Set();
       ${_hf('stammBlattAnlegen', APP)}
       return { stammBlattAnlegen, stammFelderZurueck, _stammVergessen, getippt: _stammGetippt, fertig: () => laeuft() };`
    )(log);
    return { ...api, log };
  }

  it('nimmt das Feld neben dem Knopf, auch wenn ein anderes Feld derselben Sorte im Dokument steht', async () => {
    const w = welt();
    const knopf = { disabled: false };
    const ch = { knopf, querySelector: () => null };
    // Das leere Feld des geschlossenen Blatts zählt nicht: angelegt wird, was hier steht.
    const hier = feld(3, 'ch', 'Teststamm Nord', w.log, ch);
    const lauf = w.stammBlattAnlegen(hier);
    assert.equal(knopf.disabled, true, 'während es läuft, ist der Knopf aus');
    w.fertig();
    await lauf;
    assert.equal(knopf.disabled, false);
    assert.deepEqual(w.log, ['anlegen:3:Teststamm Nord']);
  });

  it('legt bei zwei Tipps hintereinander nur einmal an', async () => {
    const w = welt();
    const root = { knopf: { disabled: false }, querySelector: () => null };
    const f = feld(3, 'm-lb', 'Teststamm Nord', w.log, root);
    const eins = w.stammBlattAnlegen(f);
    const zwei = w.stammBlattAnlegen(f);
    w.fertig();
    await Promise.all([eins, zwei]);
    assert.deepEqual(
      w.log.filter((x) => x.startsWith('anlegen:')),
      ['anlegen:3:Teststamm Nord']
    );
  });

  it('leert danach das Feld am selben Ort und gibt ihm den Fokus, und vergisst das Getippte', async () => {
    const w = welt();
    const neu = { value: 'alt', focus: () => w.log.push('neu-fokus') };
    const root = { knopf: null, querySelector: (sel) => (sel === '[data-st-neu="3"]' ? neu : null) };
    const f = feld(3, 'ch', 'Teststamm Nord', w.log, root);
    w.getippt['ch:3'] = 'Teststamm Nord';
    const lauf = w.stammBlattAnlegen(f);
    w.fertig();
    await lauf;
    assert.equal(neu.value, '');
    assert.equal(w.log.at(-1), 'neu-fokus');
    assert.equal(w.getippt['ch:3'], undefined);
  });

  it('bringt nach einem Neuzeichnen das Getippte, den Fokus und den Cursor zurück, je Ort', () => {
    const w = welt();
    w.getippt['m-lb:3'] = 'Halb getippt';
    w.getippt['ch:3'] = 'Anderes';
    const root = {};
    const imBlatt = feld(3, 'm-lb', '', w.log, root);
    root.querySelectorAll = () => [imBlatt];
    w.stammFelderZurueck(root, { key: 'm-lb:3', von: 4, bis: 4 });
    assert.equal(imBlatt.value, 'Halb getippt');
    assert.deepEqual(w.log, ['fokus:m-lb', 'cursor:4-4']);
    w._stammVergessen('m-lb');
    assert.deepEqual(Object.keys(w.getippt), ['ch:3'], 'zu ist zu, Chargen bleibt');
  });

  it('vergisst beim Öffnen und Schließen des Blatts, und wenn auf Chargen eine andere Sorte aufgeht', () => {
    assert.match(_hf('lbSheetOpen', APP), /_stammVergessen\('m-lb'\);/);
    const zu = _hf('lbSheetClose', APP);
    assert.match(zu, /items\.innerHTML = '';\s*items\.__fp = '';/, 'ein geschlossenes Blatt hält kein Feld mehr');
    assert.match(zu, /_stammVergessen\('m-lb'\);/);
    assert.match(APP, /if \(_chEinstSorte !== g\.key\) _stammVergessen\('ch'\);/);
  });

  it('schreibt das Blatt nur neu, wenn sich etwas geändert hat, und hält das Feld über das Neuzeichnen', () => {
    const r = _hf('lbSheetRender', APP);
    assert.match(
      r,
      /if \(items\.__fp !== html\) \{\s*const merk = stammFokus\(items\);\s*items\.__fp = html;\s*items\.innerHTML = html;\s*stammFelderZurueck\(items, merk\);/
    );
    assert.match(
      APP,
      /const merk = spec\.merken \? spec\.merken\(el\) : null;\s*el\.innerHTML = html;\s*if \(spec\.zurueck\) spec\.zurueck\(el, merk\);/
    );
    assert.match(APP, /merken: \(el\) => stammFokus\(el\),\s*zurueck: \(el, merk\) => stammFelderZurueck\(el, merk\),/);
  });
});
