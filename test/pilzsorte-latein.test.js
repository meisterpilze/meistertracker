'use strict';
// Der lateinische Name einer Pilzsorte (v131): angelegt, geändert, geleert,
// und in der Charge als strainLatin, damit das Beutel-Etikett ihn kennt.
// Die Namen hier sind erfunden.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('../db.js');

describe('Pilzsorte: lateinischer Name', () => {
  let d, p, id;
  before(() => {
    p = path.join(os.tmpdir(), 'mt_latin_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.db');
    d = db.openDb(p);
  });
  after(() => {
    d.close();
    fs.unlinkSync(p);
  });

  const sorte = () => db.listMushroomStrains(d).find((s) => s.id === Number(id));

  it('wird beim Anlegen gespeichert, ohne Leerzeichen am Rand', () => {
    id = db.createMushroomStrain(d, { name: 'Testpilz', kuerzel: 'TST', latin: '  Fungus exemplaris ' });
    assert.equal(sorte().latin, 'Fungus exemplaris');
  });

  it('ist leer, wenn keiner angegeben ist', () => {
    const ohne = db.createMushroomStrain(d, { name: 'Ohnename', kuerzel: 'OHN' });
    assert.equal(db.listMushroomStrains(d).find((s) => s.id === Number(ohne)).latin, '');
  });

  it('lässt sich ändern und leeren; ohne latin bleibt er, wie er ist', () => {
    db.updateMushroomStrain(d, id, { latin: 'Fungus alter' });
    assert.equal(sorte().latin, 'Fungus alter');
    db.updateMushroomStrain(d, id, { description: 'egal' });
    assert.equal(sorte().latin, 'Fungus alter');
    db.updateMushroomStrain(d, id, { latin: '' });
    assert.equal(sorte().latin, '');
  });

  it('steht in der Charge als strainLatin', () => {
    db.updateMushroomStrain(d, id, { latin: 'Fungus exemplaris' });
    const now = new Date().toISOString();
    db.insertBatch(
      d,
      {
        batchId: 'TST-LAT-1',
        species: 'Testpilz',
        strain: 'TST',
        strainId: Number(id),
        qty: 1,
        days: 14,
        substrate: { hardwood: 80, wheatbran: 20, rh: 60, gypsum: false },
        bagKg: 3,
        batchType: 'block',
        created: now,
        due: now,
        bags: ['TST-LAT-1-01']
      },
      [],
      null
    );
    const charge = db.readAll(d).batches.find((b) => b.batchId === 'TST-LAT-1');
    assert.equal(charge.strainLatin, 'Fungus exemplaris');
  });
});
