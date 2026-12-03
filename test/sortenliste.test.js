'use strict';
// Eine Liste für Kulturbibliothek, Körnerbrut und Chargen.
//
// Alle drei waren Tabellen: am Telefon Karten untereinander, mit Filtern und
// einer Suche davor. Jetzt sind sie eine Sortenliste: eine Zeile je Sorte mit
// ihren Zahlen, ein Tipp klappt sie an Ort und Stelle auf, ein Tipp auf einen
// Eintrag öffnet sein Fenster, oben der Scan-Knopf, hinten das Archiv. Was die
// Liste ist, steht einmal in app.js (slRender und Freunde); jede Seite sagt nur,
// was ihre Einträge sind. Dieser Test lässt den echten Code laufen, mit allen
// drei Beschreibungen, und prüft, dass sie sich gleich bedienen.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeFunktion: _hf } = require('./helpers/quelle');

const APP = quelle();
const HTML = quelle('index.html');
const TAG = 864e5;
const JETZT = Date.parse('2026-10-28T12:00:00Z');
const vor = (tage) => new Date(JETZT - tage * TAG).toISOString();
const in_ = (tage) => new Date(JETZT + tage * TAG).toISOString();

// Der Block von der Sortenliste bis zum Ende der Körnerbrut, wie er in app.js steht.
const BLOCK = (() => {
  const a = APP.indexOf('// ── Sortenliste ──');
  const b = APP.indexOf('// Die Beutel einer Charge als Knöpfe');
  assert.ok(a > 0 && b > a, 'Sortenliste-Block nicht gefunden');
  return APP.slice(a, b);
})();

function welt({
  cultures = [],
  batches = [],
  status = {},
  beutel = {},
  kg = {},
  nachschub = [],
  filter = null,
  ernten = [],
  labor = [],
  sorten = [
    { id: 1, name: 'Testart Alpha' },
    { id: 2, name: 'Testart Beta' }
  ]
} = {}) {
  const els = {};
  const el = (id) =>
    (els[id] = els[id] || {
      id,
      innerHTML: '',
      textContent: '',
      attrs: {},
      setAttribute(k, v) {
        this.attrs[k] = v;
      }
    });
  const geoeffnet = [];
  const api = new Function(
    'document',
    'geoeffnet',
    'JETZT',
    'STATUS',
    'BEUTEL',
    'KG',
    'NACHSCHUB',
    'FILTER',
    'ERNTEN',
    'LABOR',
    `const Date = class extends globalThis.Date {
       constructor(...a) { super(...(a.length ? a : [JETZT])); }
       static now() { return JETZT; }
     };
     let cultures = ${JSON.stringify(cultures)};
     let batches = ${JSON.stringify(batches)};
     const mushroomStrains = ${JSON.stringify(sorten)};
     const esc = (s) => String(s);
     const t = (k, p) => (p ? k + JSON.stringify(p) : k);
     const loc = () => 'de';
     const spDot = () => '';
     const syMl = (c) => (c && c.type === 'SY' ? c.ml || 10 : null);
     const fmtDtShort = (d) => String(d).slice(8, 10) + '.' + String(d).slice(5, 7) + '.';
     const fmtKg = (n, d) => n.toFixed(d).replace('.', ',');
     const getStatus = (id) => ({ status: STATUS[id] || 'INCUBATING' });
     const _stageBagsOf = (b) => ({ spawn: 0, incubation: 0, fruiting: 0, ...(BEUTEL[b.batchId] || {}) });
     const _grainKgOf = (b) => KG[b.batchId] || 0;
     const sorteRollup = () => NACHSCHUB;
     const isArchivedStatus = (s) => ['DONE', 'EMPTY', 'CONTAM'].includes(s);
     let batchAttentionFilter = FILTER;
     const renderBatchAttentionBanner = () => {};
     const openCultureSheet = (c) => geoeffnet.push('kultur:' + c.id);
     const openChargeSheet = (b) => geoeffnet.push('charge:' + b.batchId);
     const openMoveBatchModal = (id) => geoeffnet.push('umzug:' + id);
     const openNote = (id) => geoeffnet.push('notiz:' + id);
     const harvests = ERNTEN;
     // Der Teil Labor (Option C, Phase 2): seine Zeilen und Tipps prüft
     // test/sorte-labor.test.js; hier, wo er steht und wann.
     let _lbNeben = null;
     const _lbSorteVon = (key) => LABOR.find((sp) => 'id:' + sp.strainId === key) || null;
     ${APP.match(/^const _lbFehlt = .*;$/m)[0]}
     ${APP.match(/^const _lbStandNeu = .*;$/m)[0]}
     const lbNebenHtml = (sp) => '<div class="sl-lb">labor:' + sp.strainId + '</div>';
     const lbNebenKnopfHtml = (sp) => '<knopf:' + sp.strainId + '>';
     // Der Teil Einstellungen (Phase 4): sorteEinstHtml läuft echt.
     // Die Stämme im Teil Einstellungen prüft test/sorte-einstellungen.test.js.
     const stammBlattHtml = (ms) => '<staemme:' + ms.id + '>';
     const stammFokus = () => null;
     const stammFelderZurueck = () => {};
     const _stammVergessen = () => {};
     const msRecipeSummary = (ms) => '<rezept:' + (ms.recBatchType || '-') + '>';
     const msFormOeffnen = (id) => geoeffnet.push('formular:' + id);
     const deleteMStrain = (id) => geoeffnet.push('loeschen:' + id);
     const lbKlick = (e) => {
       const x = e.target.closest('[data-lb-make]');
       if (!x) return false;
       geoeffnet.push('lb-make:' + x.dataset.lbMake);
       return true;
     };
     const _strainByKey = (key) => mushroomStrains.find((m) => 'id:' + m.id === key) || null;
     const msQuickLabor = (id) => geoeffnet.push('labor:' + id);
     const _msqPickType = (art) => geoeffnet.push('art:' + art);
     const msQuickCharge = (id) => geoeffnet.push('charge-neu:' + id);
     const wkbOpen = () => geoeffnet.push('charge-neu');
     const wkfOpen = (art) => geoeffnet.push('ablauf:' + art);
     const wkfPickBatch = (id) => geoeffnet.push('ablauf-charge:' + id);
     const toast = (m) => geoeffnet.push('toast:' + m);
     const scan = {};
     const updateSD = () => {};
     const openCamScan = () => geoeffnet.push('kamera');
     ${_hf('_spKey', APP)}
     ${_hf('sorteKey', APP)}
     ${_hf('sorteName', APP)}
     ${_hf('_strainKeys', APP)}
     ${BLOCK}
     const liste = { kb: SL_KULTUREN, ch: SL_CHARGEN, gr: SL_KOERNER };
     const klick = (id, attr, wert) =>
       slKlick(liste[id], {
         target: {
           closest: (sel) =>
             sel === '[data-' + attr + ']'
               ? { dataset: { [attr.replace(/-(.)/g, (_, x) => x.toUpperCase())]: wert } }
               : null
         }
       });
     const klickKopf = (id, name, key) =>
       slKlick(liste[id], {
         target: { closest: (sel) => (sel === '[data-sl-kopf-tun]' ? { dataset: { slKopfTun: name, slKey: key } } : null) }
       });
     return {
       liste, slRender, slArchiv, slZeige, slScan, klick, klickKopf, kbZeige, renderBatches, renderGrainBatches, renderCultures,
       klickMit: (id, sel, dataset) =>
         slKlick(liste[id], { target: { closest: (s) => (s === sel ? { dataset } : null) } }),
       neben: () => _lbNeben,
       teil: () => _chTeil,
       _lbChargenGruppe,
       _lbChargenHtml,
       sorteEinstHtml
     };`
  )(
    { getElementById: el, querySelector: () => null },
    geoeffnet,
    JETZT,
    status,
    beutel,
    kg,
    nachschub,
    filter,
    ernten,
    labor
  );
  return {
    ...api,
    els,
    geoeffnet,
    html: (id) => els[id + '-list'].innerHTML,
    zeichne: (id) => api.slRender(api.liste[id])
  };
}
const k = (id, type, strainId, created, o = {}) => ({ id, type, strainId, status: 'active', created, ...o });
const ch = (batchId, strainId, created, due, o = {}) => ({ batchId, strainId, created, due, qty: 10, bags: [], ...o });
const zeilen = (h) => (h.match(/data-sl-id=/g) || []).length;

