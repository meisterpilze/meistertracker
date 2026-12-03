'use strict';
// Körnerbrut zum Verwenden: what stands behind the figure on "Beutel beimpfen".
//
// The day list carries grain spawn that is through one row per Charge, with the
// day it was ready. On the phone that read "… überfällig" on the job, and
// nothing said where the bags were or let anyone open them. Now a tap on the
// figure lists one row per Sorte with the one place to take from (the oldest
// Charge's), and the row opens "Beutel beimpfen" for that Sorte.
//
// Grain that is through is not inoculated; it is used. The words say so.
//
// Invented data, no browser.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ROOT, quelle, hebeFunktion } = require('./helpers/quelle');

const SRC = quelle();
const HTML = quelle('index.html');

function konst(name) {
  const m = SRC.match(new RegExp('^const ' + name + ' = .*;$', 'm'));
  assert.ok(m, 'const ' + name + ' not found in app.js');
  return m[0];
}

const TAG = 864e5;
const heute = new Date();
heute.setHours(12, 0, 0, 0);
const vor = (tage) => new Date(heute.getTime() - tage * TAG).toISOString();

// A small farm: Blue Oyster in two Chargen on two shelves, Shiitake old, a
// Lions Mane Charge whose bags never got a place and no bags of it incubating,
// and a Chestnut gap with nothing incubating and no Charge on the list.
const CHARGEN = {
  'G-BO-1': { batchId: 'G-BO-1', strainId: 3, strainName: 'Blue Oyster', due: vor(2) },
  'G-BO-2': { batchId: 'G-BO-2', strainId: 3, strainName: 'Blue Oyster', due: vor(9) },
  'G-SH-1': { batchId: 'G-SH-1', strainId: 7, strainName: 'Shiitake', due: vor(60) },
  'G-LM-1': { batchId: 'G-LM-1', strainId: 9, strainName: 'Lions Mane', due: vor(1) }
};
const ORTE = {
  'G-BO-1': [{ loc: 'SPAWN_R1:2', n: 4, name: 'Spawn tent · Regal 1 · Fach 2' }],
  'G-BO-2': [{ loc: 'SPAWN_R2:3', n: 1, name: 'Spawn tent · Regal 2 · Fach 3' }],
  'G-SH-1': [{ loc: 'SPAWN', n: 1, name: 'Spawn tent' }],
  'G-LM-1': [{ loc: null, n: 2, name: 'Noch nicht platziert' }]
};
// The Sorten overview (sorteRollup): bags in incubation per Sorte. Chestnut
// has no batch at all, so it has no row.
const ROLLUP = [
  { key: 'id:3', incubation: 12 },
  { key: 'id:7', incubation: 4 },
  { key: 'id:9', incubation: 0 }
];

function zeilen(items, rollup = ROLLUP) {
  const fn = new Function(
    'batchById',
    'sorteKey',
    'sorteName',
    'chargeOrte',
    'brettVon',
    'brettName',
    't',
    'sorteRollup',
    konst('WK_KORN_ALT_TAGE') + '\n' + hebeFunktion('wkKornZeilen', SRC) + '\nreturn wkKornZeilen;'
  )(
    (id) => CHARGEN[id] || null,
    (b) => 'id:' + b.strainId,
    (b) => b.strainName,
    (id) => ORTE[id] || [],
    (loc) => (/:\d+$/.test(loc) ? {} : null),
    (loc) => loc.replace(/^.*_R(\d+):(\d+)$/, 'Regal $1 · Fach $2'),
    (k) => k,
    () => rollup
  );
  return fn(items);
}

const grain = (batchId) => ({ kind: 'grain', batchId, overdue: true });

