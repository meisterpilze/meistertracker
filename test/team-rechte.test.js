'use strict';
// Was jemand im Team ohne Admin-Rechte sieht, und wie er sein Passwort ändert.
//
// Mehrere Knöpfe standen für jeden da, obwohl der Server sie nur einem Admin
// erlaubt: "+ Raum" und das Bearbeiten eines Raums auf Zonen, die Einstellungen
// eines Regals, die Restfeuchte, "Alarm unter" und das Gewicht eines
// Körnerbrut-Beutels unter Rohstoffe (deren Speichern still scheiterte), das
// Löschen einer Sorte und eines Stamms. "+ Manuell" und "CSV importieren" im
// Eingang verlangen das Versandrecht. Jetzt tragen sie .nur-admin oder
// .nur-versand, und styles.css blendet sie aus, solange der body nicht
// .ist-admin oder .darf-versenden trägt.
//
// "Passwort ändern" stand nur unter Admin › Benutzer, wo nur ein Admin
// hinkommt. Es steht jetzt über "Abmelden", für jeden. Dabei kam ans Licht: ein
// falsch getipptes aktuelles Passwort beantwortet der Server mit 401, und
// authFetch() schickte bei jedem 401 zur Anmeldeseite.
//
// Ausgedachte Daten, kein Browser.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ROOT, quelle, hebeFunktion } = require('./helpers/quelle');

const APP = quelle();
const HTML = quelle('index.html');
const CSS = quelle('styles.css');
const SERVER = quelle('server.js');

// Das Element mit dieser id, als öffnendes Tag.
function tag(id) {
  const m = HTML.match(new RegExp('<[a-z]+(?:\\s[^>]*?)?\\sid="' + id + '"[^>]*>'));
  assert.ok(m, 'no element #' + id);
  return m[0];
}

describe('was nur ein Admin oder nur jemand mit Versandrecht sieht', () => {
  it('blendet .nur-admin und .nur-versand aus, solange der body die Rechte nicht trägt', () => {
    assert.match(
      CSS,
      /body:not\(\.ist-admin\) \.nur-admin,\s*body:not\(\.darf-versenden\) \.nur-versand \{\s*display: none !important;\s*\}/
    );
  });

  it('setzt die Klassen aus dem angemeldeten Benutzer', () => {
    const src = hebeFunktion('showAdminNav', APP);
    const klassen = (user) => {
      const an = new Set();
      new Function('document', 'currentUser', src + '\nshowAdminNav();')(
        {
          getElementById: () => null,
          body: { classList: { toggle: (k, v) => (v ? an.add(k) : an.delete(k)) } }
        },
        user
      );
      return [...an].sort();
    };
    assert.deepEqual(klassen({ role: 'admin' }), ['darf-versenden', 'ist-admin']);
    assert.deepEqual(klassen({ role: 'user', canShip: true }), ['darf-versenden']);
    assert.deepEqual(klassen({ role: 'user', canShip: false }), []);
    assert.deepEqual(klassen(null), []);
  });

  it('erfährt vom Server, wer versenden darf, nach derselben Regel wie requireShipping', () => {
    const me = SERVER.slice(SERVER.indexOf("url === '/api/auth/me'"));
    assert.match(me.slice(0, 1500), /canShip: session\.role === 'admin' \|\| session\.can_ship === 1,/);
    assert.match(SERVER, /req\.authUser\.role !== 'admin' && req\.authUser\.can_ship !== 1/);
  });

  it('Zonen: "+ Raum" nur für einen Admin', () => {
    assert.match(tag('btn-zone-add-open'), /class="[^"]*\bnur-admin\b/);
  });

  it('Substrat: die Restfeuchte nur für einen Admin', () => {
    assert.match(tag('sb-resid'), /class="nur-admin"/);
  });

  it('ein Regal: Fächer, Art, Löschen und Speichern nur für einen Admin, Etiketten für jeden', () => {
    const blatt = HTML.slice(HTML.indexOf('id="m-rack-edit"'), HTML.indexOf('id="m-zone-edit"'));
    assert.match(blatt, /<label class="brett-feld nur-admin" for="m-rack-edit-levels">/);
    assert.match(blatt, /<label class="brett-feld nur-admin" for="m-rack-edit-strain">/);
    assert.match(blatt, /class="btn btn-sm btn-r nur-admin"\s+id="m-rack-edit-del"/);
    assert.match(blatt, /class="btn btn-p nur-admin" data-rack-edit="save"/);
    assert.match(blatt, /<button type="button" class="btn btn-sm" data-rack-edit="print"/);
  });

  it('Eingang: Manuell und CSV nur mit Versandrecht', () => {
    assert.match(
      HTML,
      /<div class="nur-versand"[^>]*>\s*<button class="btn btn-sm" data-action="oh-manual-toggle"[\s\S]{0,300}data-action="oh-import-csv"/
    );
  });

  it('Rohstoffe: "Alarm unter" und das Beutelgewicht nur für einen Admin', () => {
    assert.match(APP, /<label class="inv-alarm fs-xs nur-admin"/);
    assert.match(APP, /<div class="nur-admin"><label class="fs-xs">\$\{t\('inv\.grainBagWeight'\)\}<\/label>/);
  });

  it('Rohstoffe: ein Speichern, das scheitert, sagt es', () => {
    const src = hebeFunktion('saveInvConfig', APP);
    const meldungen = [];
    const run = (antwort) =>
      new Function('apiPost', 'inventory', 'toast', 't', src + '\nreturn saveInvConfig();')(
        async () => antwort,
        { thresholds: {}, avgComposition: {} },
        (m, k) => meldungen.push([m, k]),
        (k, p) => k + (p ? ':' + p.err : '')
      );
    return Promise.all([run({ ok: true }), run({ error: 'admin required' })]).then(() => {
      assert.deepEqual(meldungen, [['inv.configSaveErr:admin required', 'err']]);
    });
  });

  it('eine Sorte löschen und einen Stamm löschen nur für einen Admin', () => {
    assert.match(APP, /class="btn btn-r nur-admin" data-sorte-einst="loeschen"/);
    assert.match(APP, /class="btn btn-sm btn-r nur-admin" data-st-act="delete"/);
  });
});