describe('Sortenliste: Kulturbibliothek', () => {
  const KULTUREN = [
    k('PD-TB-011026-01', 'PD', 2, vor(27)),
    k('PD-TA-090926-01', 'PD', 1, vor(49)),
    k('PD-TA-090926-02', 'PD', 1, vor(49)),
    k('LC-TA-170926-01', 'LC', 1, vor(41), { status: 'stored' }),
    k('SY-TA-211026-01', 'SY', 1, vor(7), { ml: 20 }),
    k('PD-TA-011026-03', 'PD', 1, vor(27), { status: 'contam' }),
    k('SY-TA-011026-02', 'SY', 1, vor(27), { status: 'sold' })
  ];

  it('zeigt je Sorte eine Zeile mit dem, was da ist, nach Namen', () => {
    const w = welt({ cultures: KULTUREN });
    w.renderCultures();
    const h = w.html('kb');
    assert.ok(h.indexOf('Testart Alpha') < h.indexOf('Testart Beta'));
    assert.match(
      h,
      /data-sl-sorte="id:1"[^>]*>.*lb\.short\.LC <b>1<\/b>.*lb\.short\.PD <b>2<\/b>.*lb\.short\.SYall <b>1<\/b>/
    );
    assert.equal(zeilen(h), 0, 'zugeklappt: keine einzelne Kultur');
    assert.equal(w.els['kb-count'].textContent, 'kb.count{"n":5}');
    assert.equal(w.els['kb-archiv'].textContent, 'sl.archive{"n":2}');
  });

  it('ein Tipp klappt auf: nach Art, älteste zuerst, mit Alter; ein zweiter klappt zu', () => {
    const w = welt({ cultures: KULTUREN });
    w.renderCultures();
    w.klick('kb', 'sl-sorte', 'id:1');
    const h = w.html('kb');
    assert.ok(h.indexOf('lab.liquidCultures') < h.indexOf('lab.petriDishes'));
    assert.match(h, /data-sl-id="LC-TA-170926-01"[^>]*>.*lab\.stored · sl\.weeks\{"n":5\}/);
    assert.match(h, /data-sl-id="SY-TA-211026-01"[^>]*>.*20 ml · sl\.days\{"n":7\}/);
    assert.ok(h.indexOf('PD-TA-090926-01') < h.indexOf('PD-TA-090926-02'));
    assert.doesNotMatch(h, /PD-TB-011026-01/, 'nur die aufgeklappte Sorte');
    w.klick('kb', 'sl-sorte', 'id:1');
    assert.equal(zeilen(w.html('kb')), 0);
  });

  it('eine Kultur antippen öffnet ihr Fenster, wie ein Scan', () => {
    const w = welt({ cultures: KULTUREN });
    w.klick('kb', 'sl-id', 'PD-TA-090926-01');
    assert.deepEqual(w.geoeffnet, ['kultur:PD-TA-090926-01']);
  });

  it('zeigt sechs je Gruppe und den Rest auf einen Tipp; sieben stehen ganz da', () => {
    const viele = Array.from({ length: 9 }, (_, i) => k('PD-TA-0' + (i + 1) + '1026-01', 'PD', 1, vor(30 - i)));
    const w = welt({ cultures: viele });
    w.klick('kb', 'sl-sorte', 'id:1');
    assert.equal(zeilen(w.html('kb')), 6);
    assert.match(w.html('kb'), /data-sl-mehr="id:1\|PD">sl\.more\{"n":3\}/);
    w.klick('kb', 'sl-mehr', 'id:1|PD');
    assert.equal(zeilen(w.html('kb')), 9);
    const sieben = welt({ cultures: viele.slice(0, 7) });
    sieben.klick('kb', 'sl-sorte', 'id:1');
    assert.equal(zeilen(sieben.html('kb')), 7);
  });

  it('das Archiv zeigt verbraucht, verkauft, kontaminiert, die jüngste zuerst', () => {
    const w = welt({ cultures: KULTUREN });
    w.slArchiv(w.liste.kb);
    w.klick('kb', 'sl-sorte', 'id:1');
    const h = w.html('kb');
    assert.match(h, /data-sl-id="PD-TA-011026-03"[^>]*>.*lab\.contaminated/);
    assert.match(h, /data-sl-id="SY-TA-011026-02"[^>]*>.*10 ml · lab\.sold/);
    assert.doesNotMatch(h, /PD-TA-090926-01/);
    assert.equal(w.els['kb-archiv'].textContent, 'sl.archiveBack');
    assert.equal(w.els['kb-archiv'].attrs['aria-pressed'], 'true');
    assert.equal(w.els['kb-count'].textContent, 'sl.inArchive{"n":2}');
  });

  it('die Suche landet auf der Kultur, auch im Archiv', () => {
    const w = welt({ cultures: KULTUREN });
    w.kbZeige('PD-TA-011026-03');
    assert.match(w.html('kb'), /data-find="culture:PD-TA-011026-03"/);
  });
});

