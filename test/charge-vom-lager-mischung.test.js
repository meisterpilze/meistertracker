'use strict';
// Charge anlegen, "ohne Ansatz, vom Lager": bis hierher kannte dieser Weg nur
// Hartholz, Kleie, Feuchte und ein pauschales Prozent Gips. Sojaschalen,
// Calciumcarbonat und Calciumhydroxid ließen sich nicht eintragen und gingen
// nicht vom Lager. Jetzt mischt der Ablauf genau die Menge der Charge als
// eigenen Ansatz, mit allen Zahlen, und zieht die Charge daraus. Alle Zahlen
// und Namen hier sind erfunden.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('../db.js');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const APP = quelle();
const hebe = (name) => hebeFunktion(name, APP);

function tmpDb() {
  const p = path.join(os.tmpdir(), 'mt_vomlager_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.db');
  return { path: p, db: db.openDb(p) };
}
const stock = (d, mat) => d.prepare('SELECT stock_' + mat + ' AS v FROM inventory WHERE id=1').get().v;

describe('der Server mischt für eine Charge mit allen Zutaten', () => {
  let d;
  let p;
  let sorte;
  before(() => {
    ({ db: d, path: p } = tmpDb());
    sorte = db.createMushroomStrain(d, {
      name: 'Testsorte',
      kuerzel: 'TS',
      recBatchType: 'block',
      recSubstrate: 'holzkleie',
      recBagKg: 5,
      recHardwoodPct: 80,
      recWheatbranPct: 20,
      recCornPct: 0,
      recGypsumPct: 1,
      recRhPct: 60,
      recSpawnPct: 5,
      recIncDays: 30
    });
    for (const [mat, v] of [
      ['hardwood', 500],
      ['wheatbran', 100],
      ['gypsum', 20],
      ['soyhull', 100],
      ['calcium', 20]
    ])
      db.setInventoryAbsolute(d, mat, v, 'count', 'Inventur', null);
  });
  after(() => {
    d.close();
    fs.unlinkSync(p);
  });

  it('bucht Sojaschalen und Calciumcarbonat vom Lager und zieht die Charge ganz aus dem Ansatz', () => {
    const a = db.createSubstrateBatch(
      d,
      {
        subId: 'SUB-010199-01',
        recipeStrainId: sorte,
        targetKg: 50,
        mix: { branPct: 10, soyhullPct: 20, gypsumPct: 1, calciumPct: 2, hydroxidePct: 0, moisturePct: 60 }
      },
      null
    );
    assert.ok(a.mix.soyhullKg > 0);
    assert.ok(a.mix.calciumKg > 0);
    assert.equal(stock(d, 'soyhull').toFixed(3), (100 - a.mix.soyhullKg).toFixed(3));
    assert.equal(stock(d, 'calcium').toFixed(3), (20 - a.mix.calciumKg).toFixed(3));
    const c = db.createBagBatchFromSubstrate(
      d,
      { batchId: 'TS-TEST-1', subId: a.subId, strainId: sorte, qty: 10, bagKg: 5 },
      null
    );
    assert.equal(c.drawKg, 50);
    assert.equal(c.remainingKg, 0);
  });
});

