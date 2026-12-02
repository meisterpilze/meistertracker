'use strict';
// Eine Charge umbenennen, über deren Beutel eine Meldung nur mit Beutel läuft.
//
// Eine Kontaminationsmeldung, die nur den Beutel nennt, steht mit batch_id NULL
// in contamination_reports, und ihr Umzug in die Kontamination und das REMOVE
// stehen mit batch NULL im Scan-Log. Seit #872 benennt renameBatch Beutel nur
// dort um, wo die Zeile die Charge nennt. Die Meldung blieb am alten Beutel
// hängen, und der umbenannte Beutel hatte sein REMOVE verloren: er stand wieder
// im Bestand, obwohl er weggeworfen war.
//
// Chargen, Beutel und Namen sind ausgedacht.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { kontaminationsrouten } = require('./helpers/kontaminationsrouten');

const ALT = 'TZ-010126-01';
const NEU = 'TZ-010126-09';

describe('Charge umbenennen: Meldungen nur mit Beutel gehen mit', () => {
  let r;
  beforeEach(() => {
    r = kontaminationsrouten({ benutzer: [{ id: 7, username: 'erika' }] });
    const jetzt = new Date();
    for (const id of [ALT, ALT + '-2']) {
      const bags = [1, 2].map((n) => ({ id: id + '-' + n, bagKg: 1 }));
      r.db.insertBatch(
        r.database,
        {
          batchId: id,
          species: 'Testart Alpha',
          qty: 2,
          days: 14,
          bagKg: 1,
          batchType: 'block',
          created: jetzt.toISOString(),
          due: new Date(jetzt.getTime() + 14 * 864e5).toISOString(),
          bags
        },
        [],
        null
      );
      r.db.appendScanEntries(
        r.database,
        bags.map((b) => ({ time: jetzt.toISOString(), action: 'ADD', batch: id, bag: b.id, from: null, to: 'INC' }))
      );
    }
  });
  afterEach(() => r.schliessen());

  const melden = (bag) =>
    r.anfrage('POST', '/api/contamination-reports', { severity: 'minor', auto_move: true, bag_id: bag });

  it('die Meldung und ihr Ausbuchen tragen danach die neue Beutelkennung', async () => {
    const a = await melden(ALT + '-1');
    assert.equal(a.status, 200);
    assert.equal(a.json.bookedOutCount, 1);
    assert.equal(
      r.database.prepare('SELECT batch_id FROM contamination_reports').get().batch_id,
      null,
      'so steht eine Meldung nur über den Beutel da'
    );
    r.db.renameBatch(r.database, ALT, NEU, 'erika');
    assert.equal(r.database.prepare('SELECT bag_id FROM contamination_reports').get().bag_id, NEU + '-1');
    assert.deepEqual(
      r.database
        .prepare("SELECT action FROM scan_log WHERE bag = ? AND action <> 'ADD' ORDER BY id")
        .all(NEU + '-1')
        .map((x) => x.action),
      ['MOVE', 'REMOVE']
    );
    assert.equal(
      r.database.prepare('SELECT COUNT(*) AS n FROM scan_log WHERE bag LIKE ?').get(ALT + '-_').n,
      0,
      'kein Eintrag mehr unter der alten Kennung'
    );
    assert.deepEqual(r.db.batchStockBags(r.database, NEU), [NEU + '-2'], 'der weggeworfene steht nicht wieder da');
  });

  it('die Meldung über einen Beutel einer Charge mit längerer Kennung bleibt', async () => {
    await melden(ALT + '-2-1');
    r.db.renameBatch(r.database, ALT, NEU, 'erika');
    assert.equal(r.database.prepare('SELECT bag_id FROM contamination_reports').get().bag_id, ALT + '-2-1');
    assert.equal(
      r.database.prepare("SELECT COUNT(*) AS n FROM scan_log WHERE bag = ? AND action = 'REMOVE'").get(ALT + '-2-1').n,
      1
    );
  });
});