describe('Körnerbrut zum Verwenden: the rows', () => {
  const rows = zeilen([
    grain('G-BO-1'),
    grain('G-BO-2'),
    grain('G-SH-1'),
    grain('G-LM-1'),
    { kind: 'supply', task: { key: 'id:4', name: 'Chestnut' } }
  ]);
  const von = (name) => rows.find((r) => r.name === name);

  it('has one row per Sorte, not one per Charge', () => {
    assert.deepEqual(rows.map((r) => r.name).sort(), ['Blue Oyster', 'Chestnut', 'Lions Mane', 'Shiitake']);
  });

  it("points to the oldest Charge's place, by its shelf alone", () => {
    assert.equal(von('Blue Oyster').batchId, 'G-BO-2');
    assert.equal(von('Blue Oyster').ort, 'Regal 2 · Fach 3');
  });

  it('names the room when the bags stand on no shelf, and says when they have no place', () => {
    assert.equal(von('Shiitake').ort, 'Spawn tent');
    assert.equal(von('Lions Mane').ort, 'bagInfo.notPlaced');
  });

  it('calls grain old only after four weeks', () => {
    assert.equal(von('Shiitake').alt, true);
    assert.equal(von('Blue Oyster').alt, false);
  });

  it('puts a Sorte with nothing incubating first, then the oldest grain', () => {
    assert.deepEqual(
      rows.map((r) => r.name),
      ['Lions Mane', 'Chestnut', 'Shiitake', 'Blue Oyster']
    );
    assert.equal(von('Lions Mane').leer, true);
    assert.equal(von('Shiitake').leer, false);
  });

  it('knows "nothing incubating" from the Sorten overview, not from a gap row', () => {
    // The day list has gap rows only for a Sorte with no grain at all, and
    // those never stand in this list: Lions Mane has grain, and no gap row.
    const ohne = zeilen([grain('G-LM-1'), grain('G-SH-1')]);
    assert.equal(ohne.find((r) => r.name === 'Lions Mane').leer, true);
    assert.equal(ohne.find((r) => r.name === 'Shiitake').leer, false);
    assert.deepEqual(
      ohne.map((r) => r.name),
      ['Lions Mane', 'Shiitake'],
      'the empty one first, though its grain is younger'
    );
    assert.equal(
      zeilen([grain('G-LM-1')], [])[0].leer,
      false,
      'a Sorte the overview does not know is not called empty'
    );
  });

  it('does not call a Sorte out of the programme empty, and keeps its grain on the list', () => {
    // Nobody grows it this season, so nothing incubating is no news, and its
    // grain is not first. The grain stands there all the same.
    const aus = zeilen(
      [grain('G-LM-1'), grain('G-SH-1')],
      [
        { key: 'id:7', incubation: 4, imProgramm: true },
        { key: 'id:9', incubation: 0, imProgramm: false }
      ]
    );
    assert.deepEqual(
      aus.map((r) => [r.name, r.leer]),
      [
        ['Shiitake', false],
        ['Lions Mane', false]
      ]
    );
  });

  it('keeps a gap with no grain on the list, without a Charge to open', () => {
    assert.equal(von('Chestnut').batchId, '');
    assert.equal(von('Chestnut').ort, '');
  });

  it('is empty for an empty day', () => {
    assert.deepEqual(zeilen([]), []);
  });
});

describe('Körnerbrut zum Verwenden: a row', () => {
  const html = (z) =>
    new Function('t', 'esc', hebeFunktion('_wkKornZeileHtml', SRC) + '\nreturn _wkKornZeileHtml;')(
      (k, p) => (p ? k + '(' + Object.values(p).join() + ')' : k),
      (x) => String(x)
    )(z);

  it('opens "Beutel beimpfen" for the Charge, and says "Verwenden"', () => {
    const h = html({
      key: 'id:3',
      name: 'Blue Oyster',
      batchId: 'G-BO-2',
      ort: 'Regal 2 · Fach 3',
      alt: false,
      leer: false
    });
    assert.match(h, /data-action="inoculate-from" data-batch="G-BO-2"/);
    assert.match(h, /work\.kbTake\(Regal 2 · Fach 3\)/);
    assert.match(h, /<span class="wk-kb-los">work\.kbUse<\/span>/);
    assert.doesNotMatch(h, /rot/);
  });

  it('marks old grain and a Sorte with nothing incubating in red words', () => {
    const h = html({ key: 'id:9', name: 'Lions Mane', batchId: 'G-LM-1', ort: 'x', alt: true, leer: true });
    assert.match(h, /<span class="rot">work\.kbOld<\/span>/);
    assert.match(h, /<span class="rot">work\.kbEmpty<\/span>/);
  });

  it('opens the Sorte when there is no Charge, the way the gap row does', () => {
    const h = html({ key: 'id:4', name: 'Chestnut', batchId: '', ort: '', alt: false, leer: true });
    assert.match(h, /data-action="supply-make-batch" data-sorte="id:4"/);
  });
});

