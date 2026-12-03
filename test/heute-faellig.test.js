'use strict';
// The start page: what is due today, on the job that does it.
//
// On a phone the seven jobs are the first screen and "Was ansteht" stands below
// them. That order is deliberate: the jobs are what the app is opened for. Its
// price was that the first screen said what somebody CAN do and not what is
// waiting. So each job now carries a figure: how many rows of today's list are
// its work, red once one of them is late. The list is not counted a second
// time; the figures are read off the same rows (buildWeekPlan, today).
//
// And one notice more above the jobs: the parcels to pack today, which the
// packing board knew and the start page did not say.
//
// wkTileDue() is plain counting and is tested with plain objects. The two
// drawing functions run against stand-ins. Invented data, no browser.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const APP = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const CSS = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');

function hebe(name) {
  const m = APP.match(new RegExp('\\n((?:async )?function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\})'));
  assert.ok(m, name + '() not found in app.js');
  return m[1];
}
function konst(name) {
  const m = APP.match(new RegExp('^const ' + name + ' = .*;$', 'm'));
  assert.ok(m, 'const ' + name + ' not found in app.js');
  return m[0];
}

const ZAEHLEN = [konst('_labRows'), konst('WK_DUE_TILE'), hebe('wkDueTile'), hebe('wkTileDue')].join('\n');
const zaehle = (open, labGroupOpen = false) =>
  new Function('dashLabGroupOpen', ZAEHLEN + '\nreturn wkTileDue;')(labGroupOpen)(open);

describe('Heute: which job a row of the day list belongs to', () => {
  it('counts a move, a harvest and a lab row on their jobs', () => {
    assert.deepEqual(zaehle([{ kind: 'fruiting' }, { kind: 'fruiting' }, { kind: 'harvest' }, { kind: 'labmin' }]), {
      move: { n: 2, late: 0 },
      harvest: { n: 1, late: 0 },
      lab: { n: 1, late: 0 }
    });
  });

  it('puts grain spawn that is ready for bags on "Beutel beimpfen"', () => {
    // The plan calls that row 'grain'; the job it asks for is the bags.
    assert.deepEqual(zaehle([{ kind: 'grain' }]), { batch: { n: 1, late: 0 } });
  });

  it('puts a Sorte with nothing coming on the job that is missing: grain first, else bags', () => {
    assert.deepEqual(
      zaehle([
        { kind: 'supply', task: { taskAction: 'make-grain' } },
        { kind: 'supply', task: { taskAction: 'make-blocks' } }
      ]),
      { grain: { n: 1, late: 0 }, batch: { n: 1, late: 0 } }
    );
  });

  it('counts how many rows of the job are late', () => {
    const d = zaehle([{ kind: 'harvest' }, { kind: 'harvest', overdue: true }]);
    assert.deepEqual(d.harvest, { n: 2, late: 1 });
  });

  it('counts a bundled lab row as the species it stands for', () => {
    const bundle = { kind: 'labgroup', task: { rows: [{ empty: false }, { empty: true }, { empty: false }] } };
    assert.deepEqual(zaehle([bundle]), { lab: { n: 3, late: 1 } });
  });

  it('does not count the bundle and its rows when the bundle is open', () => {
    const bundle = { kind: 'labgroup', task: { rows: [{ empty: false }, { empty: false }] } };
    const d = zaehle([bundle, { kind: 'labmin' }, { kind: 'labmin' }], true);
    assert.deepEqual(d, { lab: { n: 2, late: 0 } });
  });

  it('leaves out what no job on the page does', () => {
    assert.deepEqual(zaehle([{ kind: 'manual' }, { kind: 'chore' }, { kind: 'alert' }, { kind: 'left' }]), {});
  });
});

