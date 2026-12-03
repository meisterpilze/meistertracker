'use strict';
// Der Laborteil einer Sorte an zwei Orten (Option C, Phase 2).
//
// Das Blatt einer Sorte im Labor (#m-lb) war das einzige mit Bestand, Soll,
// Ansetzen, Löschen und Kamera je Feld. Jetzt steht derselbe Teil auch in der
// offenen Sorte auf Chargen, umgeschaltet gegen ihre Chargen; und das Blatt
// über der Seite hat umgekehrt die Chargen der Sorte dazubekommen, mit dem,
// was ihr fehlt, oben. Beides ist derselbe Code. Dieser Test lässt ihn laufen:
// zwei Orte, zwei Stände, die einander nicht verstellen; ein Knopf unten, der
// zum Teil Labor gehört; und ein Blatt, das im Labor anfängt.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ROOT, quelle, hebeFunktion: _hf } = require('./helpers/quelle');

const APP = quelle();
const CSS = quelle('styles.css');
const HTML = quelle('index.html');

// Eine Konstante mit einem Pfeil oder einem Ausdruck, ein- oder mehrzeilig.
function pfeil(name) {
  const eine = APP.match(new RegExp('^const ' + name + ' = .*;$', 'm'));
  if (eine) return eine[0];
  // Ein Rumpf in Klammern endet, wo Prettier ihn schließt: `};` auf Spalte 0.
  const rumpf = APP.match(new RegExp('^const ' + name + ' = .*\\{\\r?\\n[\\s\\S]*?\\r?\\n\\};$', 'm'));
  if (rumpf) return rumpf[0];
  const m = APP.match(new RegExp('^const ' + name + ' =[\\s\\S]*?;$', 'm'));
  assert.ok(m, name + ' nicht in der Quelle gefunden — der Test muss mitgeführt werden');
  return m[0];
}
// Der Hörer des Blatts über der Seite, wie er in der Verdrahtung steht.
const HOERER = (() => {
  const m = APP.match(/\$\('m-lb'\)\.addEventListener\('click', \(e\) => \{[\s\S]*?\n {2}\}\);/);
  assert.ok(m, 'der Hörer von #m-lb ist nicht mehr da');
  return m[0];
})();

const ARTEN = [
  {
    strainId: 1,
    name: 'Testart Alpha',
    imProgramm: true,
    items: [
      { key: 'MC', have: 2, soll: 2, make: 0 },
      { key: 'PD', have: 1, soll: 4, make: 3, growing: 2, readyAt: '2026-12-05' },
      { key: 'GSKG', have: 0, soll: 4, make: 0 }
    ]
  },
  { strainId: 2, name: 'Testart Beta', imProgramm: true, items: [{ key: 'MC', have: 3, soll: 2, make: 0 }] }
];

