'use strict';
// Ein neuer Substrat-Ansatz: er bekommt eine freie Kennung, auch wenn das
// Telefon eine schon vergebene vorschlägt, er lässt sich benennen, und der
// Dialog zeigt zuerst nur, was man zum Mischen braucht.
//
// Bis hierher endete ein Ansatz mit einer vergebenen Kennung in "UNIQUE
// constraint failed" — nachdem die Frage nach dem knappen Lager schon mit Ja
// beantwortet war. Es sah aus, als verweigere das Lager den Ansatz. Alle Zahlen
// und Namen hier sind erfunden.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('../db.js');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const APP = quelle();
const SERVER = quelle('server.js');
const DE = quelle('lang/de.js');
const EN = quelle('lang/en.js');
const hebe = (name) => hebeFunktion(name, APP);

function tmpDb() {
  const p = path.join(os.tmpdir(), 'mt_subname_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.db');
  return { path: p, db: db.openDb(p) };
}
const sub = (d, id) => db.listSubstrateBatches(d).find((s) => s.subId === id);
const stock = (d, mat) => d.prepare('SELECT stock_' + mat + ' AS v FROM inventory WHERE id=1').get().v;

describe('ein neuer Ansatz in der Datenbank', () => {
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
  });
  after(() => {
    d.close();
    fs.unlinkSync(p);
  });

  it('nimmt die nächste freie Nummer, wenn die vorgeschlagene vergeben ist', () => {
    const a = db.createSubstrateBatch(d, { subId: 'SUB-010199-01', recipeStrainId: sorte, targetKg: 20 }, null);
    assert.equal(a.subId, 'SUB-010199-01');
    const b = db.createSubstrateBatch(d, { subId: 'SUB-010199-01', recipeStrainId: sorte, targetKg: 20 }, null);
    assert.equal(b.subId, 'SUB-010199-02');
    db.createSubstrateBatch(d, { subId: 'SUB-010199-03', recipeStrainId: sorte, targetKg: 20 }, null);
    const c = db.createSubstrateBatch(d, { subId: 'SUB-010199-02', recipeStrainId: sorte, targetKg: 20 }, null);
    assert.equal(c.subId, 'SUB-010199-04');
    assert.ok(sub(d, 'SUB-010199-04'));
  });

  it('bucht das Lager auf die Kennung, die der Ansatz wirklich bekam', () => {
    const r = db.createSubstrateBatch(d, { subId: 'SUB-010199-01', recipeStrainId: sorte, targetKg: 20 }, null);
    const refs = d
      .prepare("SELECT DISTINCT ref FROM inventory_log WHERE type='mix' AND ref LIKE 'SUB-010199-%'")
      .all()
      .map((x) => x.ref);
    assert.ok(refs.includes(r.subId));
  });

  it('legt einen Ansatz auch an, wenn das Lager nicht reicht', () => {
    db.setInventoryAbsolute(d, 'hardwood', 1, 'count', 'Inventur', null);
    const r = db.createSubstrateBatch(d, { subId: 'SUB-020199-01', recipeStrainId: sorte, targetKg: 200 }, null);
    assert.equal(sub(d, r.subId).targetKg, 200);
    assert.equal(stock(d, 'hardwood'), 0);
  });

  it('trägt den getippten Namen, sonst den der Mischung', () => {
    const benannt = db.createSubstrateBatch(
      d,
      { subId: 'SUB-030199-01', recipeStrainId: sorte, targetKg: 20, name: '  Versuch   Kleie  ' },
      null
    );
    assert.equal(benannt.label, 'Versuch Kleie');
    assert.equal(sub(d, benannt.subId).recipeLabel, 'Versuch Kleie');
    const ohne = db.createSubstrateBatch(
      d,
      { subId: 'SUB-030199-02', recipeStrainId: sorte, targetKg: 20, name: ' ' },
      null
    );
    assert.notEqual(sub(d, ohne.subId).recipeLabel, '');
    assert.equal(sub(d, ohne.subId).recipeLabel, ohne.label);
  });

  it('kürzt einen überlangen Namen, statt ihn abzulehnen', () => {
    const r = db.createSubstrateBatch(
      d,
      { subId: 'SUB-040199-01', recipeStrainId: sorte, targetKg: 20, name: 'x'.repeat(100) },
      null
    );
    assert.equal(sub(d, r.subId).recipeLabel.length, 60);
  });
});