describe('Körnerbrut zum Verwenden: the way in', () => {
  it('opens the rows behind a figure, and the job behind the rest of the tile', () => {
    const wire = SRC.slice(SRC.indexOf('(function wireWorkSteps()'));
    assert.match(
      wire,
      /const due = e\.target\.closest\('\.wk-due'\);\s*if \(due && !due\.hidden\) return wkDueOpen\(id\.slice\(5\)\);\s*fn\(e\);/
    );
  });

  it('shows the same rows that were counted, and keeps them current', () => {
    assert.match(hebeFunktion('renderWorkTileDue', SRC), /_wkDueOffen = open;/);
    assert.match(hebeFunktion('wkDueRender', SRC), /_wkDueOffen\s*\.filter\(\(it\) => wkDueTile\(it\) === tile\)/);
    assert.match(hebeFunktion('renderWorkDue', SRC), /renderWorkTileDue\(open\);\s*\/\/[^\n]*\n\s*wkDueRender\(\);/);
    assert.match(hebeFunktion('wkfRender', SRC), /if \(WKF\.kind === 'due'\) return wkDueRender\(\);/);
  });

  it('closes the list and does what the row does in "Was ansteht"', () => {
    assert.match(
      SRC,
      /\$\('wkf-body'\)\.addEventListener\('click', \(e\) => \{\s*if \(WKF\.kind !== 'due' \|\| !e\.target\.closest\('\[data-action\]'\)\) return;\s*wkfClose\(\);\s*dashTaskCardClick\(e\);/
    );
  });

  it('draws the grain group of "Was ansteht" from the same rows', () => {
    assert.match(
      hebeFunktion('_wkAnGruppeHtml', SRC),
      /const korn = g\.key === 'grain' \? wkKornZeilen\(items\) : null;/
    );
  });

  it('keeps the figure inside its job', () => {
    for (const tile of ['batch', 'move', 'harvest', 'lab', 'grain']) {
      const kachel = HTML.slice(HTML.indexOf('id="wk-t-' + tile + '"'));
      assert.ok(kachel.indexOf('id="wk-due-' + tile + '"') < kachel.indexOf('</button>'), tile);
    }
  });
});

describe('Körnerbrut is used, not inoculated', () => {
  function sprache(l) {
    global.window = {};
    delete require.cache[require.resolve(path.join(ROOT, 'lang', l + '.js'))];
    require(path.join(ROOT, 'lang', l + '.js'));
    return global.window.LANG[l];
  }

  it('says "Verwenden" on a grain row and its group, in German', () => {
    const L = sprache('de');
    assert.equal(L['dash.doInoculate'], 'Verwenden');
    assert.equal(L['work.grp.grain'], 'Körnerbrut verwenden');
    assert.equal(L['work.kbUse'], 'Verwenden');
    for (const k of ['dash.doInoculate', 'work.grp.grain', 'work.kbTitle', 'work.kbUse'])
      assert.doesNotMatch(L[k], /impf/i, k);
  });

  for (const l of ['de', 'en', 'pt']) {
    it(l + ': has every word of the list', () => {
      const L = sprache(l);
      for (const k of [
        'work.kbFor.one',
        'work.kbFor.other',
        'work.kbTitle',
        'work.kbHint',
        'work.kbTake',
        'work.kbOld',
        'work.kbEmpty',
        'work.kbUse'
      ])
        assert.ok(L[k], l + ' ' + k);
      assert.match(L['work.kbTake'], /\{ort\}/);
      assert.match(L['work.kbFor.other'], /\{n\}/);
    });
  }
});