function welt({ nachschub = {}, gruppe = { key: 'id:1', n: 2 } } = {}) {
  const els = {};
  const el = (id) => {
    if (!els[id]) {
      const k = new Set();
      els[id] = {
        id,
        innerHTML: '',
        textContent: '',
        hidden: false,
        classList: {
          add: (x) => k.add(x),
          remove: (x) => k.delete(x),
          contains: (x) => k.has(x),
          toggle: (x, an) => (an ? k.add(x) : k.delete(x))
        },
        parentElement: { hidden: false }
      };
    }
    return els[id];
  };
  const log = [];
  const api = new Function(
    'document',
    'log',
    'ARTEN',
    'NACHSCHUB',
    'GRUPPE',
    `const esc = (s) => String(s);
     const t = (k, p) => (p ? k + JSON.stringify(p) : k);
     const fmtKg = (n) => String(n);
     const fmtDtShort = (d) => String(d);
     const fmtDtTime = (d) => String(d);
     const _kbPlanHtml = () => '<plan>';
     const setTimeout = () => 0;
     const clearTimeout = () => {};
     const lbSollSave = (id, i, n) => log.push('soll:' + id + ':' + i.key + ':' + n);
     const lbAnsetzen = (id, menge) => log.push('ansetzen:' + id + ':' + JSON.stringify(menge));
     const msQuickLabor = (id) => log.push('laborarbeit:' + id);
     const openLabCheck = (o) => log.push('kamera:' + o.strainId + ':' + o.kind);
     const lbWegLoeschen = (ort) => log.push('weg:' + (ort || 'blatt'));
     const lbProgrammAendern = () => log.push('programm');
     const goToBatch = (id) => log.push('charge:' + id);
     const sorteEinstKlick = () => false;
     const _slStand = () => STAND;
     const STAND = { mehr: {} };
     const SL_CHARGEN_BLATT = {};
     const SL_CHARGEN = {
       vorher: () => log.push('vorher'),
       kopfTun: { charge: (key) => log.push('charge-neu:' + key), korn: (key) => log.push('korn:' + key) }
     };
     const _chNachschub = new Map(Object.entries(NACHSCHUB));
     const _lbChargenGruppe = (id) => (GRUPPE && id === 1 ? GRUPPE : null);
     const _anzahl = (g) => g.n;
     const _lbChargenHtml = (g, key) => '<chargen:' + key + '>';
     const sorteEinstHtml = (ms, ort) => '<einst:' + ms.id + ':' + ort + '>';
     const _stammGetippt = {};
     const mushroomStrains = [{ id: 1 }, { id: 2 }];
     const _strainByKey = (key) => mushroomStrains.find((m) => 'id:' + m.id === key) || null;
     let _chTeil = 'labor';
     let _lbData = { species: ARTEN };
     let _lbSheet = null;
     let _lbNeben = null;
     ${pfeil('_lbSpecies')}
     ${pfeil('_lbFehlt')}
     ${pfeil('_lbVon')}
     ${pfeil('_lbId')}
     ${pfeil('_lbStandNeu')}
     ${pfeil('_lbAnsetzbar')}
     ${pfeil('_lbMengeSumme')}
     ${pfeil('_lbZahl')}
     ${pfeil('_lbSollText')}
     ${pfeil('KAMERA_SVG')}
     ${pfeil('_lbPruefenHtml')}
     ${pfeil('_lbZeilenHtml')}
     ${pfeil('_lbNeuZeichnen')}
     ${pfeil('_lbKnopfText')}
     ${_hf('_lbLang', APP)}
     ${_hf('_lbSub', APP)}
     ${_hf('_lbZahlenHtml', APP)}
     ${_hf('_lbWegTyp', APP)}
     ${_hf('_lbSheetZeile', APP)}
     ${_hf('lbSheetOpen', APP)}
     ${_hf('lbSheetClose', APP)}
     ${pfeil('_stammKey')}
     ${_hf('_stammVergessen', APP)}
     ${_hf('stammFokus', APP)}
     ${_hf('stammFelderZurueck', APP)}
     ${_hf('_lbArtOderSorte', APP)}
     ${_hf('lbSheetRender', APP)}
     ${_hf('lbNebenHtml', APP)}
     ${_hf('lbNebenKnopfHtml', APP)}
     ${_hf('lbNebenRender', APP)}
     ${_hf('_lbSorteVon', APP)}
     ${_hf('lbSheetKnopf', APP)}
     ${_hf('lbKlick', APP)}
     ${_hf('lbMengeAnsetzen', APP)}
     ${_hf('lbMakeStep', APP)}
     ${_hf('lbSollZeigen', APP)}
     ${_hf('lbSollStep', APP)}
     ${_hf('lbWegZeigen', APP)}
     ${_hf('lbScannen', APP)}
     ${_hf('sorteFaelligHtml', APP)}
     ${_hf('sorteTeileHtml', APP)}
     let hoerer = null;
     const $ = () => ({ addEventListener: (art, f) => (hoerer = f) });
     ${HOERER}
     return {
       lbSheetOpen, lbNebenHtml, lbNebenKnopfHtml, lbNebenRender, lbKlick, lbMakeStep, lbSollZeigen, _lbSorteVon, _lbZeilenHtml,
       blatt: () => _lbSheet,
       neben: () => _lbNeben,
       nebenAuf: (id) => (_lbNeben = _lbStandNeu(id)),
       teil: () => _chTeil,
       hoerer: (e) => hoerer(e),
       STAND
     };`
  )({ getElementById: el }, log, ARTEN, nachschub, gruppe);
  return { ...api, els, log, el };
}
// Ein Tipp auf ein Element mit diesen Daten; `wo` ist sein Attribut.
const tipp = (wo, dataset = {}, id = '') => ({
  target: { id, closest: (sel) => (sel === wo || sel.startsWith(wo + '=') ? { dataset } : null) }
});

