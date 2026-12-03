'use strict';
// Machen und Heute: the start page in two halves, on a phone.
//
// The jobs were the first screen, and under them came the notices, a check,
// the shelves, what is due, the week and where everything stands: one long
// page, scrolled past on the way to the job. On a phone the jobs now stand
// alone (Machen) and the rest is the other half (Heute), one tap away in the
// bar. A desk shows the page whole.
//
// Invented data, no browser.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const SRC = quelle();
const HTML = quelle('index.html');
const CSS = quelle('styles.css');

// A page and the two buttons of the bar, as far as wkSicht touches them.
function stellen(aktiv = true) {
  const klassen = (anfang) => {
    const set = new Set(anfang);
    return {
      contains: (k) => set.has(k),
      toggle: (k, an) => (an ? set.add(k) : set.delete(k)),
      has: (k) => set.has(k)
    };
  };
  const els = {
    'p-work': { classList: klassen(aktiv ? ['page', 'active'] : ['page']) },
    'bn-work': { classList: klassen(['bottom-nav-btn', 'active']) },
    'bn-heute': { classList: klassen(['bottom-nav-btn']) },
    'topbar-title': { dataset: { i18n: 'work.title' }, textContent: 'work.title' }
  };
  let gescrollt = false;
  const fn = new Function(
    'document',
    'window',
    't',
    'let _wkSicht = "machen";\n' +
      hebeFunktion('wkSicht', SRC) +
      '\n' +
      hebeFunktion('wkSichtZeigen', SRC) +
      '\nreturn { wkSicht, wkSichtZeigen };'
  )({ getElementById: (id) => els[id] || null }, { scrollTo: () => (gescrollt = true) }, (k) => k);
  return { els, fn, gescrollt: () => gescrollt };
}

