'use strict';
// Nachbesserungen nach der Durchsicht vom 30.11.: eine Anfrage legt nur einen
// Ansatz an, ein zweiter Versuch einer Charge mischt nicht noch einmal, Pellets
// sind immer der Rest, das MCP-Werkzeug folgt dem Recht Mischungen, und das
// Hervorheben einer Charge trifft die sichtbare Zeile. Alle Namen und Zahlen
// sind erfunden.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('../db.js');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const APP = quelle();
const MCP = quelle('mcp-server.js');
const hebe = (name) => hebeFunktion(name, APP);

function tmpDb() {
  const p = path.join(os.tmpdir(), 'mt_nachb_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.db');
  return { path: p, db: db.openDb(p) };
}

describe('eine Anfrage, ein Ansatz', () => {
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
    db.setInventoryAbsolute(d, 'hardwood', 500, 'count', 'Inventur', null);
  });
  after(() => {
    d.close();
    fs.unlinkSync(p);
  });

  it('legt bei derselben clientUuid keinen zweiten an und bucht nicht noch einmal', () => {
    const body = { subId: 'SUB-050199-01', recipeStrainId: sorte, targetKg: 20, clientUuid: 'uuid-beispiel-1' };
    const a = db.createSubstrateBatch(d, body, null);
    const nachEins = d.prepare('SELECT stock_hardwood v FROM inventory WHERE id=1').get().v;
    const b = db.createSubstrateBatch(d, body, null);
    assert.equal(b.subId, a.subId);
    assert.equal(b.replay, true);
    assert.equal(d.prepare("SELECT COUNT(*) n FROM substrate_batches WHERE sub_id LIKE 'SUB-050199-%'").get().n, 1);
    assert.equal(d.prepare('SELECT stock_hardwood v FROM inventory WHERE id=1').get().v, nachEins);
  });

  it('ohne clientUuid wie bisher: die nächste freie Nummer', () => {
    const b = db.createSubstrateBatch(d, { subId: 'SUB-050199-01', recipeStrainId: sorte, targetKg: 20 }, null);
    assert.equal(b.subId, 'SUB-050199-02');
  });
});

describe('der Ablauf im Browser', () => {
  it('zieht beim zweiten Versuch aus dem schon gemischten Ansatz', () => {
    const c = hebe('wkbCreate');
    assert.match(
      c,
      /const schon = WKB\.gemischt \? wkOpenMixes\(\)\.find\(\(x\) => x\.subId === WKB\.gemischt\) : null;/
    );
    assert.ok(c.indexOf('if (schon) subId = schon.subId;') < c.indexOf('await wkbMischen('));
    assert.match(c, /WKB\.gemischt = subId;/);
    assert.match(hebe('wkbOpen'), /WKB\.gemischt = '';/);
  });

  it('zeigt Pellets nur an, wenn die App selbst mischt', () => {
    assert.match(hebe('wkbRender'), /feld\('wkb-hw', t\('sub\.pellets'\) \+ ' %', r\.hw, 'decimal', alle\)/);
  });

  it('der Misch-Dialog öffnet mit der Standardmischung', () => {
    assert.match(hebe('wkmOpen'), /WKM\.recipeId = sbStandardRecipe\(\) \? sbStandardRecipe\(\)\.id : null;/);
    const std = new Function('_sbRecipes', hebe('sbStandardRecipe') + '\nreturn sbStandardRecipe();');
    assert.equal(std([{ id: 4 }, { id: 1 }]).id, 4);
    assert.equal(std([]), null);
  });

  it('schickt je bestätigtem Ansatz eine eigene Kennung mit', () => {
    assert.match(hebe('wkmCreate'), /const clientUuid = newScanUuid\(\);/);
    assert.match(hebe('wkmSubmit'), /clientUuid,\n\s+notes:/);
  });

  it('speichert von der Quittung unter dem Verhältnis, wenn der Name vergeben ist', () => {
    assert.match(hebe('wkmSaveDone'), /if \(\(!r \|\| r\.error\) && d\.name\) r = await sbSaveMixRecipe\('', neu\);/);
  });

  it('nennt in der Rückfrage keine Kennung mehr, die der Server noch ändern kann', () => {
    for (const f of ['lang/de.js', 'lang/en.js', 'lang/pt.js']) {
      const zeile = quelle(f).match(/'sub\.confirmMsg': '[^\n]*/)[0];
      assert.doesNotMatch(zeile, /\{id\}/, f);
    }
  });

  it('hebt die sichtbare Zeile hervor, wenn dieselbe Charge auf zwei Seiten steht', () => {
    const versteckt = { offsetParent: null, name: 'chargen' };
    const sichtbar = { offsetParent: {}, name: 'labor' };
    const finden = new Function('document', hebe('sichtbarFinden') + '\nreturn sichtbarFinden;')({
      querySelectorAll: () => [versteckt, sichtbar]
    });
    assert.equal(finden('[data-find="batch:x"]').name, 'labor');
    assert.match(hebe('goToBatch'), /sichtbarFinden\(sel\) \|\| document\.querySelector\(sel\)/);
  });
});

describe('MCP', () => {
  it('manage_recipes folgt dem Recht Mischungen, nicht nur der Admin-Rolle', () => {
    const i = MCP.indexOf("'manage_recipes',");
    const block = MCP.slice(i, i + 2500);
    assert.match(block, /const adminErr = requireMixRole\(\);/);
    assert.match(MCP, /return db\.mayMix\(u\) \? null : errResult\(/);
  });
});