describe('Der Laborteil an zwei Orten', () => {
  it('schreibt seine Zeilen mit den ids seines Orts', () => {
    const w = welt();
    w.lbSheetOpen(1);
    w.nebenAuf(1);
    const blatt = w._lbZeilenHtml(ARTEN[0]);
    const chargen = w._lbZeilenHtml(ARTEN[0], 'ch');
    assert.match(blatt, /id="m-lb-make-MC"/);
    assert.match(blatt, /id="m-lb-sollt-PD"/);
    assert.doesNotMatch(blatt, /id="ch-lb-/);
    assert.match(chargen, /id="ch-lb-make-MC"/);
    assert.match(chargen, /id="ch-lb-sollt-PD"/);
    assert.doesNotMatch(chargen, /id="m-lb-/);
  });

  it('hat an jedem Ort seinen eigenen Stand: was man auf Chargen eintippt, bleibt dort', () => {
    const w = welt();
    w.lbSheetOpen(1);
    w.nebenAuf(1);
    w.lbMakeStep('MC', 1, 'ch');
    w.lbMakeStep('MC', 1, 'ch');
    assert.deepEqual(w.neben().make, { MC: 2 });
    assert.deepEqual(w.blatt().make, {});
    assert.equal(w.els['ch-lb-make-MC'].textContent, '2');
    assert.equal(w.els['m-lb-make-MC'], undefined, 'im Blatt über der Seite ändert sich nichts');

    w.el('ch-lb-items');
    w.lbSollZeigen('PD', 'ch');
    assert.equal(w.neben().sollOffen, 'PD');
    assert.equal(w.blatt().sollOffen, null);
    assert.match(w.els['ch-lb-items'].innerHTML, /id="ch-lb-soll-PD"/, 'nur die Zeilen auf Chargen neu');
  });

  it('kennt eine Sorte der Chargen-Liste nur, wenn das Labor sie kennt', () => {
    const w = welt();
    assert.equal(w._lbSorteVon('id:2').strainId, 2);
    assert.equal(w._lbSorteVon('id:9'), null);
    assert.equal(w._lbSorteVon('n:alte sorte'), null);
  });

  it('hat auf Chargen seinen Knopf für sich, "+ Laborarbeit", wenn nichts anzusetzen ist', () => {
    const w = welt();
    w.nebenAuf(2);
    assert.equal(
      w.lbNebenHtml(ARTEN[1]),
      '<div class="sl-lb" id="ch-lb-items">' + w._lbZeilenHtml(ARTEN[1], 'ch') + '</div>'
    );
    assert.equal(
      w.lbNebenKnopfHtml(ARTEN[1]),
      '<button type="button" class="btn btn-p btn-sm" id="ch-lb-make" data-lb-act="make">lb.plusWork</button>'
    );
    // Er öffnet die eine Laborarbeit für die Sorte, jede Art, wie "+ Labor" früher.
    w.lbKlick(tipp('[data-lb-act]', { lbAct: 'make' }), 'ch');
    assert.equal(w.log.at(-1), 'laborarbeit:2');

    w.nebenAuf(1);
    assert.match(w.lbNebenKnopfHtml(ARTEN[0]), /data-lb-act="make">np\.goAll<\/button>$/, 'der Petri fehlt');
    w.lbMakeStep('MC', 1, 'ch');
    assert.equal(w.els['ch-lb-make'].textContent, 'lb.goN{"n":1}');
    assert.equal(w.els['ch-lb-make'].hidden, false);
  });

  it('nimmt einen Tipp für den Ort, an dem er geschieht, und lässt den Rest liegen', () => {
    const w = welt();
    w.lbSheetOpen(1);
    w.nebenAuf(1);
    assert.equal(w.lbKlick(tipp('[data-lb-make]', { lbKey: 'PD', lbMake: '1' }), 'ch'), true);
    assert.deepEqual(w.neben().make, { PD: 1 });
    assert.equal(w.lbKlick(tipp('[data-lb-soll]', { lbSoll: 'MC' })), true);
    assert.equal(w.blatt().sollOffen, 'MC');
    assert.equal(w.neben().sollOffen, null);
    assert.equal(w.lbKlick(tipp('[data-lb-act]', { lbAct: 'weg' }), 'ch'), true);
    assert.equal(w.lbKlick(tipp('[data-lb-scan]', { lbScan: 'MC' }), 'ch'), true);
    assert.deepEqual(w.log.slice(-2), ['weg:ch', 'kamera:1:MC']);
    assert.equal(w.lbKlick(tipp('[data-sorte-teil]', { sorteTeil: 'labor' }), 'ch'), false);
    assert.equal(w.lbKlick(tipp('[data-lb-act]', { lbAct: 'close' })), false, 'Schließen ist Sache des Blatts');
  });

  it('setzt an, was eingetippt ist, und fängt auf Chargen danach wieder bei 0 an', () => {
    const w = welt();
    w.nebenAuf(1);
    w.el('ch-lb-items');
    w.lbMakeStep('MC', 1, 'ch');
    w.lbKlick(tipp('[data-lb-act]', { lbAct: 'make' }), 'ch');
    assert.equal(w.log.at(-1), 'ansetzen:1:{"MC":1}');
    assert.deepEqual(w.neben().make, {});
    // Ohne eingetippte Zahl: alles, was fehlt, wie bisher.
    w.lbSheetOpen(1);
    w.lbKlick(tipp('[data-lb-act]', { lbAct: 'make' }));
    assert.equal(w.log.at(-1), 'ansetzen:1:null');
  });
});

describe('Das Blatt einer Sorte über der Seite', () => {
  it('fängt im Labor an, mit dem, was fehlt, und dem Umschalter darüber', () => {
    const w = welt({ nachschub: { 'id:1': 'now' } });
    w.lbSheetOpen(1);
    assert.equal(w.els['m-lb'].classList.contains('open'), true);
    assert.equal(w.blatt().teil, 'labor');
    assert.ok(w.log.includes('vorher'), 'Nachschub aus derselben Rechnung wie auf Chargen');
    const kopf = w.els['m-lb-kopf'].innerHTML;
    assert.match(kopf, /^<div class="sl-faellig sl-faellig-now">.*data-sl-kopf-tun="korn" data-sl-key="id:1"/);
    assert.match(kopf, /data-sorte-teil="chargen" aria-pressed="false">nav\.batches <span class="sorte-n">2<\/span>/);
    assert.match(kopf, /data-sorte-teil="labor" aria-pressed="true">nav\.lab <i class="sorte-fehlt"/);
    assert.doesNotMatch(kopf, /data-sl-kopf-tun="charge"/, '"+ Charge" gehört zu den Chargen');
    assert.equal(w.els['m-lb-help'].hidden, false);
    assert.match(w.els['m-lb-items'].innerHTML, /class="lb-line[^"]*">.*id="m-lb-make-MC"/);
    assert.equal(w.els['m-lb-make'].hidden, false);
    assert.equal(w.els['m-lb-make'].textContent, 'np.goAll');
  });

  it('zeigt mit Chargen die Chargen der Sorte, ohne Hilfe zum Labor und ohne den Knopf zum Ansetzen', () => {
    const w = welt();
    w.lbSheetOpen(1);
    w.hoerer(tipp('[data-sorte-teil]', { sorteTeil: 'chargen' }));
    assert.equal(w.blatt().teil, 'chargen');
    assert.equal(w.els['m-lb-items'].innerHTML, '<chargen:id:1>');
    assert.equal(w.els['m-lb-help'].hidden, true);
    assert.equal(w.els['m-lb-make'].hidden, true);
    assert.match(w.els['m-lb-kopf'].innerHTML, /data-sl-kopf-tun="charge" data-sl-key="id:1">strains\.addCharge/);
    // Eine Sorte ohne Chargen: ihr Schlüssel aus Pilzsorten, null Chargen.
    w.lbSheetOpen(2);
    w.hoerer(tipp('[data-sorte-teil]', { sorteTeil: 'chargen' }));
    assert.equal(w.els['m-lb-items'].innerHTML, '<chargen:id:2>');
    assert.match(w.els['m-lb-kopf'].innerHTML, /<span class="sorte-n">0<\/span>/);
  });

  it('führt mit einer Charge zu ihr auf Chargen, und mit den Knöpfen der Sorte zu dem, was sie öffnen', () => {
    const w = welt();
    w.lbSheetOpen(1);
    w.hoerer(tipp('[data-sl-id]', { slId: 'TA-101026-01' }));
    assert.equal(w.blatt(), null, 'das Blatt geht zu');
    assert.equal(w.teil(), 'chargen', 'dort steht die Charge, nicht das Labor');
    assert.equal(w.log.at(-1), 'charge:TA-101026-01');

    w.lbSheetOpen(1);
    w.hoerer(tipp('[data-sl-kopf-tun]', { slKopfTun: 'charge', slKey: 'id:1' }));
    assert.equal(w.blatt(), null);
    assert.equal(w.log.at(-1), 'charge-neu:id:1');

    w.lbSheetOpen(1);
    w.hoerer(tipp('[data-sl-mehr]', { slMehr: 'id:1|INCUBATING' }));
    assert.equal(w.STAND.mehr['id:1|INCUBATING'], true);
    assert.ok(w.blatt(), 'mehr zeigen lässt das Blatt offen');
  });

  it('nimmt Tipps in seine Zeilen über denselben Weg wie Chargen', () => {
    const w = welt();
    w.lbSheetOpen(1);
    w.hoerer(tipp('[data-lb-make]', { lbKey: 'MC', lbMake: '1' }));
    assert.deepEqual(w.blatt().make, { MC: 1 });
    assert.equal(w.neben(), null);
    w.hoerer(tipp('[data-lb-act]', { lbAct: 'programm' }));
    assert.equal(w.log.at(-1), 'programm');
    w.hoerer({ target: { id: 'm-lb', closest: () => null } });
    assert.equal(w.blatt(), null, 'der Grund macht zu');
  });

  it('hat im Fenster einen Platz für den Kopf, und die Hilfe zum Labor ist ansprechbar', () => {
    assert.match(HTML, /<div id="m-lb-kopf"><\/div>\s*<p class="lb-help" id="m-lb-help" data-i18n="lb\.sheetHelp">/);
  });
});

describe('Chargen und die Zahlen des Labors', () => {
  it('holt sie, wenn Chargen aufgeht und bei jedem Abgleich dort, und zeichnet neu, wenn sie kommen', () => {
    assert.match(_hf('go', APP), /if \(page === 'batch'\) \{\s*renderBatches\(\);\s*loadLabStock\(\);/);
    assert.match(APP, /if \(id === 'batch'\) \{\s*renderBatches\(\);\s*loadLabStock\(\);/);
    const laden = _hf('loadLabStock', APP);
    assert.match(
      laden,
      /if \(document\.getElementById\('p-batch'\)\?\.classList\.contains\('active'\)\) renderBatches\(\);/
    );
    assert.match(laden, /if \(_lbNeben\) lbNebenRender\(\);/);
    assert.match(
      _hf('kulturenLoeschen', APP),
      /if \(_lbSheet\) lbSheetRender\(\);\s*if \(_lbNeben\) lbNebenRender\(\);/
    );
  });

  it('wartet beim Soll je Sorte und Feld, nicht nur je Feld', () => {
    assert.match(_hf('lbSollStep', APP), /const tk = sp\.strainId \+ ':' \+ key;\s*clearTimeout\(_lbTimer\[tk\]\);/);
  });
});

describe('Wie der Teil Labor auf Chargen steht', () => {
  it('rollt für sich, neben der Liste wie als Blatt, und der Umschalter ist groß genug für einen Finger', () => {
    assert.match(CSS, /\.sl-zwei \.sl-lb,\s*\.sl-zwei \.sl-einst \{\s*flex: 1;\s*min-height: 0;\s*overflow-y: auto;/);
    assert.match(CSS, /\.sl-mit-blatt \.sl-lb \{\s*flex: 1;\s*min-height: 0;\s*overflow-y: auto;/);
    assert.match(CSS, /\.sl-zwei \.sl-seite-zeile,\s*\.sl-zwei \.sorte-teile \{\s*flex: none;/);
    assert.match(CSS, /#ch-lb-make\[hidden\] \{\s*display: none;/);
    assert.match(CSS, /\.sorte-teil \{[^}]*min-height: var\(--tap-sm\);/);
  });

  it('heißt in jeder Sprache etwas', () => {
    for (const code of ['de', 'en', 'pt']) {
      global.window = {};
      delete require.cache[require.resolve(path.join(ROOT, 'lang', code + '.js'))];
      require(path.join(ROOT, 'lang', code + '.js'));
      const L = global.window.LANG[code];
      for (const k of ['sl.ch.parts', 'sl.ch.labShort', 'sl.ch.noneRunning'])
        assert.ok(L[k] && L[k] !== k, code + ' ' + k);
    }
  });
});

describe('Der Laborteil, gut zu lesen (nach Rückmeldung)', () => {
  it('zeigt Bestand und was wächst groß, die Zahl zuerst, und den Rest klein darunter', () => {
    const w = welt();
    w.lbSheetOpen(1);
    const h = w._lbZeilenHtml(ARTEN[0]);
    assert.match(h, /<div class="lb-zahlen"><span class="lb-da"><b>2<\/b> lb\.haveWord<\/span><\/div>/);
    assert.match(
      h,
      /<div class="lb-zahlen"><span class="lb-da"><b>1<\/b> lb\.haveWord<\/span><span class="lb-waechst"><b>\+2<\/b> lb\.growingWord\{"date":"2026-12-05"\}<\/span><\/div>/
    );
    assert.match(h, /<span class="lb-da lb-null"><b>0<\/b> lb\.haveWord/, '0 steht leise da');
    assert.doesNotMatch(h, /lb\.have\{|lb\.growing\{/, 'nicht mehr im kleinen Satz');
  });

  it('hat über den Zeilen eine Kamera für die ganze Sorte, und an den Zeilen keine', () => {
    const w = welt();
    w.lbSheetOpen(1);
    const h = w._lbZeilenHtml(ARTEN[0]);
    assert.match(
      h,
      /^<div class="lb-pruefen"><button[^>]*data-lb-scan="alle"[^>]*><svg[\s\S]*?<span>lb\.checkAll<\/span><\/button><\/div><div class="lb-line/
    );
    assert.equal((h.match(/data-lb-scan=/g) || []).length, 1, 'eine, nicht eine je Zeile');
    w.lbKlick(tipp('[data-lb-scan]', { lbScan: 'alle' }));
    assert.equal(w.log.at(-1), 'kamera:1:alle');
  });
});