describe('Machen und Heute: which half shows', () => {
  it('shows Heute on its button: the class on the page, the mark in the bar, the title above', () => {
    const { els, fn, gescrollt } = stellen();
    fn.wkSicht('heute');
    assert.equal(els['p-work'].classList.has('wk-heute'), true);
    assert.equal(els['bn-heute'].classList.has('active'), true);
    assert.equal(els['bn-work'].classList.has('active'), false);
    assert.equal(els['topbar-title'].textContent, 'work.heuteTitle');
    assert.equal(els['topbar-title'].dataset.i18n, 'work.heuteTitle');
    assert.equal(gescrollt(), true, 'the half opens at its top');
  });

  it('goes back to the jobs on Machen, with the page title back above them', () => {
    const { els, fn } = stellen();
    fn.wkSicht('heute');
    fn.wkSicht('machen');
    assert.equal(els['p-work'].classList.has('wk-heute'), false);
    assert.equal(els['bn-work'].classList.has('active'), true);
    assert.equal(els['bn-heute'].classList.has('active'), false);
    assert.equal(els['topbar-title'].textContent, 'work.title');
    assert.equal(els['topbar-title'].dataset.i18n, 'work.title');
  });

  it('puts the title back after the tap on Machen ran go() while the half was still Heute', () => {
    // The tap on Machen opens the page first (go, which writes the page's title
    // and then marks the half that is still showing, Heute) and only then
    // chooses Machen. The title read "Heute" above the jobs.
    const { els, fn } = stellen();
    fn.wkSicht('heute');
    els['topbar-title'].dataset.i18n = 'work.title';
    els['topbar-title'].textContent = 'work.title';
    fn.wkSichtZeigen();
    assert.equal(els['topbar-title'].textContent, 'work.heuteTitle');
    fn.wkSicht('machen');
    assert.equal(els['topbar-title'].textContent, 'work.title');
    assert.equal(els['topbar-title'].dataset.i18n, 'work.title');
  });

  it('leaves a title alone that is not the one Heute wrote', () => {
    const { els, fn } = stellen();
    els['topbar-title'].dataset.i18n = 'nav.other';
    els['topbar-title'].textContent = 'nav.other';
    fn.wkSicht('machen');
    assert.equal(els['topbar-title'].textContent, 'nav.other');
  });

  it('changes nothing when the page did not open (somebody stayed where they were)', () => {
    const { els, fn } = stellen(false);
    fn.wkSicht('heute');
    assert.equal(els['p-work'].classList.has('wk-heute'), false);
    assert.equal(els['bn-heute'].classList.has('active'), false);
  });

  it('keeps the half when the page is opened from elsewhere, and marks it', () => {
    assert.match(hebeFunktion('go', SRC), /if \(page === 'work'\) wkSichtZeigen\(\);/);
    assert.doesNotMatch(hebeFunktion('go', SRC), /wkSicht\(/);
  });

  it('is two buttons in the bar for one page', () => {
    const bar = HTML.match(/<nav class="bottom-nav[\s\S]*?<\/nav>/)[0];
    assert.match(bar, /id="bn-work" type="button" data-page="work"[\s\S]*?data-i18n="nav\.workBar"/);
    assert.match(bar, /id="bn-heute" type="button" data-sicht="heute"/);
    assert.ok(bar.indexOf('id="bn-work"') < bar.indexOf('id="bn-heute"'), 'Machen comes first');
  });
});

describe('Machen und Heute: the stylesheet', () => {
  const telefon = CSS.slice(CSS.indexOf('/* ── Machen und Heute (wkSicht)'));

  it('shows the jobs alone on Machen, and everything else alone on Heute, below 769px only', () => {
    const block = telefon.match(/@media \(max-width: 768px\) \{[\s\S]*?\{\s*display: none;\s*\}/);
    assert.ok(block, 'no phone rule for the two halves');
    for (const sel of [
      '#p-work:not(.wk-heute) > .wk-alerts',
      '#p-work:not(.wk-heute) > .wk-teil',
      '#p-work:not(.wk-heute) > .wk-unten',
      '#p-work.wk-heute > .wk-tiles',
      '#p-work.wk-heute > .wk-alerts',
      '#p-work.wk-heute > .wk-install'
    ])
      assert.ok(block[0].includes(sel), sel);
    assert.doesNotMatch(CSS, /\n#p-work(?:\.wk-heute|:not\(\.wk-heute\))/, 'a half is chosen outside the phone block');
  });

  it('draws the notices as rows of the list on Heute, as a desk does', () => {
    assert.match(telefon, /#p-work\.wk-heute \.wk-an-hinweis \{\s*display: grid;/);
  });

  it('folds the shelves and where things stand on a phone, and has no fold on a desk', () => {
    assert.match(telefon, /\.wk-teil-zu > :not\(\.wk-teil-kopf\) \{\s*display: none;/);
    assert.match(telefon, /@media \(min-width: 769px\) \{\s*\.wk-teil-auf \{\s*display: none;/);
  });

  it('puts the jobs in two columns of big buttons, Substrat last and sized to its words', () => {
    const tiles = CSS.slice(CSS.indexOf('/* Machen: the jobs alone on the screen'));
    assert.match(tiles, /\.wk-tiles \{\s*gap: 8px;\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
    assert.match(tiles, /#wk-t-sub \{\s*order: 99;\s*grid-column: 1 \/ -1;\s*justify-self: center;/);
    assert.doesNotMatch(tiles.slice(0, tiles.indexOf('\n}\n')), /width: 100%/);
  });
});

describe('Machen und Heute: the dot on Heute', () => {
  // `hinweise`: the notice buttons that are not hidden, as the strip has them.
  function punkt(open, { hinweise = [], pruefen = false } = {}) {
    const dot = { hidden: true };
    new Function('document', hebeFunktion('wkHeutePunkt', SRC) + '\nreturn wkHeutePunkt;')({
      getElementById: (id) => (id === 'bn-heute-punkt' ? dot : id === 'wk-charge' ? { hidden: !pruefen } : null),
      querySelectorAll: () => hinweise
    })(open);
    return !dot.hidden;
  }
  const paket = { id: 'wk-pack', textContent: '3 Pakete packen', dataset: {} };

  it('shows when work on the list is late', () => {
    assert.equal(punkt([{ kind: 'fruiting', overdue: true }]), true);
    assert.equal(punkt([{ kind: 'fruiting' }]), false);
  });

  it('does not show for grain that is through, nor for a stock alarm', () => {
    assert.equal(
      punkt([
        { kind: 'grain', overdue: true },
        { kind: 'alert', overdue: true }
      ]),
      false
    );
  });

  it('shows for a notice and for a Charge to check', () => {
    assert.equal(punkt([], { hinweise: [paket] }), true);
    assert.equal(punkt([], { pruefen: true }), true);
  });

  it('does not show for the overdue notice when all it counts is grain that is through', () => {
    // #wk-alert is up for anything overdue, grain included, and Heute draws
    // only its full rooms. So grain lit the dot by the back door.
    const ueberfaellig = { id: 'wk-alert', textContent: '⚠ 2 überfällig', dataset: { full: '' } };
    assert.equal(punkt([{ kind: 'grain', overdue: true }], { hinweise: [ueberfaellig] }), false);
    const voll = { id: 'wk-alert', textContent: '⚠ Zelt voll', dataset: { full: 'Zelt voll' } };
    assert.equal(punkt([], { hinweise: [voll] }), true, 'a full room is a notice of its own');
  });

  it('does not show for a notice without words, which Heute does not draw', () => {
    assert.equal(punkt([], { hinweise: [{ id: 'wk-usb', textContent: '  ', dataset: {} }] }), false);
  });

  it('is set in the pass that draws the list, and says its meaning in words', () => {
    assert.match(hebeFunktion('renderWorkDue', SRC), /wkHeutePunkt\(open\);/);
    assert.match(HTML, /id="bn-heute-punkt" hidden><span class="bn-punkt-t" data-i18n="nav\.heuteLate">/);
  });
});

describe('Machen und Heute: folding a section', () => {
  it('folds the shelves and "Wo steht was" behind a button in their heading', () => {
    for (const [teil, liste] of [
      ['bretter', 'wk-bretter-list'],
      ['tents', 'wk-tents-list']
    ])
      assert.match(
        HTML,
        new RegExp(
          'class="wk-today wk-teil-auf" data-wk-teil="' + teil + '" aria-expanded="false" aria-controls="' + liste + '"'
        )
      );
  });

  it('remembers open or closed per device, closed until opened', () => {
    const speicher = {};
    global.localStorage = {
      getItem: (k) => (k in speicher ? speicher[k] : null),
      setItem: (k, v) => (speicher[k] = v)
    };
    const fns = new Function(
      't',
      hebeFunktion('_wkTeilOffen', SRC) +
        '\n' +
        hebeFunktion('wkTeilKlapp', SRC) +
        '\nreturn { _wkTeilOffen, wkTeilKlapp };'
    )((k) => k);
    assert.equal(fns._wkTeilOffen('bretter'), false);
    const zu = new Set();
    const wort = { dataset: { i18n: 'work.teilShow' }, textContent: '' };
    const btn = {
      dataset: { wkTeil: 'bretter' },
      attrs: {},
      setAttribute(k, v) {
        this.attrs[k] = v;
      },
      closest: () => ({ classList: { toggle: (k, an) => (an ? zu.add(k) : zu.delete(k)) } }),
      querySelector: () => wort
    };
    fns.wkTeilKlapp(btn, true);
    assert.equal(btn.attrs['aria-expanded'], 'true');
    assert.equal(zu.has('wk-teil-zu'), false);
    assert.equal(wort.textContent, 'work.teilHide');
    assert.equal(fns._wkTeilOffen('bretter'), true);
    fns.wkTeilKlapp(btn, false);
    assert.equal(zu.has('wk-teil-zu'), true);
    assert.equal(fns._wkTeilOffen('bretter'), false);
    delete global.localStorage;
  });
});