describe('Sortenliste: Chargen', () => {
  const CHARGEN = [
    ch('TA-221026-01', 1, vor(6), in_(8)),
    ch('TA-141026-01', 1, vor(14), vor(0)),
    ch('TA-101026-01', 1, vor(18), vor(4)),
    ch('TA-051026-01', 1, vor(23), vor(9)),
    ch('TB-011026-01', 2, vor(27), vor(13)),
    ch('TA-010926-01', 1, vor(57), vor(43)),
    ch('G-TA-011026-01', 1, vor(27), vor(13), { batchType: 'grain' })
  ];
  const STATUS = { 'TA-051026-01': 'FRUITING', 'TA-010926-01': 'DONE' };
  const BEUTEL = {
    'TA-221026-01': { incubation: 6 },
    'TA-141026-01': { incubation: 12 },
    'TA-101026-01': { incubation: 4 },
    'TA-051026-01': { fruiting: 15 },
    'TB-011026-01': { incubation: 20 }
  };

  it('je Sorte die Beutel nach Phase, ohne Körnerbrut, mit dem Nachschub unter dem Namen', () => {
    const w = welt({
      batches: CHARGEN,
      status: STATUS,
      beutel: BEUTEL,
      nachschub: [{ key: 'id:2', supply: 'now' }]
    });
    w.renderBatches();
    const h = w.html('ch');
    assert.match(h, /data-sl-sorte="id:1"[^>]*>.*sl\.ch\.inc <b>22<\/b>.*sl\.ch\.fruit <b>15<\/b>/);
    assert.match(h, /data-sl-sorte="id:2"[^>]*>.*<small class="sup sup-now">batch\.supply\.now<\/small>/);
    assert.doesNotMatch(h, /G-TA-011026-01/);
    assert.equal(w.els['ch-count'].textContent, 'ch.count{"n":5}');
    assert.equal(w.els['ch-archiv'].textContent, 'sl.archive{"n":1}');
  });

  it('aufgeklappt: Inkubation vor Fruchtung, die fälligste zuerst, mit Beuteln und Fälligkeit', () => {
    const w = welt({ batches: CHARGEN, status: STATUS, beutel: BEUTEL });
    w.klick('ch', 'sl-sorte', 'id:1');
    const h = w.html('ch');
    assert.ok(h.indexOf('stage.incubation') < h.indexOf('stage.fruiting'));
    assert.ok(h.indexOf('TA-101026-01') < h.indexOf('TA-141026-01'), 'überfällig vor heute');
    assert.ok(h.indexOf('TA-141026-01') < h.indexOf('TA-221026-01'), 'heute vor später');
    // Eine Charge ist ein Etikett: die Beutel rechts, das Datum darunter.
    const unten = '<\\/span><span class="sl-u">';
    assert.match(
      h,
      new RegExp('data-sl-id="TA-101026-01"[^>]*>.*sl\\.bags\\{"n":4\\}' + unten + 'sl\\.overdue\\{"n":4\\}')
    );
    assert.match(h, new RegExp('data-sl-id="TA-141026-01"[^>]*>.*sl\\.bags\\{"n":12\\}' + unten + 'sl\\.dueToday'));
    assert.match(h, /data-sl-id="TA-221026-01"[^>]*>.*sl\.due\{"date":"05\.11\."\}/);
    assert.match(
      h,
      new RegExp('data-sl-id="TA-051026-01"[^>]*>.*sl\\.bags\\{"n":15\\}' + unten + 'sl\\.weeks\\{"n":3\\}'),
      'im Zelt: das Alter'
    );
    assert.match(h, /data-sl-id="TA-101026-01"[^>]*data-spaet="1"/, 'überfällig ist markiert');
    assert.doesNotMatch(h, /TA-010926-01/, 'fertig liegt im Archiv');
  });

  it('die fälligste Charge der offenen Sorte ist gewählt, ein Tipp wählt eine andere', () => {
    const w = welt({ batches: CHARGEN, status: STATUS, beutel: BEUTEL });
    w.klick('ch', 'sl-sorte', 'id:1');
    assert.match(w.html('ch'), /data-sl-id="TA-101026-01"[^>]*aria-pressed="true"/);
    assert.match(w.html('ch'), /data-sl-id="TA-141026-01"[^>]*aria-pressed="false"/);
    w.klick('ch', 'sl-id', 'TA-141026-01');
    assert.deepEqual(w.geoeffnet, [], 'der Tipp öffnet kein Fenster mehr');
    assert.match(w.html('ch'), /data-sl-id="TA-141026-01"[^>]*aria-pressed="true"/);
    assert.match(w.html('ch'), /data-sl-id="TA-101026-01"[^>]*aria-pressed="false"/);
  });

  it('die drei Knöpfe darunter gelten der gewählten Charge: umziehen, ihr Fenster, ihre Notiz', () => {
    const w = welt({ batches: CHARGEN, status: STATUS, beutel: BEUTEL });
    w.klick('ch', 'sl-sorte', 'id:1');
    assert.match(
      w.html('ch'),
      /class="sl-fuss">.*data-sl-tun="move">work\.move<.*data-sl-tun="bags">ch\.bagsBtn<.*data-sl-tun="note">ch\.noteBtn</
    );
    w.klick('ch', 'sl-tun', 'move');
    w.klick('ch', 'sl-id', 'TA-221026-01');
    w.klick('ch', 'sl-tun', 'bags');
    w.klick('ch', 'sl-tun', 'note');
    assert.deepEqual(w.geoeffnet, ['umzug:TA-101026-01', 'charge:TA-221026-01', 'notiz:TA-221026-01']);
  });

  it('aufgeklappt steht die Körnerbrut der Sorte zuoberst, als Spawn tent, aber nicht vorgewählt', () => {
    const w = welt({
      batches: CHARGEN.concat([ch('G-TA-010826-01', 1, vor(90), vor(76), { batchType: 'grain' })]),
      status: { ...STATUS, 'G-TA-010826-01': 'DONE' },
      beutel: BEUTEL,
      kg: { 'G-TA-011026-01': 4 }
    });
    w.klick('ch', 'sl-sorte', 'id:1');
    const h = w.html('ch');
    assert.ok(h.indexOf('sl.ch.spawnTent') > 0, 'die Gruppe fehlt');
    assert.ok(h.indexOf('sl.ch.spawnTent') < h.indexOf('stage.incubation'), 'Körner vor Inkubation');
    assert.ok(h.indexOf('stage.incubation') < h.indexOf('stage.fruiting'));
    assert.match(h, /data-sl-id="G-TA-011026-01"[^>]*>.*4 kg/);
    assert.doesNotMatch(h, /G-TA-010826-01/, 'aufgebrauchte Körnerbrut bleibt im Archiv unter Labor');
    assert.match(h, /data-sl-id="TA-101026-01"[^>]*aria-pressed="true"/, 'vorgewählt ist der fälligste Block');
    // Die Körner zählen nicht als Beutel in Inkubation.
    assert.match(h, /data-sl-sorte="id:1"[^>]*>.*sl\.ch\.inc <b>22<\/b>/);
  });

  it('der Filter vom Dashboard lässt die Körnerbrut weg', () => {
    const w = welt({ batches: CHARGEN, status: STATUS, beutel: BEUTEL, filter: { pred: () => true, label: 'x' } });
    w.renderBatches();
    assert.doesNotMatch(w.html('ch'), /G-TA-011026-01/);
  });

  it('die offene Sorte lässt sich zumachen, und liegt als Blatt über einem Grund, der das auch tut', () => {
    const w = welt({ batches: CHARGEN, status: STATUS, beutel: BEUTEL });
    w.klick('ch', 'sl-sorte', 'id:1');
    assert.match(w.html('ch'), /class="sl-zu" data-sl-zu/);
    assert.match(w.html('ch'), /<div class="sl-grund" data-sl-zu><\/div>$/);
    w.klick('ch', 'sl-zu', '');
    assert.equal(zeilen(w.html('ch')), 0);
    assert.doesNotMatch(w.html('ch'), /sl-grund/);
  });

  it('die Kulturbibliothek bleibt, wie sie war: ein Tipp öffnet das Fenster, kein Blatt, keine Knöpfe', () => {
    const w = welt({ cultures: [k('PD-TA-011026-01', 'PD', 1, vor(3))] });
    w.klick('kb', 'sl-sorte', 'id:1');
    assert.doesNotMatch(w.html('kb'), /sl-fuss|sl-grund|sl-zu|aria-pressed/);
    w.klick('kb', 'sl-id', 'PD-TA-011026-01');
    assert.deepEqual(w.geoeffnet, ['kultur:PD-TA-011026-01']);
  });

  it('der Filter vom Dashboard zeigt nur, was er meint, und alles davon offen', () => {
    const w = welt({
      batches: CHARGEN,
      status: STATUS,
      beutel: BEUTEL,
      filter: { pred: (b) => b.batchId === 'TA-101026-01', label: 'x' }
    });
    w.renderBatches();
    assert.equal(zeilen(w.html('ch')), 1);
    assert.match(w.html('ch'), /data-sl-id="TA-101026-01"/);
    // Alles steht offen in der Liste: dann öffnet der Tipp das Fenster, und
    // unter den Sorten stehen keine Knöpfe, die für eine andere gelten könnten.
    assert.doesNotMatch(w.html('ch'), /sl-fuss|sl-grund|aria-pressed/);
    w.klick('ch', 'sl-id', 'TA-101026-01');
    assert.deepEqual(w.geoeffnet, ['charge:TA-101026-01']);
    const leer = welt({ batches: CHARGEN, status: STATUS, filter: { pred: () => false, label: 'x' } });
    leer.renderBatches();
    assert.match(leer.html('ch'), /dash\.noMatches/);
  });

  it('das Archiv zeigt, was fertig ist', () => {
    const w = welt({ batches: CHARGEN, status: STATUS, beutel: BEUTEL });
    w.slArchiv(w.liste.ch);
    w.klick('ch', 'sl-sorte', 'id:1');
    assert.match(w.html('ch'), /sl\.st\.done.*data-sl-id="TA-010926-01"[^>]*>.*sl\.bags\{"n":10\}/);
    // Im Archiv gibt es nichts mehr zu tun: keine Knöpfe, der Tipp öffnet das Fenster.
    assert.doesNotMatch(w.html('ch'), /sl-fuss|aria-pressed/);
    w.klick('ch', 'sl-id', 'TA-010926-01');
    assert.deepEqual(w.geoeffnet, ['charge:TA-010926-01']);
  });
});

