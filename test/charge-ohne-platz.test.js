'use strict';
// Eine neue Charge, deren Beutel noch keinen Platz haben, läuft. Sie ist nicht
// fertig und gehört nicht ins Archiv.
//
// Seit #887 (Körnerbrut) und #891 (Neue Blöcke) druckt die App die Etiketten,
// ohne nach dem Platz zu fragen, und lagert nichts von selbst ein: die Beutel
// stehen nirgends, bis jemand ihr Fach scannt und dann die Beutel. getStatus()
// kannte für eine Charge ohne Scan nur EMPTY, und EMPTY ist ein Archiv-Status.
// So verschwand frisch angesetzte Körnerbrut aus Labor › Körnerbrut ("wächst",
// "fertig") und aus dem Spawn tent, die fertigen Kilogramm zählten sie nicht,
// und neue Blöcke standen im Archiv statt in ihrer Sorte.
//
// Hier läuft der echte Code aus app.js gegen ausgedachte Chargen.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebe, hebeFunktion, hebeKonstante } = require('./helpers/quelle');

const APP = quelle();
const TAG = 864e5;
const jetzt = Date.now();
const vor = (tage) => new Date(jetzt - tage * TAG).toISOString();
const in_ = (tage) => new Date(jetzt + tage * TAG).toISOString();

// Was getStatus() braucht, und was daraus liest.
const STATUS = [
  hebeFunktion('_emptyStatus', APP),
  hebeFunktion('stageOf', APP),
  hebeFunktion('_statusFromCounts', APP),
  APP.match(/^const OHNE_PLATZ_AB = .*;$/m)[0],
  hebeFunktion('ohnePlatzZaehlt', APP),
  hebeFunktion('_buildStatusByBatch', APP),
  hebeFunktion('getStatus', APP),
  hebeFunktion('_stageBagsOf', APP),
  hebeKonstante('ARCHIVED_STATUSES', APP),
  hebe([[/^const isArchivedStatus = .*$/m, 'isArchivedStatus']], APP)
].join('\n');
const ZONEN = `
  const ZONES = ['SPAWN', 'INC', 'ZELT1', 'CONTAM'];
  const zones = [
    { id: 'SPAWN', role: 'spawn' },
    { id: 'INC', role: 'incubation' },
    { id: 'ZELT1', role: 'fruiting' },
    { id: 'CONTAM', role: 'contaminated' }
  ];
  const ZONE_BY_ID = Object.fromEntries(zones.map((z) => [z.id, z]));
  const toZone = (l) => (l ? String(l).split(':')[0] : null);`;

function status(batches, scanLog = []) {
  return new Function(
    'batches',
    'scanLog',
    `const t = (k) => k;
     ${ZONEN}
     let _statusByBatch = null;
     ${STATUS}
     return { getStatus, _stageBagsOf, isArchivedStatus };`
  )(batches, scanLog);
}

const charge = (batchId, n, o = {}) => ({
  batchId,
  strainId: 1,
  batchType: 'block',
  qty: n,
  bags: Array.from({ length: n }, (_, i) => batchId + '-' + String(i + 1).padStart(2, '0')),
  created: vor(1),
  due: in_(13),
  // Wer sie angelegt hat, wie bei jeder Charge aus der App (v132).
  createdBy: 'erika',
  ...o
});
const scan = (action, batch, bag, to) => ({ action, batch, bag, from: null, to: to || null });

// Vor #887 bekam jede neue Charge beim Drucken ihren Platz. Eine ältere,
// deren Beutel nie gescannt wurden, ist längst weg, und gehört ins Archiv,
// nicht unter "Neu, noch ohne Platz".
describe('eine alte Charge ohne einen Scan', () => {
  const alt = (o = {}) => charge('TA-011126-01', 3, { created: '2026-11-01T08:00:00.000Z', createdBy: null, ...o });

  it('bleibt im Archiv, und ihre Beutel zählen nicht als neu', () => {
    const s = status([alt()]).getStatus('TA-011126-01');
    assert.equal(s.status, 'EMPTY');
    assert.equal(s.neu || 0, 0);
  });

  it('ist neu, wenn sie seit #887 angelegt ist oder ihren Ersteller kennt', () => {
    assert.equal(status([alt({ created: '2026-12-01T09:00:00.000Z' })]).getStatus('TA-011126-01').neu, 3);
    assert.equal(status([alt({ createdBy: 'max' })]).getStatus('TA-011126-01').neu, 3);
  });

  it('App und Server nehmen denselben Stichtag', () => {
    const tag = (src) => src.match(/^const OHNE_PLATZ_AB = '([\d-]+)';$/m)[1];
    assert.equal(tag(APP), tag(quelle('db.js')));
  });

  it('Körnerbrut: ihre Beutel ohne Scan wiegen nichts', () => {
    const kg = new Function(
      'placementByBag',
      'ZONE_BY_ID',
      'toZone',
      `${APP.match(/^const OHNE_PLATZ_AB = .*;$/m)[0]}
       ${hebeFunktion('ohnePlatzZaehlt', APP)}
       ${hebeFunktion('_grainKgOf', APP)}
       return _grainKgOf;`
    )(
      () => new Map(),
      {},
      (l) => l
    );
    assert.equal(kg(alt({ batchType: 'grain', bagKg: 3 })), 0);
    assert.equal(kg(alt({ batchType: 'grain', bagKg: 3, createdBy: 'max' })), 9);
  });
});

