'use strict';
// Aus dem Blick: was die App kann, aber gerade niemand braucht.
//
// Der Kalender, Admin › Kamera, Gute Blöcke und die leeren Vorhaben-Reiter
// Produkte und Bau stehen seit 12/2026 nicht mehr in der Navigation. Der Code
// dahinter bleibt, und ein Schalter in app.js (AUSGEBLENDET) holt jedes Stück
// zurück. Diese Datei hält fest, dass der Schalter das auch kann: dass er an
// der Sperre ansetzt, die Seitenleiste, Mehr-Blatt und Suche lesen, dass er vor
// ihnen läuft, und dass er nichts hervorholt, was eine Rolle verbirgt.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const APP = quelle();
const HTML = quelle('index.html');

function schalter() {
  const m = APP.match(/^const AUSGEBLENDET = (\{[^}]*\});$/m);
  assert.ok(m, 'AUSGEBLENDET nicht in app.js gefunden');
  return new Function('return ' + m[1])();
}

// Die Knöpfe im Markup, die ein data-aus tragen, in der Reihenfolge der Seite.
function markiert() {
  return [...HTML.matchAll(/<button[^>]*\bid="([^"]+)"[^>]*\bdata-aus="([^"]+)"/g)].map((m) => [m[1], m[2]]);
}

describe('AUSGEBLENDET', () => {
  it('blendet die vier Stücke aus, die 12/2026 aus dem Blick gingen', () => {
    assert.deepEqual(schalter(), { kalender: true, kamera: true, guteBloecke: true, produkteBau: true });
  });

  it('kennzeichnet im Markup genau diese Knöpfe', () => {
    assert.deepEqual(markiert(), [
      ['n-cal', 'kalender'],
      ['st-dash-blocks', 'guteBloecke'],
      ['st-proj-products', 'produkteBau'],
      ['st-proj-build', 'produkteBau']
    ]);
  });

  it('nennt im Markup nur Schlüssel, die der Schalter kennt', () => {
    const s = schalter();
    for (const [id, key] of markiert()) assert.ok(key in s, id + ' nennt ' + key);
  });
});

describe('ausblendenInit', () => {
  const knopf = (key, display = '') => ({ dataset: { aus: key }, style: { display } });
  function lauf(aus, elemente) {
    const document = {
      querySelectorAll: (sel) => {
        assert.equal(sel, '[data-aus]');
        return elemente;
      }
    };
    new Function('document', 'AUSGEBLENDET', hebeFunktion('ausblendenInit') + '\nausblendenInit();')(document, aus);
  }

  it('verbirgt, was auf true steht, und lässt den Rest', () => {
    const cal = knopf('kalender');
    const bau = knopf('produkteBau');
    lauf({ kalender: true, produkteBau: false }, [cal, bau]);
    assert.equal(cal.style.display, 'none');
    assert.equal(bau.style.display, '');
  });

  it('lässt einen Schlüssel stehen, den es nicht gibt', () => {
    const k = knopf('gibtEsNicht');
    lauf({ kalender: true }, [k]);
    assert.equal(k.style.display, '');
  });

  it('holt nichts hervor, was eine Rolle verbirgt', () => {
    const k = knopf('produkteBau', 'none');
    lauf({ produkteBau: false }, [k]);
    assert.equal(k.style.display, 'none');
  });

  it('läuft vor den Listen, die aus der Navigation gebaut werden', () => {
    assert.match(
      APP,
      /\n {2}ausblendenInit\(\);\n {2}stabDrillInit\(\);\n {2}sbSubInit\(\);\n {2}mehrInit\(\);\n {2}gsInit\(\);/
    );
  });

  it('setzt an der Sperre an, die Seitenleiste und Suche lesen', () => {
    assert.match(hebeFunktion('sbSubInit'), /if \(stab\.style\.display === 'none'\) b\.style\.display = 'none';/);
    assert.match(hebeFunktion('stabLandable'), /stab\.style\.display !== 'none'/);
    assert.match(hebeFunktion('gsPageIndex'), /if \(btn\.style\.display === 'none'\) return;/);
  });
});

describe('Kamera', () => {
  function kamera(aus) {
    const gezeigt = [];
    new Function('AUSGEBLENDET', 'showAdminSubTab', hebeFunktion('showCameraTab') + '\nshowCameraTab();')(aus, (s) =>
      gezeigt.push(s)
    );
    return gezeigt;
  }

  it('zeigt einem Admin den Reiter nicht, solange sie ausgeblendet ist', () => {
    assert.deepEqual(kamera({ kamera: true }), []);
  });

  it('zeigt ihn wieder, wenn der Schalter auf false steht', () => {
    assert.deepEqual(kamera({ kamera: false }), ['camera']);
  });
});

describe('Gute Blöcke: der Knopf im Beutel-Fenster', () => {
  function gutKnopf(aus) {
    const btn = {
      hidden: false,
      attrs: {},
      setAttribute(k, v) {
        this.attrs[k] = v;
      }
    };
    const document = { getElementById: (id) => (id === 'bi-good' ? btn : null) };
    new Function(
      'document',
      'AUSGEBLENDET',
      'biBagId',
      'biIsBlock',
      'blockNoteOf',
      hebeFunktion('renderBlockGoodButtons') + '\nrenderBlockGoodButtons();'
    )(
      document,
      aus,
      'T-TEST-1-01',
      () => true,
      () => null
    );
    return btn;
  }

  it('verbirgt den Knopf mit der Ansicht', () => {
    assert.equal(gutKnopf({ guteBloecke: true }).hidden, true);
  });

  it('zeigt ihn wieder mit der Ansicht', () => {
    assert.equal(gutKnopf({ guteBloecke: false }).hidden, false);
  });
});

describe('Kalender', () => {
  it('bleibt erreichbar, wo eine Meldung auf einen Termin oder eine Aufgabe zeigt', () => {
    assert.match(APP, /linkType === 'calendar_event' && linkId\) \{[\s\S]{0,120}go\('cal', 'n-cal'\);/);
    assert.match(APP, /linkType === 'task' && linkId\) \{[\s\S]{0,300}go\('cal', 'n-cal'\);/);
  });
});