describe('Heute: the figure on the job', () => {
  // The arrow behind the words is a stand-in here: '>' says "tap me".
  // `tasten`: the hidden buttons to the list (_wkDueTaste), by job.
  function zeichne(open, kornZeilen = () => [], tasten = {}) {
    const els = {};
    const el = (id) => (els[id] = els[id] || { hidden: true, innerHTML: '' });
    new Function(
      'document',
      'tp',
      't',
      'esc',
      'dashLabGroupOpen',
      'WK_DUE_CHEV',
      'WK_TILES',
      'wkKornZeilen',
      '_wkDueTaste',
      'let _wkDueOffen;\n' + ZAEHLEN + '\n' + hebe('renderWorkTileDue') + '\nreturn renderWorkTileDue;'
    )(
      { getElementById: el },
      (k, n) => k + ':' + n,
      (k, p) => k + (p ? JSON.stringify(p) : ''),
      (x) => String(x),
      false,
      '>',
      { move: 'work.move', harvest: 'work.harvest', batch: 'work.tileBatch', lab: 'work.lab', grain: 'work.grain' },
      kornZeilen,
      (tile) => tasten[tile] || null
    )(open);
    return els;
  }

  it('says in words what it counts: what is late in red, the rest beside it', () => {
    // A bare red "2" beside "Ernte erfassen" told nobody what it counted.
    const els = zeichne([{ kind: 'harvest', overdue: true }, { kind: 'harvest' }, { kind: 'harvest' }]);
    assert.equal(els['wk-due-harvest'].hidden, false);
    assert.equal(
      els['wk-due-harvest'].innerHTML,
      '<span class="wk-due-p rot">work.grp.late:1</span><span class="wk-due-p">work.dueN:2></span>'
    );
  });

  it('shows only the one that applies, with the arrow on the last', () => {
    assert.equal(
      zeichne([{ kind: 'fruiting' }])['wk-due-move'].innerHTML,
      '<span class="wk-due-p">work.dueN:1></span>'
    );
    assert.equal(
      zeichne([{ kind: 'fruiting', overdue: true }])['wk-due-move'].innerHTML,
      '<span class="wk-due-p rot">work.grp.late:1></span>'
    );
  });

  it('says on "Beutel beimpfen" for how many Sorten grain spawn is ready, never "überfällig"', () => {
    // Grain that is through is stock waiting to be used, not a mistake.
    const open = [{ kind: 'grain', overdue: true }, { kind: 'grain', overdue: true }, { kind: 'harvest' }];
    let gezaehlt = null;
    const els = zeichne(open, (items) => {
      gezaehlt = items;
      return [{}, {}];
    });
    assert.equal(els['wk-due-batch'].innerHTML, '<span class="wk-due-p">work.kbFor:2></span>');
    assert.deepEqual(gezaehlt, open.slice(0, 2), 'counted from the rows of its own job only');
    assert.equal(zeichne([{ kind: 'grain' }], () => [])['wk-due-batch'].hidden, true, 'no Sorte, no figure');
  });

  it('hides the figure of a job with nothing due, and takes an old one away', () => {
    const els = zeichne([]);
    for (const tile of ['lab', 'grain', 'batch', 'move', 'harvest']) {
      assert.equal(els['wk-due-' + tile].hidden, true, tile);
    }
  });

  it('gives a keyboard and a screen reader a button of their own to the list, saying what it opens', () => {
    // The figure sits inside the job's button, and a button cannot hold one:
    // Enter on the job starts the job, so the list was out of reach.
    const tasten = { harvest: { hidden: true }, move: { hidden: false }, batch: { hidden: true } };
    zeichne([{ kind: 'harvest', overdue: true }, { kind: 'harvest' }, { kind: 'grain' }], () => [{}], tasten);
    assert.equal(tasten.harvest.hidden, false);
    assert.equal(
      tasten.harvest.textContent,
      'work.dueList{"job":"work.harvest","due":"work.grp.late:1 · work.dueN:1"}'
    );
    assert.equal(tasten.batch.textContent, 'work.dueList{"job":"work.tileBatch","due":"work.kbFor:1"}');
    assert.equal(tasten.move.hidden, true, 'gone with the figure');
  });

  it('has a place for it on the five jobs the plan knows, and on no other', () => {
    const ids = [...HTML.matchAll(/<span class="wk-due" id="wk-due-([a-z]+)" hidden><\/span>/g)]
      .map((m) => m[1])
      .sort();
    assert.deepEqual(ids, ['batch', 'grain', 'harvest', 'lab', 'move']);
    for (const tile of ids) {
      const kachel = HTML.slice(HTML.indexOf('id="wk-t-' + tile + '"'));
      assert.ok(
        kachel.indexOf('id="wk-due-' + tile + '"') < kachel.indexOf('</button>'),
        `the figure of ${tile} is not inside its job`
      );
    }
  });

  it('is counted from the rows "Was ansteht" draws, in the same pass', () => {
    assert.match(
      hebe('renderWorkDue'),
      /const open = day\.items\.filter\(\(it\) => !it\.done\)[^\n]*\n\s*renderWorkTileDue\(open\);/
    );
  });

  it('stands in the flow of the job, never laid over it', () => {
    // It was position:absolute in a corner, and the words of the job ran under it.
    const regel = CSS.match(/\n\.wk-due \{[^}]*\}/);
    assert.ok(regel, 'no rule for .wk-due');
    assert.doesNotMatch(regel[0], /position: absolute/);
    assert.match(regel[0], /position: relative;/);
    assert.doesNotMatch(CSS, /\.wk-due-wort/);
    assert.match(CSS, /\.wk-due\[hidden\] \{\s*display: none;/);
  });

  it('is the bottom edge of the button, a row of its own under the name, at every width', () => {
    // The jobs are big buttons (Machen), two across in a hand and three on a
    // desk: the figure takes the button's last row, across it and as tall as a
    // thumb, because it is a tap of its own (wkDueOpen). It never lies over the
    // name.
    const regel = CSS.match(/\n\.wk-due \{[^}]*\}/);
    assert.ok(regel, 'no rule that gives the figure a row of the button');
    assert.match(regel[0], /grid-row: 3;/);
    assert.match(regel[0], /justify-self: stretch;/);
    assert.match(regel[0], /min-height: 40px;/);
    // Nor another for one width: a comment may stand first in the block, but
    // not a rule; [^{}] keeps the match inside one block.
    assert.doesNotMatch(CSS, /@media [^{]*\{\s*(?:\/\*[^{}]*?\*\/\s*)?\.wk-due \{/);
    assert.doesNotMatch(CSS, /\.wk-tile:has\(\.wk-due/);
  });
});

// The sheet's body: counts what is written into it, and each write is a new
// node, with a new list in it that is rolled to the top.
function blatt() {
  let html = '';
  return {
    schreibe: 0,
    liste: null,
    lastElementChild: null,
    get innerHTML() {
      return html;
    },
    set innerHTML(v) {
      html = v;
      this.schreibe++;
      this.lastElementChild = {};
      this.liste = v.includes('wk-due-liste') ? { scrollTop: 0 } : null;
    },
    querySelector(sel) {
      return sel === '.wk-due-liste' ? this.liste : null;
    }
  };
}
// The sheet behind the figure on Labor, drawn again as often as the test asks.
function laborBlatt(offen, labGroupOpen = false) {
  const gezeigt = [];
  const els = { 'wkf-body': blatt() };
  const render = new Function(
    'WKF',
    'wkf',
    't',
    'esc',
    'WK_TILES',
    'dashLabGroupOpen',
    '_wkAnRowHtml',
    'wkKornZeilen',
    '_wkKornZeileHtml',
    '_wkDueOffen',
    'let _wkDueGezeichnet = null;\n' +
      ZAEHLEN +
      '\n' +
      hebe('_labMinZeile') +
      '\n' +
      hebe('wkDueRender') +
      '\nreturn wkDueRender;'
  )(
    { kind: 'due', dueTile: 'lab' },
    (id) => (els[id] = els[id] || {}),
    (k) => k,
    (x) => String(x),
    { lab: 'work.lab' },
    labGroupOpen,
    (it) => {
      gezeigt.push(it);
      return '<row ' + (it.label || it.kind) + '>';
    },
    () => [],
    () => '',
    offen
  );
  return { render, body: els['wkf-body'], gezeigt };
}

describe('Heute: the list behind the figure on Labor', () => {
  // A bundle of lab rows is a fold button in "Was ansteht". In the sheet behind
  // the figure that button folded a list nobody could see from Machen and closed
  // the sheet. Now the sheet lays the bundle's Arten out itself.
  function liste(offen, labGroupOpen) {
    const b = laborBlatt(offen, labGroupOpen);
    b.render();
    return b.gezeigt;
  }
  const art = (name, empty = false) => ({ name, detail: '0 / 2', empty });

  it('shows the Arten of a closed bundle as rows, not the fold button', () => {
    const gruppe = { kind: 'labgroup', task: { rows: [art('Art A', true), art('Art B'), art('Art C'), art('Art D')] } };
    const rows = liste([gruppe, { kind: 'harvest' }], false);
    assert.deepEqual(
      rows.map((r) => r.kind),
      ['labmin', 'labmin', 'labmin', 'labmin']
    );
    assert.deepEqual(
      rows.map((r) => r.label),
      ['Art A', 'Art B', 'Art C', 'Art D']
    );
    assert.equal(rows[0].overdue, true, 'an Art with none left is late, as in the plan');
    assert.equal(rows[1].overdue, false);
  });

  it('shows the rows once when the bundle is open, since the plan has them already', () => {
    const rows = liste(
      [
        { kind: 'labgroup', task: { rows: [art('Art A'), art('Art B')] } },
        { kind: 'labmin', label: 'Art A' },
        { kind: 'labmin', label: 'Art B' }
      ],
      true
    );
    assert.deepEqual(
      rows.map((r) => r.label),
      ['Art A', 'Art B']
    );
  });
});

describe('Heute: the open list through a sync', () => {
  // Every sync draws the day again, and the open list with it (renderWorkDue).
  // It jumped back to the top each time, and a tap in the redraw went nowhere.
  const zeile = (label) => ({ kind: 'labmin', label });

  it('leaves the list standing when the sync brings the same rows', () => {
    const b = laborBlatt([zeile('Art A'), zeile('Art B')]);
    b.render();
    b.render();
    assert.equal(b.body.schreibe, 1);
  });

  it('keeps how far the list was rolled when its rows change', () => {
    const offen = [zeile('Art A'), zeile('Art B')];
    const b = laborBlatt(offen);
    b.render();
    b.body.liste.scrollTop = 120;
    offen.push(zeile('Art C'));
    b.render();
    assert.equal(b.body.schreibe, 2);
    assert.match(b.body.innerHTML, /<row Art C>/);
    assert.equal(b.body.liste.scrollTop, 120);
  });

  it('draws anew when another flow wrote into the sheet in between', () => {
    const b = laborBlatt([zeile('Art A')]);
    b.render();
    b.body.liste.scrollTop = 80;
    b.body.innerHTML = '<div class="anderes"></div>';
    b.render();
    assert.equal(b.body.schreibe, 3);
    assert.equal(b.body.liste.scrollTop, 0, 'no roll carried over from what stood there');
  });

  it('opens at the top', () => {
    assert.match(hebe('wkDueOpen'), /_wkDueGezeichnet = null;[\s\S]*wkDueRender\(\);/);
  });
});

describe('Heute: the way to the list by keyboard', () => {
  // A small DOM: elements by id, and a grid of children that can be moved.
  function dom(ids) {
    const els = {};
    const grid = { children: [] };
    const platz = (el) => {
      const i = grid.children.indexOf(el);
      if (i >= 0) grid.children.splice(i, 1);
    };
    const knoten = (id, cls) => ({
      id,
      classList: { contains: (k) => k === cls },
      get nextElementSibling() {
        return grid.children[grid.children.indexOf(this) + 1] || null;
      },
      after(el) {
        platz(el);
        grid.children.splice(grid.children.indexOf(this) + 1, 0, el);
      },
      addEventListener(type, fn) {
        this['on' + type] = fn;
      }
    });
    grid.appendChild = (el) => {
      platz(el);
      grid.children.push(el);
    };
    for (const id of ids) grid.appendChild((els[id] = knoten(id, id.startsWith('wk-t-') ? 'wk-tile' : 'wk-due-tast')));
    const document = {
      getElementById: (id) => (id === 'wk-tiles' ? grid : els[id] || null),
      createElement: () => knoten('', 'wk-due-tast')
    };
    return { document, grid, els, reihe: () => grid.children.map((el) => el.id) };
  }

  it('puts a button of its own right after the job, once, and opens the list from it', () => {
    const d = dom(['wk-t-lab', 'wk-t-move']);
    let geoeffnet = null;
    const taste = new Function('document', 'wkDueOpen', hebe('_wkDueTaste') + '\nreturn _wkDueTaste;')(
      d.document,
      (tile) => (geoeffnet = tile)
    );
    const b = taste('lab');
    assert.equal(b.type, 'button');
    assert.equal(b.id, 'wk-due-tast-lab');
    assert.equal(b.className, 'wk-due-tast');
    assert.equal(b.hidden, true);
    d.els[b.id] = b;
    assert.deepEqual(d.reihe(), ['wk-t-lab', 'wk-due-tast-lab', 'wk-t-move']);
    assert.equal(taste('lab'), b, 'the same button the next time');
    b.onclick();
    assert.equal(geoeffnet, 'lab');
    assert.equal(taste('contam'), null, 'no job, no button');
  });

  it('keeps the button behind its job when the jobs are put in another order', () => {
    const d = dom(['wk-t-lab', 'wk-due-tast-lab', 'wk-t-move', 'wk-due-tast-move']);
    new Function('document', 'wkTileOrder', hebe('applyWkTileOrder') + '\nreturn applyWkTileOrder;')(d.document, () => [
      'move',
      'lab'
    ])();
    assert.deepEqual(d.reihe(), ['wk-t-move', 'wk-due-tast-move', 'wk-t-lab', 'wk-due-tast-lab']);
  });

  it('is out of sight and out of the grid, and puts the ring on the figure while it has the focus', () => {
    const regel = CSS.match(/\n\.wk-due-tast \{[^}]*\}/);
    assert.ok(regel, 'no rule for the button to the list');
    assert.match(regel[0], /position: absolute;/);
    assert.match(regel[0], /clip-path: inset\(50%\);/);
    assert.match(regel[0], /min-height: 0;/);
    assert.match(CSS, /\.wk-tile:has\(\+ \.wk-due-tast:focus-visible\) \.wk-due-p \{\s*outline: 2px solid/);
  });

  for (const l of ['de', 'en', 'pt']) {
    it(l + ': says what the button opens', () => {
      const text = fs.readFileSync(path.join(ROOT, 'lang', l + '.js'), 'utf8');
      const m = text.match(/'work\.dueList': '([^']*)'/);
      assert.ok(m, l);
      assert.match(m[1], /\{job\}/);
      assert.match(m[1], /\{due\}/);
    });
  }
});

describe('Heute: parcels to pack', () => {
  function zeichne(board) {
    const el = { hidden: true, textContent: '' };
    new Function('document', 'tp', hebe('renderWorkPack') + '\nreturn renderWorkPack;')(
      { getElementById: () => el },
      (k, n) => k + ':' + n
    )(board);
    return el;
  }

  it('says how many, and is not there when there are none', () => {
    assert.deepEqual(zeichne({ pack: [{}, {}, {}] }), { hidden: false, textContent: 'work.packN:3' });
    assert.equal(zeichne({ pack: [] }).hidden, true);
    assert.equal(zeichne(null).hidden, true);
  });

  it('is one of the notices, drawn as a row of the list on Heute', () => {
    const strip = HTML.slice(HTML.indexOf('<div class="wk-alerts">'), HTML.indexOf('<div class="wk-tiles"'));
    assert.match(strip, /<button type="button" class="wk-alert wk-pack" id="wk-pack" hidden><\/button>/);
    assert.match(hebe('_wkNoticeRowsHtml'), /\['wk-alert', 'wk-np', 'wk-pack', 'wk-usb', 'wk-usb-key'\]/);
  });

  it('asks the packing board when the page opens and on every sync, and leads to Packen', () => {
    assert.match(hebe('go'), /if \(page === 'work'\) \{[^}]*wkPackLaden\(\);/);
    assert.match(hebe('refresh'), /if \(id === 'work'\) \{[^}]*wkPackLaden\(\);/);
    assert.match(hebe('wkPackLaden'), /apiGet\('\/api\/orders\/board'\)/);
    const i = APP.indexOf("getElementById('wk-pack')") >= 0 ? APP.indexOf("$('wk-pack').addEventListener") : -1;
    assert.ok(i > 0, 'wk-pack is not wired');
    assert.match(APP.slice(i, i + 160), /go\('orders', 'n-orders'\);\s*openStab\('orders', 'pack'\);/);
  });
});