describe('der Weg vom Telefon zum Server', () => {
  it('nimmt den Namen an und gibt Kennung und Namen zurück', () => {
    const route = SERVER.slice(SERVER.indexOf("req.url === '/api/substrate-batches')"));
    const block = route.slice(0, route.indexOf('return;\n  }'));
    assert.match(block, /name: 'string'/);
    assert.match(block, /subId: r\.subId, label: r\.label/);
  });

  it('schickt den Namen mit und nennt danach, wie der Ansatz wirklich heißt', () => {
    const submit = hebe('wkmSubmit');
    assert.match(submit, /name: name \|\| undefined/);
    assert.match(submit, /if \(r\.label\) label = r\.label;/);
    assert.match(submit, /subId: r\.subId \|\| subId/);
  });

  it('fragt bei knappem Lager und legt nach dem Ja an', () => {
    const create = hebe('wkmCreate');
    assert.match(create, /sbConfirmMix\(subId, menge, label, kurz\.length > 0, \(\) =>\s+wkmSubmit\(/);
  });

  it('speichert die Mischung von der Quittung unter dem Namen des Ansatzes', () => {
    assert.match(hebe('wkmSaveDone'), /sbSaveMixRecipe\(d\.name \|\| '', neu\)/);
  });
});

describe('der Dialog', () => {
  const t = (k) => k;
  const sbZahl = (v) => String(Math.round((+v || 0) * 100) / 100).replace('.', ',');

  it('fasst die Mischung zugeklappt in eine Zeile', () => {
    const text = new Function('t', 'sbZahl', hebe('wkmBlendSumText') + '\nreturn wkmBlendSumText;')(t, sbZahl);
    assert.equal(
      text({ branPct: 20, soyhullPct: 0, gypsumPct: 1, calciumPct: 0, hydroxidePct: 0, moisturePct: 60 }),
      '80 % sub.pellets · 20 % sub.bran · 1 % sub.gypsum · 60 % sub.moisture'
    );
    assert.equal(
      text({ branPct: 10, soyhullPct: 30, gypsumPct: 1, calciumPct: 2, hydroxidePct: 0.5, moisturePct: 58.5 }),
      '60 % sub.pellets · 10 % sub.bran · 30 % sub.soyhull · 1 % sub.gypsum · 2 % sub.calcium · 0,5 % sub.hydroxide · 58,5 % sub.moisture'
    );
  });

  it('zeigt die Felder der Mischung erst aufgeklappt, und offen, solange eine Zahl abweicht', () => {
    const render = hebe('wkmRender');
    assert.match(render, /const offen = WKM\.offen \|\| wkmMixAdjusted\(\);/);
    assert.match(render, /data-wkm="blendopen"/);
    assert.match(render, /data-wkm="blendclose"/);
  });

  it('hat ein Namensfeld für jeden, nicht nur für Admins', () => {
    const render = hebe('wkmRender');
    const i = render.indexOf('id="wkm-name"');
    assert.ok(i > 0);
    assert.doesNotMatch(render.slice(i - 300, i), /wkmDarfSichern/);
  });

  it('klappt Sterilisieren, pH und Notiz zusammen und bei einem Fehler darin auf', () => {
    const render = hebe('wkmRender');
    const i = render.indexOf('<details class="wkm-mehr"');
    assert.ok(i > 0);
    for (const id of ['wkm-steri', 'wkm-ph', 'wkm-notes']) assert.ok(render.indexOf(id, i) > i, id);
    assert.match(hebe('wkmCreate'), /mehrAuf\(\);\n\s+wkmRenderOut\(\);/);
  });

  it('hat jeden neuen Text in beiden Sprachen', () => {
    for (const k of ['sub.blendEdit', 'sub.blendDone', 'sub.nameLabel', 'sub.nameAuto', 'sub.moreFields']) {
      assert.ok(DE.includes("'" + k + "':"), 'de ' + k);
      assert.ok(EN.includes("'" + k + "':"), 'en ' + k);
    }
  });
});
