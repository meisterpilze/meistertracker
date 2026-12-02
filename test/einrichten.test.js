'use strict';
// Einrichten: Pilzsorten unten in der Seitenleiste, bei den Admin-Bereichen.
//
// In der Liste oben hielt Pilzsorten eine eigene Überschrift, und mit ihr ging
// die Liste auf einem Laptop mit 768 px Höhe über den Rand. Am Schreibtisch
// steht es jetzt unter Einrichten (früher "Admin"), für jeden: wer nicht Admin
// ist, findet dort nur Pilzsorten. Auf dem Telefon bleibt alles, wie es war:
// Pilzsorten ist eine Kachel im Blatt "Mehr", und Einrichten sieht nur, wer
// Admin ist.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ROOT, quelle, hebeFunktion } = require('./helpers/quelle');
const { blocks, MAX_WIDTH_BLOCK } = require('../scripts/mobile-size-scan.js');

const SRC = quelle();
const HTML = quelle('index.html');
const CSS = quelle('styles.css');
const MIN_WIDTH_BLOCK = /@media[^{]*min-width: 769px[^{]*\{/g;
const DESK = [...blocks(CSS, MIN_WIDTH_BLOCK)].map((b) => b.body).join('\n');
const PHONE = [...blocks(CSS, MAX_WIDTH_BLOCK)].map((b) => b.body).join('\n');
const ADMIN_NAV = HTML.slice(
  HTML.indexOf('<nav class="sb-admin-nav"'),
  HTML.indexOf('</nav>', HTML.indexOf('<nav class="sb-admin-nav"'))
);

function sprache(code) {
  global.window = {};
  delete require.cache[require.resolve(path.join(ROOT, 'lang', code + '.js'))];
  require(path.join(ROOT, 'lang', code + '.js'));
  return global.window.LANG[code];
}

describe('Pilzsorten unter Einrichten, am Schreibtisch', () => {
  it('steht in der Liste von Einrichten, unter einer Überschrift für alle', () => {
    assert.match(
      ADMIN_NAV,
      /<div class="sb-group-label fuer-alle"[^>]*>[^<]*<\/div>\s*<button class="sb-btn" id="sn-strains" type="button" data-page="strains">/
    );
  });

  it('ist am Schreibtisch nicht mehr in der Liste oben, auf dem Telefon schon', () => {
    assert.match(
      DESK,
      /\.sb-nav > #n-strains,\s*\.sb-nav > \.sb-group-label\[data-group='einrichten'\] \{\s*display: none;/
    );
    // Die Kachel im Blatt "Mehr" ist dasselbe Element: es bleibt im Markup.
    assert.match(HTML, /<button class="sb-btn" id="n-strains" data-page="strains">/);
    assert.doesNotMatch(PHONE, /#n-strains \{\s*display: none/);
  });

  it('zeigt wer nicht Admin ist nur Pilzsorten, und auf dem Telefon keine Zeile Einrichten', () => {
    assert.match(
      CSS,
      /body:not\(\.ist-admin\) \.sb-admin-nav \.sb-btn\[data-sub\],\s*body:not\(\.ist-admin\) \.sb-admin-nav \.sb-group-label:not\(\.fuer-alle\) \{\s*display: none;/
    );
    assert.match(PHONE, /body:not\(\.ist-admin\) #n-settings \{\s*display: none;/);
  });
});

describe('Wer Einrichten sieht', () => {
  function lauf(user) {
    const btn = { style: { display: 'none' } };
    const klassen = new Set();
    new Function('document', 'currentUser', hebeFunktion('showAdminNav', SRC) + '\nshowAdminNav();')(
      {
        getElementById: (id) => (id === 'n-settings' ? btn : null),
        body: { classList: { toggle: (k, an) => (an ? klassen.add(k) : klassen.delete(k)) } }
      },
      user
    );
    return { sichtbar: btn.style.display === '', admin: klassen.has('ist-admin') };
  }

  it('jeder Angemeldete; nur ein Admin bekommt die Admin-Bereiche', () => {
    assert.deepEqual(lauf({ username: 'erika', role: 'admin' }), { sichtbar: true, admin: true });
    assert.deepEqual(lauf({ username: 'max', role: 'user' }), { sichtbar: true, admin: false });
    assert.deepEqual(lauf(null), { sichtbar: false, admin: false });
  });
});

describe('Welche Seite unter Einrichten steht', () => {
  const unter = (page, telefon) =>
    new Function(
      'sbIsPhone',
      hebeFunktion('unterEinrichten', SRC) + '\nreturn unterEinrichten(' + JSON.stringify(page) + ');'
    )(() => telefon);

  it('Admin immer, Pilzsorten nur am Schreibtisch, sonst nichts', () => {
    assert.equal(unter('settings', false), true);
    assert.equal(unter('settings', true), true);
    assert.equal(unter('strains', false), true);
    assert.equal(unter('strains', true), false, 'auf dem Telefon ist Pilzsorten eine Seite der Hauptliste');
    assert.equal(unter('batch', false), false);
  });

  it('merkt sich für "Zurück" nur Seiten der Hauptliste', () => {
    const go = hebeFunktion('go', SRC);
    assert.match(
      go,
      /const einrichten = unterEinrichten\(page\);\s*if \(!einrichten\) lastMainPage = \{ page, btnId \};/
    );
    assert.match(go, /classList\.toggle\('admin-mode', einrichten\)/);
  });
});

describe('Die Zeile Einrichten und ihre Liste', () => {
  it('führt einen Admin zu den Admin-Bereichen und alle anderen zu Pilzsorten', () => {
    assert.match(
      SRC,
      /else if \(document\.body\.classList\.contains\('ist-admin'\)\) go\('settings', 'n-settings'\);\s*else go\('strains', 'n-strains'\);/
    );
  });

  it('öffnet für einen Bereich erst die Einstellungen, wenn gerade Pilzsorten offen ist', () => {
    // Sonst wechselt der Reiter auf einer Seite, die niemand sieht.
    assert.match(SRC, /if \(btn\.dataset\.page\) \{\s*go\(btn\.dataset\.page, 'n-' \+ btn\.dataset\.page\);/);
    assert.match(
      SRC,
      /if \(!document\.getElementById\('p-settings'\)\.classList\.contains\('active'\)\) \{\s*go\('settings', 'n-settings'\);/
    );
  });

  it('heißt in jeder Sprache wie die Überschrift Einrichten, und kein Text schickt mehr zu "Admin →"', () => {
    for (const code of ['de', 'en', 'pt']) {
      const L = sprache(code);
      assert.equal(L['nav.admin'], L['nav.gSetup'], code);
      for (const [k, v] of Object.entries(L)) assert.doesNotMatch(String(v), /\bAdmin → /, `${code} ${k}`);
    }
  });
});

describe('Die Seitenleiste auf kurzen Bildschirmen', () => {
  // Gemessen mit der App am Schreibtisch, auf jeder Seite: 1366×768 hat 544 px
  // für die Liste und braucht 532; 1280×720 hat 496, ein Browserfenster auf
  // einem 768 px hohen Laptop (1366×657) 433. Darunter werden Zeilen und
  // Überschriften in zwei Stufen dichter, nie unter 24 px (WCAG 2.5.8).
  const stufe = (hoehe) => {
    const re = new RegExp('@media \\(min-width: 769px\\) and \\(max-height: ' + hoehe + 'px\\) \\{', 'g');
    const b = [...blocks(CSS, re)];
    assert.equal(b.length, 1, 'keine Stufe für ' + hoehe + ' px Höhe');
    return b[0].body;
  };

  it('hat eine Stufe bis 760 px und eine bis 680 px Höhe', () => {
    assert.match(stufe(760), /\.sb-nav > \.sb-btn \{\s*padding-top: 5px;\s*padding-bottom: 5px;/);
    assert.match(stufe(680), /\.sb-nav > \.sb-btn \{\s*padding-top: 4px;\s*padding-bottom: 4px;/);
  });

  it('lässt eine Zeile nicht unter 24 px fallen', () => {
    // 4 px oben und unten um eine Zeile Text von 18 px.
    for (const h of [760, 680]) {
      const px = Number((stufe(h).match(/\.sb-nav > \.sb-btn \{\s*padding-top: (\d+)px/) || [])[1]);
      assert.ok(px * 2 + 18 >= 24, h + ': ' + (px * 2 + 18) + ' px');
    }
  });
});
