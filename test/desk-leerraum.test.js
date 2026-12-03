'use strict';
// On a desk the content column is up to 1400px wide. A list of rows across
// all of it puts the name at the left edge and the number or button at the
// right, with the page in between. Lists of one kind go into columns there; a
// single list, a form or a paragraph keeps the width it reads at.
//
// Every rule for this is measured on the content column (@container inhalt)
// from 900px of it, which no phone has: on a phone nothing changes.
//
// No browser.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const lies = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const CSS = lies('styles.css');
const HTML = lies('index.html');
const APP = lies('app.js');

const KOPF = '/* ═══ DESK: NO LIST ACROSS THE FULL WIDTH';
const abschnitt = () => {
  const a = CSS.indexOf(KOPF);
  assert.ok(a >= 0, 'no section ' + KOPF);
  const e = CSS.indexOf('\n/* ═══', a + KOPF.length);
  return CSS.slice(a, e < 0 ? CSS.length : e);
};
// The body of one @container block of the section, up to its closing brace.
const block = (breite) => {
  const s = abschnitt();
  const kopf = `@container inhalt (min-width: ${breite}px) {\n`;
  const a = s.indexOf(kopf);
  assert.ok(a >= 0, 'no block from ' + breite + 'px');
  return s.slice(a + kopf.length, s.indexOf('\n}\n', a));
};
// One rule of a block, by its selector as written.
const regel = (b, selektor) => {
  const a = b.indexOf('\n  ' + selektor + ' {\n');
  assert.ok(a >= 0, 'no rule ' + selektor);
  return b.slice(a, b.indexOf('\n  }', a));
};