describe('das Blatt eines Raums', () => {
  function knoepfe(role) {
    const html = {};
    const el = (id) =>
      (html[id] = html[id] || { id, textContent: '', innerHTML: '', classList: { add() {}, remove() {} } });
    new Function(
      'document',
      'currentUser',
      'zones',
      '_zoneEdit',
      'getZoneBags',
      'zoneDisplayName',
      'zonenReihe',
      'zoneEditClose',
      't',
      'tp',
      'esc',
      hebeFunktion('zoneEditZeichne', APP) + '\nzoneEditZeichne();'
    )(
      { getElementById: el },
      { role },
      [{ id: 'INC', role: 'incubation', racks: [{ id: 'INC_R1', levels: 4 }] }],
      'INC',
      () => ({}),
      (id) => id,
      () => [{ id: 'INC', role: 'incubation' }],
      () => {},
      (k) => k,
      (k, n) => k + ':' + n,
      (s) => String(s)
    );
    return [...html['m-zone-edit-body'].innerHTML.matchAll(/data-zone-edit="([a-z-]+)"/g)].map((m) => m[1]);
  }

  it('zeigt einem Admin alles', () => {
    assert.deepEqual(knoepfe('admin'), ['check', 'rename', 'capacity', 'up', 'down', 'add-rack', 'qr', 'delete']);
  });

  it('zeigt jedem anderen Prüfen und das Etikett', () => {
    assert.deepEqual(knoepfe('user'), ['check', 'qr']);
  });
});

describe('Passwort ändern', () => {
  it('steht über Abmelden, für jeden, und öffnet das Fenster', () => {
    const fuss = HTML.slice(HTML.indexOf('<div class="sb-footer">'));
    const pw = fuss.indexOf('id="sb-passwort"');
    assert.ok(pw > 0 && pw < fuss.indexOf('id="sb-logout"'), 'Passwort ändern is not above Abmelden');
    assert.doesNotMatch(tag('sb-passwort'), /nur-admin|display: none/);
    assert.match(fuss.slice(pw, pw + 1200), /data-i18n="chpw\.title"/);
    // Geschützt: eine Seite aus dem alten Cache kennt den Knopf nicht, und ein
    // Fehler hier nähme den Bindungen darunter ihr Ziel.
    assert.match(
      APP,
      /const passwortKnopf = \$\('sb-passwort'\);\s*if \(passwortKnopf\)\s*passwortKnopf\.addEventListener\('click', \(\) => \{\s*sbCloseMobile\(\);\s*showChangePasswordModal\(\);\s*\}\);/
    );
  });

  function sende(status, body) {
    const ort = { href: '/' };
    const st = { textContent: '', style: {} };
    const felder = {
      'chpw-current': { value: 'alt-passwort' },
      'chpw-new': { value: 'neues-passwort' },
      'chpw-status': st
    };
    const versteckt = [];
    return new Function(
      'document',
      'window',
      'fetch',
      'authFetch',
      't',
      'setTimeout',
      'hideChangePasswordModal',
      hebeFunktion('submitChangePassword', APP) + '\nreturn submitChangePassword();'
    )(
      { getElementById: (id) => felder[id] },
      { location: ort },
      async () => ({ ok: status === 200, status, json: async () => body }),
      () => {
        throw new Error('authFetch sends every 401 to the login page');
      },
      (k) => k,
      (f) => f(),
      () => versteckt.push(true)
    ).then(() => ({ text: st.textContent, farbe: st.style.color, ort: ort.href, zu: versteckt.length > 0 }));
  }

  it('sagt bei einem falschen aktuellen Passwort, was falsch war, und bleibt angemeldet', async () => {
    const r = await sende(401, { error: 'Current password is incorrect' });
    assert.equal(r.text, 'chpw.wrongCurrent');
    assert.equal(r.ort, '/');
    assert.equal(r.farbe, 'var(--rot)');
  });

  it('geht zur Anmeldung, wenn die Anmeldung wirklich weg ist', async () => {
    assert.equal((await sende(401, { error: 'unauthorized' })).ort, '/login.html');
  });

  it('sagt es bei zu vielen Versuchen in Worten', async () => {
    assert.equal((await sende(429, { error: 'Too many attempts. Try again shortly.' })).text, 'chpw.tooMany');
  });

  it('meldet Erfolg und schließt das Fenster', async () => {
    const r = await sende(200, { ok: true });
    assert.equal(r.text, 'chpw.success');
    assert.equal(r.farbe, 'var(--c-green-dark)');
    assert.equal(r.zu, true);
  });

  for (const l of ['de', 'en', 'pt']) {
    it(l + ': hat die neuen Worte', () => {
      global.window = {};
      const p = path.join(ROOT, 'lang', l + '.js');
      delete require.cache[require.resolve(p)];
      require(p);
      const L = global.window.LANG[l];
      for (const k of ['chpw.title', 'chpw.wrongCurrent', 'chpw.tooMany', 'inv.configSaveErr'])
        assert.ok(L[k], l + ' ' + k);
      assert.match(L['inv.configSaveErr'], /\{err\}/);
    });
  }
});