describe('Sortenliste: Körnerbrut', () => {
  const KOERNER = [
    ch('G-TA-011026-01', 1, vor(27), vor(13), { batchType: 'grain' }),
    ch('G-TA-281026-01', 1, vor(0), in_(14), { batchType: 'grain' }),
    ch('TA-221026-01', 1, vor(6), in_(8))
  ];

  it('fertig und wächst je Sorte in kg, ohne Blöcke', () => {
    const w = welt({ batches: KOERNER, kg: { 'G-TA-011026-01': 6, 'G-TA-281026-01': 3 } });
    w.renderGrainBatches();
    const h = w.html('gr');
    assert.match(h, /sl\.gr\.readyShort <b>6 kg<\/b>.*sl\.gr\.growingShort <b>3 kg<\/b>/);
    assert.equal(w.els['gr-count'].textContent, 'gr.count{"kg":"6 kg"}');
    w.klick('gr', 'sl-sorte', 'id:1');
    const offen = w.html('gr');
    assert.ok(offen.indexOf('sl.gr.ready') < offen.indexOf('sl.gr.growing'));
    assert.match(offen, /data-sl-id="G-TA-281026-01"[^>]*>.*3 kg · sl\.gr\.readyOn\{"date":"11\.11\."\}/);
    assert.doesNotMatch(offen, /TA-221026-01"/);
  });
});

describe('Sortenliste: ein System, nicht drei', () => {
  it('alle drei zeichnen dieselben Bausteine', () => {
    const w = welt({
      cultures: [k('PD-TA-011026-01', 'PD', 1, vor(3))],
      batches: [ch('TA-011026-01', 1, vor(3), in_(3)), ch('G-TA-011026-01', 1, vor(3), in_(3), { batchType: 'grain' })],
      beutel: { 'TA-011026-01': { incubation: 2 } },
      kg: { 'G-TA-011026-01': 2 }
    });
    for (const id of ['kb', 'ch', 'gr']) {
      w.zeichne(id);
      w.klick(id, 'sl-sorte', 'id:1');
      const h = w.html(id);
      for (const teil of [
        'sl-sorte open',
        'sl-kopf',
        'sl-name',
        'sl-chips',
        'sl-chip',
        'sl-teil',
        'sl-teil-t',
        'sl-eintrag',
        'sl-id',
        'sl-r'
      ])
        assert.match(h, new RegExp('class="' + teil + '"'), id + ': ' + teil);
    }
  });

  it('auf jeder der drei Seiten dieselbe Karte: Scan oben, Archiv daneben, dann die Liste, keine Tabelle', () => {
    for (const [sp, id] of [
      ['sp-lab-cultures', 'kb'],
      ['sp-lab-grain', 'gr'],
      ['sp-batch-list', 'ch']
    ]) {
      const a = HTML.indexOf('id="' + sp + '"');
      const block = HTML.slice(a, HTML.indexOf('<div class="sp', a + 10));
      assert.ok(block.indexOf('id="' + id + '-scan"') > 0, sp + ': kein Scan-Knopf');
      assert.ok(block.indexOf('id="' + id + '-scan"') < block.indexOf('id="' + id + '-list"'), sp);
      assert.ok(block.indexOf('id="' + id + '-archiv"') > 0, sp + ': kein Archiv');
      assert.doesNotMatch(block, /<table|type="search"/, sp + ': Tabelle oder Suche übrig');
    }
  });

  it('über den Chargen steht eine Zeile Knöpfe und kein Hinweissatz', () => {
    const a = HTML.indexOf('id="sp-batch-list"');
    const block = HTML.slice(a, HTML.indexOf('<div class="sp', a + 10));
    const reihe = block.slice(block.indexOf('class="sl-tools"'), block.indexOf('class="sl-legende"'));
    assert.match(reihe, /id="btn-batch-new"[\s\S]*id="ch-scan"[\s\S]*id="ch-archiv"/, 'Neue Charge, Scannen, Archiv');
    assert.doesNotMatch(block, /lb-tap|ch\.help/, 'der Hinweissatz steht wieder über der Liste');
  });

  it('der Scan-Knopf öffnet die Kamera ohne eine Aktion davor', () => {
    const w = welt();
    w.slScan();
    assert.deepEqual(w.geoeffnet, ['kamera']);
    assert.match(_hf('slScan', APP), /scan\.action = null;/);
  });
});

describe('Sortenliste: das Chargen-Fenster und die Wege hinein', () => {
  it('hat die Knöpfe der alten Tabellenzeile', () => {
    const f = _hf('renderChActions', APP);
    assert.match(f, /if \(status !== 'DONE'\)\s*html \+= `<button type="button" data-bi="ch-move"/);
    for (const a of ['ch-bags', 'ch-note', 'ch-del']) assert.match(f, new RegExp('data-bi="' + a + '"'));
    const c = _hf('chAction', APP);
    assert.match(c, /if \(a === 'ch-move'\) return openMoveBatchModal\(id\)/);
    assert.match(c, /if \(a === 'ch-bags'\) return openAddBags\(id\)/);
    assert.match(c, /if \(a === 'ch-note'\) return openNote\(id\)/);
    assert.match(c, /if \(a === 'ch-del'\) return delBatch\(id\)/);
    assert.match(APP, /if \(a\.startsWith\('ch-'\)\) return chAction\(a\);/);
    assert.match(_hf('openChargeSheet', APP), /_bagChipsHtml\(b\)/, 'die Beutel stehen im Fenster');
  });

  it('"Zur Charge" landet in der richtigen Liste und lässt die Zeile blinken', () => {
    const g = _hf('goToBatch', APP);
    assert.match(g, /b\.batchType === 'grain'[\s\S]*openStab\('lab', 'grain'\);\s*slZeige\(SL_KOERNER, b\)/);
    assert.match(g, /openStab\('batch', 'list'\);\s*if \(b\) slZeige\(SL_CHARGEN, b\)/);
    assert.match(g, /data-find="batch:/);
  });
});

describe('Sortenliste: das Blatt einer Sorte (Option C, Phase 1)', () => {
  // Das Blatt der offenen Sorte auf der Chargenseite sagt nicht nur, was ihr
  // fehlt, es hat den Knopf dafür; es legt eine Charge für genau diese Sorte an;
  // es erfasst eine Ernte, wenn die gewählte Charge im Zelt steht; und es zeigt
  // die letzten gewogenen Beutel, ohne Summe, weil nur hier und da gewogen wird.
  const CHARGEN = [
    ch('TA-101026-01', 1, vor(18), vor(4)),
    ch('TA-051026-01', 1, vor(23), vor(9)),
    ch('TB-011026-01', 2, vor(27), vor(13))
  ];
  const STATUS = { 'TA-051026-01': 'FRUITING' };
  const BEUTEL = {
    'TA-101026-01': { incubation: 4 },
    'TA-051026-01': { fruiting: 15 },
    'TB-011026-01': { incubation: 20 }
  };
  const ernte = (time, batch, bag, flush, grams) => ({ time, batch, bag, flush, grams });
  const offen = (o = {}) => {
    const w = welt({ batches: CHARGEN, status: STATUS, beutel: BEUTEL, ...o });
    w.klick('ch', 'sl-sorte', o.sorte || 'id:1');
    return w;
  };

  it('zeigt, was der Sorte fehlt, mit dem Knopf, der es angeht', () => {
    const rot = offen({ nachschub: [{ key: 'id:1', supply: 'now' }] }).html('ch');
    assert.match(rot, /<div class="sl-faellig sl-faellig-now">.*batch\.supply\.now.*batch\.supply\.nowWhy/);
    assert.match(rot, /data-sl-kopf-tun="korn" data-sl-key="id:1">todo\.makeGrain</);
    const gelb = offen({ nachschub: [{ key: 'id:1', supply: 'nospawn' }] }).html('ch');
    assert.match(gelb, /sl-faellig-nospawn/);
    const gut = offen({ nachschub: [{ key: 'id:1', supply: 'ok' }] }).html('ch');
    assert.doesNotMatch(gut, /sl-faellig/, 'nichts fehlt, also kein Kasten');
    const aus = offen({ nachschub: [{ key: 'id:1', supply: 'off' }] }).html('ch');
    assert.match(aus, /class="sl-aus">lb\.progAus</);
    assert.doesNotMatch(aus, /sl-faellig/);
  });

  it('setzt mit dem Knopf Körnerbrut für genau diese Sorte an', () => {
    const w = offen({ nachschub: [{ key: 'id:1', supply: 'now' }] });
    w.klickKopf('ch', 'korn', 'id:1');
    assert.deepEqual(w.geoeffnet, ['labor:1', 'art:KB']);
    w.klickKopf('ch', 'korn', 'n:unbekannt');
    assert.equal(w.geoeffnet.at(-1), 'toast:todo.supplyNoSorte');
  });

  it('legt mit "+ Charge" eine Charge für diese Sorte an, auch für eine ohne Eintrag', () => {
    const w = offen();
    assert.match(w.html('ch'), /data-sl-kopf-tun="charge" data-sl-key="id:1">strains\.addCharge</);
    w.klickKopf('ch', 'charge', 'id:1');
    w.klickKopf('ch', 'charge', 'n:alte sorte');
    assert.deepEqual(w.geoeffnet, ['charge-neu:1', 'charge-neu']);
  });

  it('bietet "Ernte erfassen" nur an, wenn die gewählte Charge im Zelt steht', () => {
    const w = offen();
    // Gewählt ist die fälligste, und die steht noch in der Inkubation.
    assert.doesNotMatch(w.html('ch'), /data-sl-tun="harvest"/);
    w.klick('ch', 'sl-id', 'TA-051026-01');
    assert.match(w.html('ch'), /data-sl-tun="move">.*data-sl-tun="harvest">harvest\.logHarvest<.*data-sl-tun="bags">/);
    w.klick('ch', 'sl-tun', 'harvest');
    assert.deepEqual(w.geoeffnet, ['ablauf:harvest', 'ablauf-charge:TA-051026-01']);
  });

  it('lässt die Stichproben mit den Chargen rollen; fest unten stehen nur die Knöpfe', () => {
    // Fest standen sie unter den Knöpfen und ließen der Liste auf einem Laptop
    // kaum Platz (Rückmeldung nach Phase 4).
    const h = offen().html('ch');
    assert.match(h, /<div class="sl-teile">.*<div class="sl-proben">.*<\/div><\/div><div class="sl-fuss">/);
    assert.doesNotMatch(h, /<div class="sl-fuss">.*<div class="sl-proben">/);
  });

  it('zeigt die letzten drei gewogenen Beutel der Sorte, den jüngsten zuerst, und keine Summe', () => {
    const w = offen({
      ernten: [
        ernte(vor(30), 'TA-051026-01', 'TA-051026-01-01', 1, 1200),
        ernte(vor(10), 'TA-051026-01', 'TA-051026-01-02', 1, 1500),
        ernte(vor(2), 'TA-051026-01', 'TA-051026-01-03', 2, 900),
        ernte(vor(5), 'TA-101026-01', 'TA-101026-01-01', 1, 1100),
        ernte(vor(1), 'TB-011026-01', 'TB-011026-01-01', 1, 3000)
      ]
    });
    const h = w.html('ch');
    const reihe = [...h.matchAll(/<span class="sl-id">([^<]+)<\/span>/g)]
      .map((m) => m[1])
      .filter((x) => x.split('-').length === 4);
    assert.deepEqual(
      reihe,
      ['TA-051026-01-03', 'TA-101026-01-01', 'TA-051026-01-02'],
      'die jüngsten drei dieser Sorte'
    );
    assert.doesNotMatch(h, /TB-011026-01-01/, 'eine andere Sorte steht nicht darin');
    assert.match(h, /sl\.ch\.flushN\{"n":2\}/);
    assert.match(h, /<b>900 g<\/b>/);
    assert.doesNotMatch(h, /4\.?700/, 'keine Summe');
    assert.match(h, /sl\.ch\.samplesNote/);
  });

  it('sagt, wenn noch kein Beutel gewogen ist, und führt zu allen Ernten', () => {
    const h = offen().html('ch');
    assert.match(h, /class="sl-proben-leer">sl\.ch\.samplesNone</);
    assert.match(h, /data-sl-kopf-tun="ernten"[^>]*>sl\.ch\.samplesAll</);
    const ziel = _hf('_chStichproben', APP);
    assert.ok(ziel);
    assert.match(
      APP,
      /ernten: \(\) => \{\s*document\.getElementById\('n-dash'\)\.click\(\);\s*document\.getElementById\('st-dash-harvest'\)\.click\(\);/
    );
  });

  it('lässt im Archiv Fehlendes, "+ Charge" und Stichproben weg', () => {
    const w = welt({
      batches: CHARGEN.concat([ch('TA-010926-01', 1, vor(57), vor(43))]),
      status: { ...STATUS, 'TA-010926-01': 'DONE' },
      beutel: BEUTEL,
      nachschub: [{ key: 'id:1', supply: 'now' }]
    });
    w.liste.ch && w.slArchiv(w.liste.ch);
    w.klick('ch', 'sl-sorte', 'id:1');
    const h = w.html('ch');
    assert.doesNotMatch(h, /sl-faellig|data-sl-kopf-tun="charge"|sl-proben/);
  });
});

describe('Sortenliste: das Blatt einer Sorte, mit ihrem Labor (Option C, Phase 2)', () => {
  // Kennt das Labor die Sorte, schaltet das Blatt auf Chargen zwischen ihren
  // Chargen und ihrem Labor um. Der Teil Labor sind dieselben Zeilen wie im
  // Blatt über der Seite (lbNebenHtml, geprüft in test/sorte-labor.test.js);
  // hier steht, wo er steht und wann.
  const CHARGEN = [
    ch('TA-101026-01', 1, vor(18), vor(4)),
    ch('TB-011026-01', 2, vor(27), vor(13)),
    ch('TA-010926-01', 1, vor(57), vor(43))
  ];
  const STATUS = { 'TA-010926-01': 'DONE' };
  const BEUTEL = { 'TA-101026-01': { incubation: 4 }, 'TB-011026-01': { incubation: 20 } };
  const LABOR = [
    { strainId: 1, items: [{ key: 'MC', make: 0 }] },
    { strainId: 2, items: [{ key: 'MC', make: 2 }] }
  ];
  const offen = (o = {}) => {
    const w = welt({ batches: CHARGEN, status: STATUS, beutel: BEUTEL, labor: LABOR, ...o });
    w.klick('ch', 'sl-sorte', o.sorte || 'id:1');
    return w;
  };

  it('schaltet zwischen Chargen und Labor um, Chargen zuerst, mit "+ Charge" daneben', () => {
    const h = offen().html('ch');
    assert.match(
      h,
      /<div class="sorte-wahl" role="group" aria-label="sl\.ch\.parts">.*data-sorte-teil="chargen" aria-pressed="true">nav\.batches <span class="sorte-n">1<\/span>.*data-sorte-teil="labor" aria-pressed="false">nav\.lab<\/button><button[^>]*data-sorte-teil="einstellungen" aria-pressed="false">sl\.ch\.einst<\/button><\/div>/
    );
    assert.match(h, /<\/div><button type="button" class="sl-link" data-sl-kopf-tun="charge" data-sl-key="id:1">/);
    assert.doesNotMatch(h, /class="sl-seite-zeile"><span>nav\.batches/, 'die Zeile aus Phase 1 geht im Umschalter auf');
    assert.match(h, /data-sl-id="TA-101026-01"/);
  });

  it('zeigt am Labor einen Punkt, wenn der Sorte dort etwas fehlt', () => {
    assert.doesNotMatch(offen().html('ch'), /sorte-fehlt/);
    assert.match(
      offen({ sorte: 'id:2' }).html('ch'),
      /data-sorte-teil="labor" aria-pressed="false">nav\.lab <i class="sorte-fehlt" role="img" aria-label="sl\.ch\.labShort"/
    );
  });

  it('zeigt mit Labor dessen Zeilen statt der Chargen, ihrer Knöpfe und der Stichproben', () => {
    const w = offen();
    w.klick('ch', 'sorte-teil', 'labor');
    const h = w.html('ch');
    // Rechts im Umschalter steht jetzt sein Knopf, wo "+ Charge" stand.
    assert.match(
      h,
      /data-sorte-teil="labor" aria-pressed="true">nav\.lab<\/button><button[^>]*data-sorte-teil="einstellungen" aria-pressed="false">sl\.ch\.einst<\/button><\/div><knopf:1><\/div>/
    );
    assert.match(h, /<div class="sl-lb">labor:1<\/div>/);
    for (const weg of [/data-sl-id=/, /class="sl-fuss"/, /class="sl-proben"/, /data-sl-kopf-tun="charge"/])
      assert.doesNotMatch(h, weg);
    assert.equal(w.neben().strainId, 1, 'mit eigenem Stand, für diese Sorte');
    // Ein Tipp darin geht an den Laborteil, nicht an die Liste.
    w.klick('ch', 'lb-make', '1');
    assert.deepEqual(w.geoeffnet, ['lb-make:1']);
    w.klick('ch', 'sorte-teil', 'chargen');
    assert.match(w.html('ch'), /data-sl-id="TA-101026-01"/);
  });

  it('bleibt beim Labor, wenn eine andere Sorte aufgeht, und fängt deren Stand neu an', () => {
    const w = offen();
    w.klick('ch', 'sorte-teil', 'labor');
    w.neben().make.MC = 3;
    w.klick('ch', 'sl-sorte', 'id:2');
    assert.match(w.html('ch'), /<div class="sl-lb">labor:2<\/div>/);
    assert.deepEqual(w.neben(), { strainId: 2, make: {}, sollOffen: null, wegOffen: null, weg: new Set() });
    assert.equal(w.teil(), 'labor');
  });

  it('schaltet im Archiv und mit einem Filter nicht um, und nicht für eine Sorte, die das Labor nicht kennt', () => {
    const fremd = offen({ labor: [] }).html('ch');
    assert.doesNotMatch(fremd, /sorte-wahl/);
    assert.match(
      fremd,
      /class="sl-seite-zeile"><span>nav\.batches<\/span><button type="button" class="sl-link" data-sl-kopf-tun="charge"/
    );

    const w = welt({ batches: CHARGEN, status: STATUS, beutel: BEUTEL, labor: LABOR });
    w.klick('ch', 'sorte-teil', 'labor');
    w.slArchiv(w.liste.ch);
    w.klick('ch', 'sl-sorte', 'id:1');
    assert.match(w.html('ch'), /data-sl-id="TA-010926-01"/);
    assert.doesNotMatch(w.html('ch'), /sorte-wahl|sl-lb/);

    const f = offen({ filter: { pred: () => true } });
    f.klick('ch', 'sorte-teil', 'labor');
    assert.doesNotMatch(f.html('ch'), /sorte-wahl|sl-lb/);
    assert.match(f.html('ch'), /data-sl-id="TA-101026-01"/);
  });

  it('zeigt im Blatt über der Seite die Chargen der Sorte, ohne Knöpfe, ohne Auswahl und ohne Kennung zum Finden', () => {
    const ernte = { time: vor(2), batch: 'TA-101026-01', bag: 'TA-101026-01-01', flush: 1, grams: 900 };
    // Ein Filter auf Chargen gilt der Seite, nicht dem Blatt.
    const w = welt({
      batches: CHARGEN,
      status: STATUS,
      beutel: BEUTEL,
      labor: LABOR,
      ernten: [ernte],
      filter: { pred: () => false }
    });
    const g = w._lbChargenGruppe(1);
    assert.equal(g.key, 'id:1');
    const h = w._lbChargenHtml(g, g.key);
    assert.match(h, /^<div class="sl-teile">.*data-sl-id="TA-101026-01"/);
    for (const weg of [/data-find=/, /aria-pressed/, /data-sl-tun=/, /TA-010926-01/, /TB-011026-01/])
      assert.doesNotMatch(h, weg);
    assert.match(h, /<div class="sl-proben">.*TA-101026-01-01.*data-sl-kopf-tun="ernten"/);
    // Ohne Chargen: ein Satz, und die Stichproben trotzdem.
    const leer = welt({ labor: LABOR });
    assert.equal(leer._lbChargenGruppe(1), null);
    assert.match(
      leer._lbChargenHtml(null, 'id:1'),
      /^<p class="sl-proben-leer">sl\.ch\.noneRunning<\/p><div class="sl-proben">/
    );
  });
});

describe('Sortenliste: das Blatt einer Sorte, mit ihren Einstellungen (Option C, Phase 4)', () => {
  // Der dritte Teil des Blatts: was an der Sorte eingestellt ist, zum Lesen,
  // mit "Bearbeiten" (das Formular von Pilzsorten im Fenster) und "Löschen".
  const CHARGEN = [ch('TA-101026-01', 1, vor(18), vor(4))];
  const LABOR = [
    { strainId: 1, items: [] },
    { strainId: 2, items: [] }
  ];
  const SORTEN = [
    {
      id: 1,
      name: 'Testart Alpha',
      kuerzel: 'TA',
      description: 'Testgenetik',
      latin: 'Testus alphus',
      // 0 heißt wie leer: keine Prüfung (db.js prüft max > 0).
      incMaxDays: 0,
      tentMin: 0,
      recBatchType: 'block',
      recIncDays: 21,
      recFruitDays: 0
    },
    { id: 2, name: 'Testart Beta', kuerzel: 'TB', incMaxDays: 30, tentMin: 4, weekBlocks: 12 }
  ];
  const einst = (sorte) => {
    const w = welt({ batches: CHARGEN.concat(ch('TB-011026-01', 2, vor(27), vor(13))), labor: LABOR, sorten: SORTEN });
    w.klick('ch', 'sl-sorte', sorte);
    w.klick('ch', 'sorte-teil', 'einstellungen');
    return w;
  };

  it('ist der dritte Teil des Umschalters und steht statt der Chargen da', () => {
    const w = einst('id:1');
    const h = w.html('ch');
    assert.match(h, /data-sorte-teil="einstellungen" aria-pressed="true">sl\.ch\.einst<\/button><\/div><\/div>/);
    assert.match(h, /<div class="sl-einst"><dl class="sl-einst-liste">/);
    for (const weg of [
      /data-sl-id=/,
      /class="sl-fuss"/,
      /class="sl-proben"/,
      /data-sl-kopf-tun="charge"/,
      /class="sl-lb"/
    ])
      assert.doesNotMatch(h, weg);
  });

  it('zeigt Kürzel, Genetik und Rezept, die Tage nur mit einem Rezept, und darunter die Stämme', () => {
    const a = einst('id:1').html('ch');
    assert.match(
      a,
      /<dt>strains\.kuerzel<\/dt><dd><span class="sl-id">TA<\/span><\/dd><dt>strains\.latin<\/dt><dd><i>Testus alphus<\/i><\/dd><dt>strains\.descriptor<\/dt><dd>Testgenetik<\/dd><dt>sl\.ch\.recipe<\/dt><dd><rezept:block><\/dd>/
    );
    assert.match(
      a,
      /<dt>batch\.incDays<\/dt><dd>sl\.ch\.daysN\{"n":21\}<\/dd><dt>strains\.recFruitDays<\/dt><dd>—<\/dd>/
    );
    const b = einst('id:2').html('ch');
    assert.match(
      b,
      /<dt>strains\.latin<\/dt><dd>—<\/dd><dt>strains\.descriptor<\/dt><dd>—<\/dd><dt>sl\.ch\.recipe<\/dt>/
    );
    assert.doesNotMatch(b, /batch\.incDays/, 'ohne Rezept keine Tage');
    // Die Stämme stehen unter der Liste, vor Bearbeiten und Löschen.
    assert.match(a, /<\/dl><staemme:1><div class="sl-einst-knoepfe">/);
  });

  it('sagt, was leer Gelassenes heißt, und zeigt nur die Grenzen, die gesetzt sind', () => {
    const a = einst('id:1').html('ch');
    assert.match(a, /<dt>strains\.limitsTitle<\/dt><dd>sl\.ch\.limitsNone<\/dd>/);
    assert.match(a, /<dt>strains\.weekBlocks<\/dt><dd>sl\.ch\.planNone<\/dd>/);
    const b = einst('id:2').html('ch');
    assert.match(
      b,
      /<dt>strains\.incMaxDays<\/dt><dd>sl\.ch\.daysN\{"n":30\}<\/dd><dt>strains\.tentMin<\/dt><dd>4<\/dd>/
    );
    assert.doesNotMatch(b, /strains\.tentMax|strains\.limitsTitle/);
    assert.match(b, /<dt>strains\.weekBlocks<\/dt><dd>12<\/dd>/);
  });

  it('bearbeitet im Formular und löscht nur, was nichts an sich hat', () => {
    const w = einst('id:1');
    assert.match(w.html('ch'), /data-sorte-einst="bearbeiten" data-strain="1">sl\.ch\.edit</);
    assert.match(
      w.html('ch'),
      /data-sorte-einst="loeschen" data-strain="1" disabled title="strains\.deleteProtected">strains\.delete</
    );
    w.klickMit('ch', '[data-sorte-einst]', { sorteEinst: 'bearbeiten', strain: '1' });
    w.klickMit('ch', '[data-sorte-einst]', { sorteEinst: 'loeschen', strain: '2' });
    assert.deepEqual(w.geoeffnet, ['formular:1', 'loeschen:2']);
    // Ohne Charge und ohne Kultur darf sie gehen (so öffnet sie das Blatt über
    // der Seite, denn auf Chargen steht nur, was eine Charge hat).
    const frei = welt({ batches: CHARGEN, labor: LABOR, sorten: SORTEN });
    assert.match(frei.sorteEinstHtml(SORTEN[1]), /data-sorte-einst="loeschen" data-strain="2">strains\.delete</);
  });
});