describe('Desk: no list across the full width', () => {
  it('is all inside @container blocks from 900px and 1200px, nothing at the top level', () => {
    const s = abschnitt()
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/@container inhalt \(min-width: (900|1200)px\) \{\n[\s\S]*?\n\}\n?/g, '');
    assert.equal(s.trim(), '', 'a rule outside the desk blocks would reach a phone');
  });

  it('touches nothing on a phone: no top-level rule for what it lays out', () => {
    const ids = new Set([...abschnitt().matchAll(/#([\w-]+)/g)].map((m) => m[1]));
    for (const id of ids)
      assert.doesNotMatch(
        CSS,
        new RegExp('\\n#' + id + '\\b[^{\\n]*\\{[^}]*(display: grid|grid-template-columns|max-width)'),
        '#' + id + ' laid out for every width'
      );
    assert.doesNotMatch(CSS, /\n\.pq-paar[^{]*\{/, 'the Druck pair at the top level');
  });

  it('names only what is on the page', () => {
    const ids = new Set([...abschnitt().matchAll(/#([\w-]+)/g)].map((m) => m[1]));
    assert.ok(ids.size >= 15);
    for (const id of ids) assert.ok(HTML.includes(`id="${id}"`), '#' + id + ' is not in index.html');
  });

  it('puts the Regal products in tiles and keeps the form at the width of a form', () => {
    const b = block(900);
    assert.match(
      regel(b, '#shelf-list'),
      /display: grid;\s*grid-template-columns: repeat\(auto-fill, minmax\(260px, 1fr\)\);/
    );
    assert.match(regel(b, '#shelf-list > :not(.shelf-row)'), /grid-column: 1 \/ -1;/);
    assert.match(regel(b, '#shelf-add,\n  #shelf-hidden'), /max-width: 480px;/);
    assert.ok(APP.includes('<button type="button" class="shelf-row'), 'the products are .shelf-row');
  });

  it('puts the zones two abreast, three from 1200px, with search and alerts across', () => {
    const b = block(900);
    assert.match(regel(b, '#zones-list'), /display: grid;\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
    assert.match(regel(b, '#zones-list > :not(.zone-card)'), /grid-column: 1 \/ -1;/);
    assert.match(regel(b, '#zones-list > .zone-card'), /margin-bottom: 0;/);
    assert.match(regel(b, '#zones-list > .zonen-suche'), /max-width: 560px;/);
    assert.match(regel(block(1200), '#zones-list'), /grid-template-columns: repeat\(3, minmax\(0, 1fr\)\);/);
    for (const c of ['zone-card', 'zonen-suche', 'zonen-funde', 'wk-alert zone-kontam'])
      assert.ok(APP.includes(`class="${c}"`), c + ' is what the zone list holds');
  });

  it('puts the Pilzsorten in columns and their text at reading width', () => {
    const b = block(900);
    assert.match(regel(b, '#strains-body'), /grid-template-columns: repeat\(auto-fill, minmax\(320px, 1fr\)\);/);
    assert.match(regel(b, '#strains-body > :not(.ms-zeile)'), /grid-column: 1 \/ -1;/);
    assert.match(regel(b, '#ms-schalter-card p'), /max-width: 72ch;/);
    // .ms-liste is the grid already, on every width; the desk only adds columns.
    assert.match(HTML, /<div class="ms-liste" id="strains-body"><\/div>/);
    assert.match(CSS, /\n\.ms-liste \{\n {2}display: grid;/);
  });

  it('puts the Laborbestand Sorten in columns, the resting button on its own line', () => {
    const b = block(900);
    assert.match(
      regel(b, '#lb-list'),
      /display: grid;\s*grid-template-columns: repeat\(auto-fill, minmax\(360px, 1fr\)\);/
    );
    assert.match(regel(b, '#lb-list > .lb-ruhen'), /grid-column: 1 \/ -1;\s*justify-self: start;/);
    assert.ok(APP.includes(`'<div class="lb-sp">'`));
  });

  it('puts the contamination reports in columns', () => {
    const b = block(900);
    assert.match(
      regel(b, '#contam-list'),
      /display: grid;\s*grid-template-columns: repeat\(auto-fill, minmax\(360px, 1fr\)\);/
    );
    assert.match(regel(b, '#contam-list > .contam-list-card'), /margin-bottom: 0;/);
    assert.match(regel(b, '#contam-list > .empty'), /grid-column: 1 \/ -1;/);
  });

  it('keeps one list, one heading with a button and one form at their width', () => {
    const b = block(900);
    assert.match(regel(b, '#sp-lab-grain > .card'), /max-width: 760px;/);
    assert.match(regel(b, '#sb-card'), /max-width: 720px;/);
    assert.match(regel(b, '#orders-manual-panel'), /max-width: 720px;/);
    assert.match(regel(b, '#sp-inv-delivery > .g2'), /max-width: 960px;/);
    assert.match(regel(b, '#orders-unmapped-banner'), /justify-content: flex-start;/);
  });

  it('lays the harvest totals and the good blocks side by side', () => {
    const b = block(900);
    assert.match(
      regel(b, '#harvest-totals'),
      /display: grid;\s*grid-template-columns: repeat\(auto-fill, minmax\(300px, 1fr\)\);/
    );
    // .sp.active shows a part as a block: the id is what outweighs it.
    assert.match(
      regel(b, '#sp-dash-blocks.active'),
      /display: grid;\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/
    );
    assert.match(regel(b, '#sp-dash-blocks > .card:first-child'), /grid-column: 1 \/ -1;/);
    const teil = HTML.slice(HTML.indexOf('id="sp-dash-blocks"'), HTML.indexOf('id="sp-dash-log"'));
    assert.match(teil, /^[^]*?<div class="card">[^]*?id="bb-summary"[^]*?<div class="card">[^]*?id="bb-good"/);
  });

  it('puts the two short Zuordnung lists side by side and the tables under them at full width', () => {
    const b = block(900);
    assert.match(
      regel(b, '#sp-orders-mapping.active'),
      /display: grid;\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/
    );
    assert.match(regel(b, '#sp-orders-mapping > .card:nth-child(n + 3)'), /grid-column: 1 \/ -1;/);
    const teil = HTML.slice(HTML.indexOf('id="sp-orders-mapping"'), HTML.indexOf('id="sp-orders-customers"'));
    const karten = teil.split('\n            <div class="card">').slice(1);
    assert.equal(karten.length, 4);
    assert.deepEqual(
      karten.map((k) => k.includes('<table')),
      [false, false, true, true],
      'the first two cards are lists, the others tables'
    );
  });

  it('puts what is not printed and what was made last side by side', () => {
    const b = block(900);
    assert.match(regel(b, '.pq-paar'), /display: grid;\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
    assert.match(regel(b, '.pq-paar > .card'), /margin-bottom: 0;/);
    assert.match(
      HTML,
      /<div class="pq-paar">\s*<div class="card" id="pq-card">[\s\S]*?<\/div>\s*<div class="card" id="pq-recent-card">[\s\S]*?id="pq-zuletzt"[^\n]*<\/div>\s*<\/div>\s*<\/div>/
    );
  });

  it('lays the Admin cards two abreast, but not the users table or a lone card', () => {
    const b = block(900);
    assert.match(
      regel(b, '#p-settings > .sp.active:has(> .card + .card):not(#sp-settings-users)'),
      /display: grid;\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/
    );
    assert.match(
      regel(b, '#sp-settings-versand > .card,\n  #sp-settings-users > .card:first-child'),
      /max-width: 720px;/
    );
    const users = HTML.slice(HTML.indexOf('id="sp-settings-users"'), HTML.indexOf('id="sp-settings-caldav"'));
    assert.ok(users.includes('id="users-table"'), 'Users is the part with the table');
  });
});

describe('Heute packen on a wide desk', () => {
  it('lays what waits and what went out the same way as what is packed', () => {
    const a = CSS.indexOf('/* Heute packen, on a wide desk');
    const r = CSS.slice(a, CSS.indexOf('\n}\n', a));
    assert.match(
      r,
      /@media \(min-width: 1280px\) \{\n {2}#ob-pack,\n {2}#ob-later,\n {2}#ob-done \{\n {4}display: grid;/
    );
    for (const id of ['ob-pack', 'ob-later', 'ob-done']) {
      assert.ok(r.includes(`#${id} > .ob-group {`) || r.includes(`#${id} > .ob-group,`), id + ': a group across');
      assert.ok(r.includes(`#${id} > .ob-empty`), id + ': the empty line across');
    }
  });
});
