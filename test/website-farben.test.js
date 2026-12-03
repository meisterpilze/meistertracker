'use strict';
// The app in the colours of meisterpilze.de: the cream of its pages, sand for
// its lines, a dark brown ink, and its forest green on what is pressed.
// Archivo Black, the website's heading face, sets the name of the page.
//
// The values are the shop theme's. This file holds them together, and holds
// every text role to 4.5:1 on every ground it can stand on: the lab reads
// this screen in a grow room, gloved, at arm's length.
//
// No browser.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { contrast } = require('./helpers/kontrast');

const ROOT = path.join(__dirname, '..');
const lies = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const CSS = lies('styles.css');

// Every token of the sheet that is one colour, from each :root block at the
// top level (the ones inside a media query are indented and not read).
const TOKEN = new Map();
for (const block of CSS.matchAll(/\n:root \{([\s\S]*?)\n\}/g))
  for (const m of block[1].matchAll(/(--[\w-]+):\s*(#[0-9a-fA-F]{6});/g)) TOKEN.set(m[1], m[2].toLowerCase());
const wert = (name) => {
  assert.ok(TOKEN.has(name), 'no colour for ' + name);
  return TOKEN.get(name);
};
// "rgba(237, 227, 208, 0.86)" → "#ede3d0"
const hex = (rgba) =>
  '#' +
  rgba
    .match(/\d+/g)
    .slice(0, 3)
    .map((n) => Number(n).toString(16).padStart(2, '0'))
    .join('');

describe('The colours of the website', () => {
  it("takes the website's cream, sand, ink and forest green", () => {
    assert.deepEqual(
      {
        seite: wert('--c-bg'),
        linie: wert('--c-border'),
        tinte: wert('--c-text'),
        leise: wert('--c-text-muted'),
        druecken: wert('--c-primary'),
        gedrueckt: wert('--c-primary-hover')
      },
      {
        seite: '#ede3d0',
        linie: '#cfc4ad',
        tinte: '#2b2118',
        leise: '#5e5345',
        druecken: '#47593a',
        gedrueckt: '#22342a'
      }
    );
  });

  it('keeps every text role readable on every ground, 4.5:1 or more', () => {
    const schrift = [
      '--c-text',
      '--c-text-sec',
      '--c-text-muted',
      '--c-primary',
      '--rot',
      '--bernstein',
      '--c-red-dark',
      '--c-amber-dark',
      '--c-green-dark',
      '--c-blue-dark',
      '--c-purple-dark'
    ];
    const grund = ['--c-bg', '--c-surface', '--c-row', '--c-well'];
    const zu_wenig = [];
    for (const s of schrift)
      for (const g of grund) {
        const k = contrast(wert(s), wert(g));
        if (k < 4.5) zu_wenig.push(`${s} on ${g}: ${k.toFixed(2)}`);
      }
    assert.deepEqual(zu_wenig, []);
  });

  it('carries white on the green, at rest and pressed', () => {
    assert.ok(contrast('#ffffff', wert('--c-primary')) >= 4.5);
    assert.ok(contrast('#ffffff', wert('--c-primary-hover')) >= 4.5);
  });

  it('lets the bars over the page show the page and the label, not the old grey or white', () => {
    assert.doesNotMatch(CSS, /rgba\(241, 242, 240/, 'the old grey page');
    const durch = [...CSS.matchAll(/\n {2,4}background: (rgba\(\d+, \d+, \d+, 0\.8\d\));/g)].map((m) => hex(m[1]));
    assert.ok(durch.length >= 4, 'the head, the top bar and the bottom bar, seen through');
    for (const h of durch)
      assert.ok([wert('--c-bg'), wert('--c-surface')].includes(h), h + ' is neither page nor label');
  });

  it('paints the browser bar of a phone and the installed app in the cream of the page', () => {
    assert.match(lies('index.html'), new RegExp('<meta name="theme-color" content="' + wert('--c-bg') + '" />'));
    const manifest = JSON.parse(lies('manifest.json'));
    assert.equal(manifest.theme_color, wert('--c-bg'));
    assert.equal(manifest.background_color, wert('--c-bg'));
  });
});

describe('The heading face of the website', () => {
  it('is served by the app itself, with its licence beside it', () => {
    const face = CSS.match(/@font-face \{[^}]*font-family: 'Archivo Black';[^}]*\}/);
    assert.ok(face, 'no @font-face for Archivo Black');
    const datei = face[0].match(/url\('\/(lib\/[\w.-]+\.woff2)'\)/)[1];
    assert.equal(fs.readFileSync(path.join(ROOT, datei)).toString('latin1', 0, 4), 'wOF2');
    assert.match(lies('lib/OFL-Archivo-Black.txt'), /^Copyright 2017 The Archivo Black Project Authors/);
    assert.match(lies('lib/OFL-Archivo-Black.txt'), /SIL OPEN FONT LICENSE Version 1\.1/);
    assert.ok(lies('NOTICE').includes('Archivo Black  —  ' + datei));
  });

  it('is not thickened by the browser: its one weight stands for 400 to 900', () => {
    // The rules ask for 700, so that the stand-in shown while it loads is bold.
    const face = CSS.match(/@font-face \{[^}]*font-family: 'Archivo Black';[^}]*\}/)[0];
    assert.match(face, /font-weight: 400 900;/);
    assert.match(face, /font-display: swap;/);
  });

  it('sets the name of the page, on a desk and on a phone, and nothing else', () => {
    assert.match(CSS, /--ff-titel: 'Archivo Black', var\(--ff\);/);
    assert.match(CSS, /\n\.sb-logo-text \{\n {2}font-family: var\(--ff-titel\);/);
    assert.match(CSS, /\n {2}\.page-head-t \{[^}]*font-family: var\(--ff-titel\);/);
    assert.match(
      CSS,
      /\n\.sb-logo-text small \{\n {2}font-family: var\(--ff\);/,
      'the small print under the name reads as text'
    );
    const nutzer = [...CSS.matchAll(/([^\n{}]+)\{[^}]*var\(--ff-titel\)/g)].map((m) => m[1].trim());
    assert.deepEqual(nutzer.sort(), ['.page-head-t', '.sb-logo-text']);
  });
});