describe('getStatus: eine Charge, deren Beutel noch keinen Platz haben', () => {
  it('Körnerbrut, gerade gedruckt: NEW, nicht im Archiv, ihre Gläser in der Spawn-Phase', () => {
    const b = charge('GS-010126-01', 4, { batchType: 'grain' });
    const s = status([b]);
    assert.equal(s.getStatus(b.batchId).status, 'NEW');
    assert.equal(s.isArchivedStatus('NEW'), false);
    assert.deepEqual(s._stageBagsOf(b), { spawn: 4, incubation: 0, fruiting: 0, contaminated: 0 });
  });

  it('neue Blöcke: NEW, ihre Beutel zählen als Inkubation', () => {
    const b = charge('TA-010126-01', 10);
    const s = status([b]);
    assert.equal(s.getStatus(b.batchId).status, 'NEW');
    assert.deepEqual(s._stageBagsOf(b), { spawn: 0, incubation: 10, fruiting: 0, contaminated: 0 });
  });

  it('ein Teil schon im Regal: die Charge inkubiert, der Rest ohne Platz zählt mit', () => {
    const b = charge('TA-010126-01', 10);
    const s = status(
      [b],
      [1, 2, 3].map((n) => scan('ADD', b.batchId, b.bags[n - 1], 'INC'))
    );
    assert.equal(s.getStatus(b.batchId).status, 'INCUBATING');
    assert.equal(s._stageBagsOf(b).incubation, 10);
  });

  it('ein Glas ohne Platz in Blöcke gegangen, drei noch da: weiter NEW, nicht fertig', () => {
    const b = charge('GS-010126-01', 4, { batchType: 'grain' });
    const s = status([b], [scan('REMOVE', b.batchId, b.bags[0])]);
    assert.equal(s.getStatus(b.batchId).status, 'NEW');
    assert.equal(s._stageBagsOf(b).spawn, 3);
  });

  it('ein Glas, das eine Meldung ohne Charge ausgebucht hat, steht nicht mehr da', () => {
    // Die Kontaminationsmeldung schreibt ihren Umzug und ihr REMOVE mit der
    // Charge der Meldung, und die fehlt bei einer Meldung nur über den Beutel.
    const b = charge('GS-010126-01', 4, { batchType: 'grain' });
    const s = status([b], [scan('MOVE', null, b.bags[0], 'CONTAM'), scan('REMOVE', null, b.bags[0])]);
    assert.equal(s.getStatus(b.batchId).status, 'NEW');
    assert.equal(s._stageBagsOf(b).spawn, 3);
  });

  it('alle Beutel raus: fertig, wie bisher', () => {
    const b = charge('TA-010126-01', 2);
    const s = status(
      [b],
      [
        scan('ADD', b.batchId, b.bags[0], 'INC'),
        scan('REMOVE', b.batchId, b.bags[0]),
        scan('REMOVE', b.batchId, b.bags[1])
      ]
    );
    assert.equal(s.getStatus(b.batchId).status, 'DONE');
  });

  it('eine Charge ohne Beutel und ohne Scan bleibt EMPTY, im Archiv', () => {
    const b = charge('TA-010126-01', 0);
    const s = status([b]);
    assert.equal(s.getStatus(b.batchId).status, 'EMPTY');
    assert.equal(s.isArchivedStatus('EMPTY'), true);
  });
});

describe('Fällig und überfällig: eine neue Charge ohne Platz ist dabei', () => {
  const filter = (batches) =>
    new Function(
      'batches',
      `const t = (k) => k;
       ${ZONEN}
       const scanLog = [];
       let _statusByBatch = null;
       ${STATUS}
       ${hebeFunktion('isBatchOverdue', APP)}
       ${hebeKonstante('BATCH_ATTENTION_PRESETS', APP)}
       return BATCH_ATTENTION_PRESETS;`
    )(batches);

  it('heute fällig und überfällig', () => {
    const heute = charge('TA-010126-01', 10, { due: new Date().toISOString() });
    const gestern = charge('TA-010126-02', 10, { due: vor(1) });
    const p = filter([heute, gestern]);
    assert.equal(p.dueToday.pred(heute), true);
    assert.equal(p.overdue.pred(gestern), true);
  });
});

