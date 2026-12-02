'use strict';
// "Undo the last N scans" takes back the caller's own scans, not everyone's.
//
// DELETE /api/scan-log/last/N removed the newest N rows of the whole scan log.
// With several people scanning at once, an admin undoing their own last two
// moves took back whatever was newest: a colleague's scans, gone without a
// trace. The app's own undo deletes each entry by its id (locUndo) and no
// longer calls this route; what is left of it now reaches only the caller's
// rows. Users and bags are invented.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { routen } = require('./helpers/routen');

const ERIKA = 1;
const MAX = 2;

describe('DELETE /api/scan-log/last/N', () => {
  const ABSCHNITT = {
    name: 'scanzurueck',
    von: 'const scanLastMatch',
    bis: 'const scanIdMatch',
    helfer: ['jsonOk', 'jsonErr', 'safeErr', 'requireAdmin']
  };
  let r;
  before(() => {
    r = routen(ABSCHNITT, {
      benutzer: [
        { id: ERIKA, username: 'erika', role: 'admin' },
        { id: MAX, username: 'max', role: 'user' }
      ]
    });
  });
  after(() => r.schliessen());

  const scan = (bag, wer, minute) =>
    r.db.appendScanEntries(
      r.database,
      [{ time: '2026-12-02T09:' + String(minute).padStart(2, '0') + ':00.000Z', action: 'ADD', bag, to: 'INC' }],
      wer
    )[0];
  const uebrig = () =>
    r.database
      .prepare('SELECT bag FROM scan_log ORDER BY id')
      .all()
      .map((z) => z.bag);
  const ERIKA_ADMIN = { user_id: ERIKA, username: 'erika', role: 'admin' };

  it("takes back the caller's newest scans and leaves a colleague's newer ones", async () => {
    scan('T-0001-01', ERIKA, 1);
    scan('T-0001-02', ERIKA, 2);
    scan('T-0001-03', ERIKA, 3);
    scan('T-0002-01', MAX, 4);
    scan('T-0002-02', MAX, 5);
    const a = await r.anfrage('DELETE', '/api/scan-log/last/2', undefined, ERIKA_ADMIN);
    assert.equal(a.status, 200, JSON.stringify(a.json));
    assert.equal(a.json.deleted, 2);
    assert.deepEqual(uebrig(), ['T-0001-01', 'T-0002-01', 'T-0002-02']);
  });

  it('takes back no more than the caller has', async () => {
    const a = await r.anfrage('DELETE', '/api/scan-log/last/5', undefined, ERIKA_ADMIN);
    assert.equal(a.json.deleted, 1);
    assert.deepEqual(uebrig(), ['T-0002-01', 'T-0002-02']);
  });

  it('stays an admin route', async () => {
    const a = await r.anfrage('DELETE', '/api/scan-log/last/1', undefined, { user_id: MAX, role: 'user' });
    assert.equal(a.status, 403);
    assert.deepEqual(uebrig(), ['T-0002-01', 'T-0002-02']);
  });

  it('without a user it takes back nothing', () => {
    assert.equal(r.db.deleteLastScanEntries(r.database, 3, null), 0);
    assert.deepEqual(uebrig(), ['T-0002-01', 'T-0002-02']);
  });
});
