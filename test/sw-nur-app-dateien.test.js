'use strict';
// Was der Service Worker in seinen Zwischenspeicher legt.
//
// Ausserhalb von /api/ legte er jede erfolgreiche GET-Antwort des eigenen
// Ursprungs ab und lieferte beim naechsten Mal zuerst die abgelegte Kopie. Das
// traf mehr als die App: die Zustimmungsseite von OAuth und Kalenderdateien
// (.ics), die jemand unter /caldav/ im Browser oeffnete. Sie ueberlebten das
// Abmelden und kamen weiter aus dem Speicher, ohne dass eine Anfrage beim
// Server ankam.
//
// Jetzt geht nur noch eine feste Liste durch den Worker: die Huelle der App,
// /lib/ (Bibliotheken und Schriften), /lang/, die Symbole und das Manifest.
// Alles andere fasst er nicht an; der Browser holt es aus dem Netz.
//
// Der Test laesst sw.js als Ganzes gegen Attrappen laufen und schaut, welche
// Anfragen der Worker beantwortet und was er ablegt.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeKonstante } = require('./helpers/quelle');

const SW = quelle('sw.js');

function worker() {
  const hoerer = {};
  const abgelegt = [];
  const cache = {
    put: async (req) => abgelegt.push(new URL(typeof req === 'string' ? req : req.url, 'https://example.com').pathname),
    match: async () => undefined
  };
  const caches = {
    open: async () => cache,
    match: async () => undefined,
    keys: async () => [],
    delete: async () => true
  };
  const fetch = async () => ({
    ok: true,
    redirected: false,
    status: 200,
    headers: { get: () => null },
    clone() {
      return this;
    }
  });
  const self = {
    location: { port: '' },
    navigator: { onLine: true },
    addEventListener: (typ, fn) => (hoerer[typ] = fn),
    skipWaiting() {},
    clients: { matchAll: async () => [], get: async () => null, claim() {} }
  };
  new Function('self', 'caches', 'fetch', 'indexedDB', 'AbortSignal', 'setTimeout', SW)(
    self,
    caches,
    fetch,
    {},
    { timeout: () => undefined },
    () => 0
  );
  // Eine Anfrage an den Worker: ob er sie beantwortet, und was er dabei ablegt.
  async function hole(pfad, method = 'GET') {
    let antwort = null;
    hoerer.fetch({
      request: { url: 'https://example.com' + pfad, method },
      clientId: '',
      respondWith: (p) => (antwort = p)
    });
    if (antwort) await antwort;
    await new Promise((r) => setImmediate(r));
    return { beantwortet: antwort !== null, abgelegt: abgelegt.splice(0) };
  }
  return { hole };
}

describe('Service Worker: nur die Dateien der App gehen durch den Zwischenspeicher', () => {
  it('fasst die Zustimmungsseite von OAuth, Kalenderdateien und andere Seiten nicht an', async () => {
    const w = worker();
    for (const pfad of [
      '/oauth/authorize?client_id=x&redirect_uri=https%3A%2F%2Fexample.com%2Fcb',
      '/caldav/erika/calendar/beispiel.ics',
      '/caldav/',
      '/.well-known/oauth-authorization-server',
      '/mcp',
      '/login.html',
      '/login.html?redirect=%2F',
      '/login.js',
      '/irgendwas-neues'
    ]) {
      const r = await w.hole(pfad);
      assert.equal(r.beantwortet, false, pfad + ' ging durch den Worker');
      assert.deepEqual(r.abgelegt, [], pfad + ' wurde abgelegt');
    }
  });

  it('nimmt ein Formular, das abgeschickt wird, nicht in die Hand', async () => {
    const r = await worker().hole('/oauth/authorize', 'POST');
    assert.equal(r.beantwortet, false);
  });

  it('legt die Huelle, die Bibliotheken, die Schriften, Sprachen und Symbole weiter ab', async () => {
    const w = worker();
    for (const pfad of [
      '/',
      '/index.html',
      '/app.js',
      '/styles.css',
      '/lang/de.js?v=2',
      '/lang/pt.js?v=2',
      '/lib/chart.min.js',
      '/lib/fredoka-latin-700-normal.woff2',
      '/manifest.json',
      '/icon-192.png',
      '/icon-512.png',
      '/favicon.ico'
    ]) {
      const r = await w.hole(pfad);
      assert.equal(r.beantwortet, true, pfad + ' ging am Worker vorbei');
      assert.deepEqual(r.abgelegt, [pfad.split('?')[0]], pfad);
    }
  });

  it('beantwortet alles, was er bei der Installation ablegt', async () => {
    // Sonst laege es im Speicher und kaeme offline doch nicht heraus.
    const ASSETS = new Function(hebeKonstante('ASSETS', SW) + '\nreturn ASSETS;')();
    const w = worker();
    for (const pfad of ASSETS) assert.equal((await w.hole(pfad)).beantwortet, true, pfad);
  });
});