// Die Sortenliste mit dem echten Status: Körnerbrut, Spawn tent und Chargen.
// Der Block steht in app.js zwischen "Sortenliste" und den Beutel-Knöpfen.
const BLOCK = (() => {
  const a = APP.indexOf('// ── Sortenliste ──');
  const b = APP.indexOf('// Die Beutel einer Charge als Knöpfe');
  assert.ok(a > 0 && b > a, 'Sortenliste-Block nicht gefunden');
  return APP.slice(a, b);
})();

function liste(batches) {
  const els = {};
  const el = (id) =>
    (els[id] = els[id] || {
      id,
      innerHTML: '',
      textContent: '',
      setAttribute() {}
    });
  const api = new Function(
    'document',
    'batches',
    `const t = (k, p) => (p ? k + JSON.stringify(p) : k);
     ${ZONEN}
     const scanLog = [];
     const cultures = [];
     const mushroomStrains = [{ id: 1, name: 'Testart Alpha' }];
     let _statusByBatch = null;
     ${STATUS}
     const esc = (s) => String(s);
     const loc = () => 'de';
     const spDot = () => '';
     const syMl = () => null;
     const fmtDtShort = (d) => String(d).slice(8, 10) + '.' + String(d).slice(5, 7) + '.';
     const fmtKg = (n, d) => n.toFixed(d).replace('.', ',');
     // Die Kilogramm je Glas: drei, wie db.js ersetzt, ohne Platz zählt jedes.
     const _grainKgOf = (b) => b.bags.length * 3;
     const sorteRollup = () => [];
     const harvests = [];
     // Der Teil Labor (Option C, Phase 2) kennt hier keine Sorte.
     let _lbNeben = null;
     const _lbSorteVon = () => null;
     const lbKlick = () => false;
     const stammFokus = () => null;
     const stammFelderZurueck = () => {};
     let batchAttentionFilter = null;
     const renderBatchAttentionBanner = () => {};
     const openCultureSheet = () => {};
     const openChargeSheet = () => {};
     const openMoveBatchModal = () => {};
     const openNote = () => {};
     const scan = {};
     const updateSD = () => {};
     const openCamScan = () => {};
     ${hebeFunktion('_spKey', APP)}
     ${hebeFunktion('sorteKey', APP)}
     ${hebeFunktion('sorteName', APP)}
     ${BLOCK}
     const klick = (spec) =>
       slKlick(spec, { target: { closest: (sel) => (sel === '[data-sl-sorte]' ? { dataset: { slSorte: 'id:1' } } : null) } });
     return { SL_CHARGEN, SL_KOERNER, slRender, klick };`
  )({ getElementById: el, querySelector: () => null }, batches);
  return { ...api, els };
}

describe('Sortenliste: neue Chargen ohne Platz stehen, wo sie hingehören', () => {
  it('Labor › Körnerbrut: was wächst und was fertig ist, nicht im Archiv', () => {
    const w = liste([
      charge('GS-010126-01', 4, { batchType: 'grain', due: in_(10) }),
      charge('GS-020126-01', 2, { batchType: 'grain', created: vor(20), due: vor(6) })
    ]);
    w.slRender(w.SL_KOERNER);
    assert.equal(w.els['gr-archiv'].textContent, 'sl.archive{"n":0}');
    assert.equal(w.els['gr-count'].textContent, 'gr.count{"kg":"6 kg"}', 'die fertigen zwei Gläser');
    assert.match(w.els['gr-list'].innerHTML, /sl\.gr\.readyShort <b>6 kg<\/b>.*sl\.gr\.growingShort <b>12 kg<\/b>/);
  });

  it('Chargen: die Körnerbrut im Spawn tent, die neuen Blöcke in ihrer eigenen Gruppe', () => {
    const w = liste([charge('GS-010126-01', 4, { batchType: 'grain' }), charge('TA-010126-01', 10, { due: in_(13) })]);
    w.slRender(w.SL_CHARGEN);
    assert.equal(w.els['ch-archiv'].textContent, 'sl.archive{"n":0}');
    assert.equal(w.els['ch-count'].textContent, 'ch.count{"n":1}');
    w.klick(w.SL_CHARGEN);
    const h = w.els['ch-list'].innerHTML;
    assert.match(h, /sl\.ch\.spawnTent[\s\S]*data-sl-id="GS-010126-01"/);
    assert.match(h, /stage\.new[\s\S]*data-sl-id="TA-010126-01"[^>]*>.*sl\.bags\{"n":10\}/);
    assert.doesNotMatch(h, />NEW</, 'die Gruppe trägt einen Namen, nicht den Status');
  });

  it('der Name der Gruppe steht in allen drei Sprachen', () => {
    for (const lang of ['de', 'en', 'pt'])
      assert.match(quelle('lang/' + lang + '.js'), /^ {2}'stage\.new': '.+',$/m, lang);
  });
});
