'use strict';
// Machen und Heute: the start page in two halves.
//
// The jobs were the first screen, and under them came the notices, a check,
// the shelves, what is due, the week and where everything stands: one long
// page, scrolled past on the way to the job. The jobs now stand alone (Machen)
// and the rest is the other half (Heute), one tap away: in the bar on a phone,
// in two buttons above the page on a desk.
//
// Invented data, no browser.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const SRC = quelle();
const HTML = quelle('index.html');
const CSS = quelle('styles.css');

// A page, the two buttons of the bar and the two above a desk's page, as far
// as wkSicht touches them. `pult: false` is a page without the desk's buttons.
function stellen(aktiv = true, { pult = true } = {}) {
  const klassen = (anfang) => {
    const set = new Set(anfang);
    return {
      contains: (k) => set.has(k),
      toggle: (k, an) => (an ? set.add(k) : set.delete(k)),
      has: (k) => set.has(k)
    };
  };
  const knopf = (sicht, gedrueckt) => ({
    dataset: { sicht },
    attrs: { 'aria-pressed': gedrueckt },
    setAttribute(k, v) {
      this.attrs[k] = v;
    }
  });
  const els = {
    'p-work': { classList: klassen(aktiv ? ['page', 'active'] : ['page']) },
    'bn-work': { classList: klassen(['bottom-nav-btn', 'active']) },
    'bn-heute': { classList: klassen(['bottom-nav-btn']) },
    'topbar-title': { dataset: { i18n: 'work.title' }, textContent: 'work.title' }
  };
  if (pult) {
    els['wk-sicht-machen'] = knopf('machen', 'true');
    els['wk-sicht-heute'] = knopf('heute', 'false');
  }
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

describe('Machen und Heute: the two buttons above a desk page', () => {
  const SEITE = HTML.slice(HTML.indexOf('id="p-work"'), HTML.indexOf('<div class="wk-tiles"'));

  it('are two buttons above the jobs, Machen first and pressed, with the words of the bar', () => {
    const sicht = SEITE.match(/<div class="wk-sicht">[\s\S]*?\n {10}<\/div>/);
    assert.ok(sicht, 'no .wk-sicht above the jobs');
    assert.match(
      sicht[0],
      /id="wk-sicht-machen" data-sicht="machen" aria-pressed="true">\s*<span data-i18n="nav\.workBar">/
    );
    assert.match(
      sicht[0],
      /id="wk-sicht-heute" data-sicht="heute" aria-pressed="false">\s*<span data-i18n="nav\.heuteBar">/
    );
    assert.ok(sicht[0].indexOf('wk-sicht-machen') < sicht[0].indexOf('wk-sicht-heute'), 'Machen comes first');
    assert.match(
      sicht[0],
      /id="wk-sicht-punkt" hidden><span class="bn-punkt-t" data-i18n="nav\.heuteLate">/,
      'the dot on Heute, in words for a screen reader'
    );
  });

  it('press the half that shows, and let go of the other', () => {
    const { els, fn } = stellen();
    fn.wkSicht('heute');
    assert.equal(els['wk-sicht-heute'].attrs['aria-pressed'], 'true');
    assert.equal(els['wk-sicht-machen'].attrs['aria-pressed'], 'false');
    fn.wkSicht('machen');
    assert.equal(els['wk-sicht-machen'].attrs['aria-pressed'], 'true');
    assert.equal(els['wk-sicht-heute'].attrs['aria-pressed'], 'false');
  });

  it('say the half again when the page is opened from elsewhere', () => {
    const { els, fn } = stellen();
    fn.wkSicht('heute');
    els['wk-sicht-heute'].attrs['aria-pressed'] = 'false';
    fn.wkSichtZeigen();
    assert.equal(els['wk-sicht-heute'].attrs['aria-pressed'], 'true');
  });

  it('are not needed: a page without them still changes its half', () => {
    const { els, fn } = stellen(true, { pult: false });
    fn.wkSicht('heute');
    assert.equal(els['p-work'].classList.has('wk-heute'), true);
  });

  it('choose the half they name', () => {
    assert.match(
      SRC,
      /document\.querySelectorAll\('\.wk-sicht-btn'\)\.forEach\(\(b\) => b\.addEventListener\('click', \(\) => wkSicht\(b\.dataset\.sicht\)\)\);/
    );
  });
});

describe('Machen und Heute: the page', () => {
  it('has the jobs as a name and a drawing, without step numbers, stock or when-lines', () => {
    const tiles = HTML.slice(HTML.indexOf('<div class="wk-tiles"'), HTML.indexOf('<div class="wk-unten">'));
    for (const weg of ['wk-nr', 'wk-stand', 'wk-tile-when']) assert.ok(!tiles.includes(weg), weg);
    assert.doesNotMatch(CSS, /\.wk-(?:nr|stand|tile-when)\b/);
    assert.doesNotMatch(SRC, /renderWorkChain/);
  });

  it('puts the day on the left of Heute and where things stand on the right', () => {
    const unten = HTML.slice(HTML.indexOf('<div class="wk-unten">'), HTML.indexOf('<div class="wk-install"'));
    const links = unten.slice(
      unten.indexOf('<div class="wk-heute-links">'),
      unten.indexOf('<div class="wk-heute-rechts">')
    );
    const rechts = unten.slice(unten.indexOf('<div class="wk-heute-rechts">'));
    assert.ok(links.length > 0 && rechts.length > 0, 'two columns');
    const reihe = ['id="wk-charge"', 'wk-teil-an"', 'class="dash-top-row"'].map((s) => links.indexOf(s));
    assert.ok(
      reihe.every((i, n) => i >= 0 && (n === 0 || i > reihe[n - 1])),
      'a Charge to check, what is due, the week'
    );
    assert.ok(rechts.indexOf('id="wk-tents"') >= 0, 'Wo steht was on the right');
    assert.ok(rechts.indexOf('id="wk-bretter"') > rechts.indexOf('id="wk-tents"'), 'the shelves under it');
  });
});

describe('Machen und Heute: the stylesheet', () => {
  const haelften = CSS.slice(CSS.indexOf('/* ── Machen und Heute (wkSicht)'));
  // The rules of one @media block, up to the brace that closes it.
  const block = (kopf) => {
    const a = haelften.indexOf(kopf);
    assert.ok(a >= 0, 'no block ' + kopf);
    return haelften.slice(a, haelften.indexOf('\n}\n', a));
  };

  it('shows the jobs alone on Machen, and everything else alone on Heute, at every width', () => {
    // At the start of a line, so in no @media block: a desk has the halves too.
    assert.match(
      haelften,
      /\n#p-work:not\(\.wk-heute\) > \.wk-unten,\n#p-work\.wk-heute > \.wk-tiles,\n#p-work\.wk-heute > \.wk-install \{\n {2}display: none;\n\}/
    );
    assert.doesNotMatch(CSS, /@media[^{]*\{\s*(?:\/\*[^{}]*?\*\/\s*)?#p-work(?:\.wk-heute|:not\(\.wk-heute\))/);
  });

  it('has the two buttons above the page on a desk only', () => {
    assert.match(haelften, /\n\.wk-sicht \{\n {2}display: none;\n\}/);
    assert.match(block('@media (min-width: 769px) {'), /\n {2}\.wk-sicht \{\s*display: flex;/);
    assert.match(block('@media (min-width: 769px) {'), /\n {2}\.wk-sicht-btn\[aria-pressed='true'\] \{/);
  });

  it('draws the notices as rows of the list on Heute, never as the strip', () => {
    assert.match(CSS, /\n\.wk-alerts \{\n {2}display: none;\n\}/);
    assert.doesNotMatch(CSS, /\.wk-an-hinweis \{\s*display: none;/);
    assert.match(CSS, /\n\.wk-an-hinweis ~ \.wk-an-leer \{\n {2}display: none;\n\}/);
  });

  it('folds the shelves and where things stand on a phone, and has no fold on a desk', () => {
    assert.match(block('@media (max-width: 768px) {'), /\.wk-teil-zu > :not\(\.wk-teil-kopf\) \{\s*display: none;/);
    assert.match(block('@media (min-width: 769px) {'), /\n {2}\.wk-teil-auf \{\s*display: none;/);
  });

  it('puts Heute in two columns from 1024px, the day wider, and the day alone when the right is empty', () => {
    const heute = CSS.slice(CSS.indexOf('/* ── Heute: what is due, and where things stand'));
    assert.match(
      heute,
      /@media \(min-width: 1024px\) \{\s*\.wk-unten \{\s*grid-template-columns: minmax\(0, 3fr\) minmax\(0, 2fr\);/
    );
    assert.match(
      heute,
      /\.wk-unten:not\(:has\(> \.wk-heute-rechts > \.wk-teil:not\(\[hidden\]\)\)\) > \.wk-heute-links \{\s*grid-column: 1 \/ -1;/
    );
    assert.match(heute, /\n\.wk-heute-rechts:not\(:has\(> \.wk-teil:not\(\[hidden\]\)\)\) \{\n {2}display: none;/);
  });

  it('puts the jobs three across on a desk, no wider than 760px', () => {
    const tiles = CSS.slice(CSS.indexOf('/* Machen: the jobs alone on the screen'));
    const pult = tiles.slice(tiles.indexOf('@media (min-width: 769px) {'));
    assert.match(
      pult,
      /^@media \(min-width: 769px\) \{\s*\.wk-tiles \{\s*grid-template-columns: repeat\(3, minmax\(0, 1fr\)\);/
    );
    assert.match(pult.slice(0, pult.indexOf('\n}\n')), /max-width: 760px;/);
  });

  it('puts the jobs in two columns of big buttons, Substrat last and a button like the others', () => {
    const tiles = CSS.slice(CSS.indexOf('/* Machen: the jobs alone on the screen'));
    assert.match(tiles, /\.wk-tiles \{\s*gap: 8px;\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
    // Nothing but its place: no width of its own, and its drawing shows.
    assert.match(tiles, /#wk-t-sub \{\s*order: 99;\s*\}/);
    assert.doesNotMatch(tiles, /#wk-t-sub \.wk-tile-art/);
    assert.doesNotMatch(tiles.slice(0, tiles.indexOf('\n}\n')), /width: 100%/);
  });
});

describe('Machen und Heute: the dot on Heute', () => {
  const anfang = SRC.indexOf('const WK_PUNKT_HINWEISE = {');
  const HINWEISE = SRC.slice(anfang, SRC.indexOf('\n};', anfang) + 3);
  // `hinweise`: the notice buttons of the strip by id, as far as they are there.
  function punkt(open, { hinweise = {}, pruefen = false } = {}) {
    const dot = { hidden: true };
    new Function('document', HINWEISE + '\n' + hebeFunktion('wkHeutePunkt', SRC) + '\nreturn wkHeutePunkt;')({
      getElementById: (id) =>
        id === 'bn-heute-punkt' ? dot : id === 'wk-charge' ? { hidden: !pruefen } : hinweise[id] || null
    })(open);
    return !dot.hidden;
  }
  const zeigt = (className, mehr = {}) => ({ hidden: false, className, dataset: {}, textContent: 'x', ...mehr });
  const paket = zeigt('wk-alert wk-pack');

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

  it('shows for parcels to pack and for a Charge to check', () => {
    assert.equal(punkt([], { hinweise: { 'wk-pack': paket } }), true);
    assert.equal(punkt([], { hinweise: { 'wk-pack': { ...paket, hidden: true } } }), false, 'not when hidden');
    assert.equal(punkt([], { pruefen: true }), true);
  });

  it('does not show for the overdue notice when all it counts is grain that is through', () => {
    // #wk-alert is up for anything overdue, grain included, and Heute draws
    // only its full rooms. So grain lit the dot by the back door.
    const ueberfaellig = zeigt('wk-alert', { dataset: { full: '' } });
    assert.equal(punkt([{ kind: 'grain', overdue: true }], { hinweise: { 'wk-alert': ueberfaellig } }), false);
    const voll = zeigt('wk-alert', { dataset: { full: 'Zelt voll' } });
    assert.equal(punkt([], { hinweise: { 'wk-alert': voll } }), true, 'a full room is a notice of its own');
  });

  it('shows for a backup that failed', () => {
    assert.equal(punkt([], { hinweise: { 'wk-usb': zeigt('wk-usb wk-usb-error') } }), true);
    assert.equal(punkt([], { hinweise: { 'wk-usb': zeigt('wk-usb wk-usb-state') } }), true);
  });

  it('does not show for the notices that stand for days', () => {
    // The recovery key nobody confirmed, a backup that is due or running, and
    // orders short of stock stay up until somebody deals with them elsewhere.
    // They lit the dot every day, and a dot that is always on says nothing.
    const tagelang = {
      'wk-usb-key': zeigt('wk-usb wk-usb-key'),
      'wk-usb': zeigt('wk-usb wk-usb-due'),
      'wk-np': zeigt('wk-alert wk-np wk-np-now')
    };
    assert.equal(punkt([], { hinweise: tagelang }), false);
    assert.equal(punkt([], { hinweise: { 'wk-usb': zeigt('wk-usb wk-usb-running') } }), false);
  });

  it('stands on the desk button too, and says what the bar says', () => {
    const lauf = (open, els) =>
      new Function('document', HINWEISE + '\n' + hebeFunktion('wkHeutePunkt', SRC) + '\nreturn wkHeutePunkt;')({
        getElementById: (id) => els[id] || null
      })(open);
    const bar = { hidden: true };
    const pult = { hidden: true };
    lauf([{ kind: 'fruiting', overdue: true }], { 'bn-heute-punkt': bar, 'wk-sicht-punkt': pult });
    assert.deepEqual([bar.hidden, pult.hidden], [false, false]);
    lauf([], { 'bn-heute-punkt': bar, 'wk-sicht-punkt': pult });
    assert.deepEqual([bar.hidden, pult.hidden], [true, true]);
    const allein = { hidden: true };
    lauf([{ kind: 'fruiting', overdue: true }], { 'wk-sicht-punkt': allein });
    assert.equal(allein.hidden, false, 'with no bar on the page');
  });

  it('is set in the pass that draws the list, and says its meaning in words', () => {
    assert.match(hebeFunktion('renderWorkDue', SRC), /wkHeutePunkt\(open\);/);
    assert.match(HTML, /id="bn-heute-punkt" hidden><span class="bn-punkt-t" data-i18n="nav\.heuteLate">/);
  });

  it('is set again when a Charge is checked or a new check comes, which draw only their card', () => {
    const karte = hebeFunktion('renderChargePruefen', SRC);
    assert.match(karte, /wkHeutePunkt\(_wkDueOffen\);\n\}$/);
    assert.match(hebeFunktion('chargeKlick', SRC), /renderChargePruefen\(\);/);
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
