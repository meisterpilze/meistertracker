'use strict';
// netzZuerst() in sw.js: was die Seite bekommt, wenn das Netz langsam ist.
//
// Die Zeitgrenze von drei Sekunden war früher ein Abbruch. Lag dann nichts im
// Zwischenspeicher, bekam die Seite einen Netzfehler statt der Datei, die kurz
// danach gekommen wäre. Bei der Sprachdatei hieß das: die ganze App mit rohen
// Schlüsseln. Geprüft wird hier mit Attrappen für fetch, caches und die Uhr.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle } = require('./helpers/quelle');

const SW = quelle('sw.js');
const m = SW.match(/\nfunction netzZuerst\(e\) \{[\s\S]*?\n\}\n/);
assert.ok(m, 'netzZuerst() steht nicht mehr so in sw.js — der Test muss mitgeführt werden');

const FEHLER = { fehler: true };
function baue({ netz, speicher }) {
  const gefragt = [];
  const caches = {
    match: async (req, opts) => {
      gefragt.push(opts);
      const schluessel = opts && opts.ignoreSearch ? req.url.split('?')[0] : req.url;
      return speicher[schluessel];
    },
    open: async () => ({ put: async () => {} })
  };
  // Die Uhr läuft sofort ab: jede Antwort des Netzes kommt "zu spät".
  const setTimeout = (fn) => {
    fn();
    return 0;
  };
  const Response = { error: () => FEHLER };
  const f = new Function(
    'fetch',
    'caches',
    'setTimeout',
    'clearTimeout',
    'Response',
    'CACHE',
    'scheduleReplay',
    m[0] + '\nreturn netzZuerst;'
  )(netz, caches, setTimeout, () => {}, Response, 'test', () => {});
  return { netzZuerst: f, gefragt };
}
const antwort = (name) => ({ ok: true, redirected: false, name, clone: () => ({}) });
const spaet = (wert, ms = 20) => () => new Promise((ok) => global.setTimeout(() => ok(wert), ms));

describe('Service Worker: Netz zuerst, ohne Netzfehler aus Ungeduld', () => {
  it('wartet auf das Netz, wenn der Speicher leer ist', async () => {
    const { netzZuerst } = baue({ netz: spaet(antwort('netz')), speicher: {} });
    const res = await netzZuerst({ request: { url: 'http://x/lang/de.js?v=2' } });
    assert.equal(res.name, 'netz');
  });

  it('nimmt die vorgeladene Sprachdatei, auch wenn die Anfrage ?v=2 trägt', async () => {
    const { netzZuerst, gefragt } = baue({
      netz: spaet(antwort('netz')),
      speicher: { 'http://x/lang/de.js': antwort('speicher') }
    });
    const res = await netzZuerst({ request: { url: 'http://x/lang/de.js?v=2' } });
    assert.equal(res.name, 'speicher');
    assert.ok(gefragt.every((o) => o && o.ignoreSearch === true));
  });

  it('liefert einen Netzfehler erst, wenn Netz und Speicher beide nichts haben', async () => {
    const { netzZuerst } = baue({ netz: () => Promise.reject(new Error('offline')), speicher: {} });
    const res = await netzZuerst({ request: { url: 'http://x/app.js' } });
    assert.equal(res, FEHLER);
  });

  it('greift offline auf den Speicher zurück', async () => {
    const { netzZuerst } = baue({
      netz: () => Promise.reject(new Error('offline')),
      speicher: { 'http://x/app.js': antwort('speicher') }
    });
    const res = await netzZuerst({ request: { url: 'http://x/app.js' } });
    assert.equal(res.name, 'speicher');
  });
});