describe('der Ablauf im Browser', () => {
  const t = (k, p) => (p ? k + ' ' + JSON.stringify(p) : k);
  const sbZahl = (v) => String(Math.round((+v || 0) * 100) / 100).replace('.', ',');

  it('nennt im Rezept alles, was drin ist', () => {
    const text = new Function('t', 'sbZahl', hebe('wkbRezeptText') + '\nreturn wkbRezeptText;')(t, sbZahl);
    assert.equal(
      text({ hw: 70, wb: 10, corn: 0, soy: 20, gyp: 1, ca: 2, hyd: 0.5, rh: 60 }),
      '70 % sub.pellets · 10 % sub.bran · 20 % sub.soyhull · 1 % sub.gypsum · 2 % sub.calcium · 0,5 % sub.hydroxide · 60 % sub.moisture'
    );
    assert.equal(
      text({ hw: 80, wb: 20, corn: 0, soy: 0, gyp: 0, ca: 0, hyd: 0, rh: 60 }),
      '80 % sub.pellets · 20 % sub.bran · 60 % sub.moisture'
    );
  });

  it('mischt selbst nur mit Soll-Feuchte und nicht für Bestand aus der Inventur', () => {
    const bauen = (strain, frueher) =>
      new Function('wkbStrain', 'anlageFrueher', hebe('wkbMischtSelbst') + '\nreturn wkbMischtSelbst();')(
        () => strain,
        () => frueher
      );
    assert.equal(bauen({ recRhPct: 60 }, false), true);
    assert.equal(bauen({ recRhPct: 60 }, true), false, 'Inventur bucht nichts');
    assert.equal(bauen({ recRhPct: 0 }, false), false, 'ohne Soll-Feuchte rechnet der Server nichts');
    assert.equal(bauen(null, false), false);
  });

  it('meldet, was im Lager fehlt, auch Sojaschalen und Calciumcarbonat', () => {
    const kurz = new Function('t', 'inventory', hebe('wkbShortfalls') + '\nreturn wkbShortfalls;')(t, {
      stock: { hardwood: 100, wheatbran: 100, gypsum: 10, soyhull: 1, calcium: 0 }
    });
    const r = kurz({ pelletsKg: 10, branKg: 2, gypsumKg: 0.2, cornKg: 0, soyhullKg: 5, calciumKg: 0.4 });
    assert.deepEqual(
      r.map((x) => x.label),
      ['sub.soyhull', 'sub.calcium']
    );
    assert.deepEqual(kurz(null), []);
  });

  // wkbMischen gegen Attrappen: was an den Server geht, und dass ein knappes
  // Lager fragt und nach dem Ja mischt.
  function mischen({ antwort, kurz }) {
    const posts = [];
    const fragen = [];
    const WKB = { qty: 10, bagKg: 5 };
    const fn = new Function(
      'WKB',
      'apiPost',
      'askConfirm',
      'toast',
      't',
      'fmtKg',
      'sbGenId',
      'sbTargetKg',
      'refreshSubstrateBatches',
      'wkbRecipe',
      'wkbShortfalls',
      'newScanUuid',
      hebe('wkbMischen') + '\nreturn wkbMischen;'
    )(
      WKB,
      async (url, body) => {
        posts.push({ url, body });
        if (url.endsWith('/preview')) return { hasRecipe: true, mix: { pelletsKg: 1 } };
        return { ok: true, subId: 'SUB-010199-02' };
      },
      async (titel) => {
        fragen.push(titel);
        return antwort;
      },
      () => {},
      t,
      (v) => String(v),
      () => 'SUB-010199-01',
      (a, b) => a * b,
      async () => {},
      () => ({ hw: 70, wb: 10, corn: 0, soy: 20, gyp: 1, ca: 2, hyd: 0, rh: 60, days: 30 }),
      () => (kurz ? [{ label: 'x', need: 2, have: 1 }] : []),
      () => 'uuid-test-1'
    );
    return { fn, posts, fragen };
  }

  it('schickt die ganze Mischung und die Menge der Charge', async () => {
    const { fn, posts, fragen } = mischen({ antwort: true, kurz: false });
    const id = await fn({ id: 7 }, 'TS-1');
    assert.equal(id, 'SUB-010199-02', 'die Kennung, die der Server vergab');
    assert.equal(fragen.length, 0);
    const anlegen = posts.find((x) => x.url === '/api/substrate-batches');
    assert.equal(anlegen.body.recipeStrainId, 7);
    assert.equal(anlegen.body.targetKg, 50);
    assert.equal(anlegen.body.clientUuid, 'uuid-test-1', 'eine Kennung je Anfrage');
    assert.deepEqual(anlegen.body.mix, {
      branPct: 10,
      soyhullPct: 20,
      gypsumPct: 1,
      calciumPct: 2,
      hydroxidePct: 0,
      moisturePct: 60
    });
  });

  it('fragt bei knappem Lager und mischt nach dem Ja', async () => {
    const ja = mischen({ antwort: true, kurz: true });
    assert.equal(await ja.fn({ id: 7 }, 'TS-1'), 'SUB-010199-02');
    assert.deepEqual(ja.fragen, ['sub.shortTitle']);
    const nein = mischen({ antwort: false, kurz: true });
    assert.equal(await nein.fn({ id: 7 }, 'TS-1'), null);
    assert.equal(
      nein.posts.some((x) => x.url === '/api/substrate-batches'),
      false,
      'nach dem Nein wird nichts angelegt'
    );
  });

  it('wkbCreate mischt ohne Ansatz erst und zieht dann aus dem neuen Ansatz', () => {
    const c = hebe('wkbCreate');
    assert.match(c, /if \(!mix && !wkbMischtSelbst\(\)\) return wkbCreateFromShelf\(stamm, angesetzt, inoc, ph\);/);
    assert.match(c, /subId = await wkbMischen\(ms, batchId\);/);
    assert.match(c, /createBatchFromSubstrate\(batchId, subId, ms\.id/);
    assert.doesNotMatch(c, /mix\.subId,/);
  });

  it('zeigt die Felder für Sojaschalen und Kalk, wenn die App selbst mischt', () => {
    const r = hebe('wkbRender');
    for (const id of ['wkb-soy', 'wkb-gyp', 'wkb-ca', 'wkb-hyd']) assert.ok(r.includes("'" + id + "'"), id);
    assert.match(r, /const alle = wkbMischtSelbst\(\);/);
    assert.match(hebe('wkbReadStep'), /for \(const k of \['soy', 'gyp', 'ca', 'hyd'\]\)/);
  });
});
