'use strict';
// A move the server already stored is not reported as refused.
//
// The phone sends every scan with a client_uuid, and the server stores an entry
// it already has only once. But the zone check (I-12) ran first: when the
// server had stored a MOVE and the phone never got the answer, the retry after
// 3 s or the offline queue sent the same MOVE again, found the bag already at
// its new place, and answered 409 zone_mismatch. The phone took the move out
// and said it had not happened, while the server had it.
//
// An entry whose client_uuid is stored skips the check and gets its stored id
// back. Bags and ids are invented.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { routen } = require('./helpers/routen');

describe('POST /api/scan-log: a move that is already stored', () => {
  const ABSCHNITT = {
    name: 'scanrouten',
    von: '// -- Scan Log --',
    bis: 'const scanLastMatch',
    helfer: [
      'jsonOk',
      'jsonErr',
      'safeErr',
      'refuseOtherUsersQueue',
      'validateScanEntries',
      'checkAuth',
      'getSessionToken'
    ],
    konstanten: ['SCAN_ACTIONS', 'ID_CHARSET_RE']
  };
  let r, kopf;
  before(() => {
    r = routen(ABSCHNITT, { benutzer: [{ id: 1, username: 'erika' }] });
    // checkAuth reads the session cookie; the prefixed name is the one it
    // takes on either transport.
    kopf = { cookie: '__Host-session=' + r.db.createSession(r.database, 1) };
  });
  after(() => r.schliessen());

  const senden = (entries) => r.anfrage('POST', '/api/scan-log', { entries }, undefined, kopf);
  const eintrag = (action, from, to, uuid) => ({
    time: '2026-12-02T09:00:00.000Z',
    action,
    batch: 'T-0001',
    bag: 'T-0001-01',
    from,
    to,
    client_uuid: uuid,
    ...(action === 'MOVE' ? { expected_current_zone: from } : {})
  });
  const zeilen = (uuid) => r.database.prepare('SELECT COUNT(*) AS n FROM scan_log WHERE client_uuid=?').get(uuid).n;

  it('answers the retry of a stored move as saved, with the stored id', async () => {
    assert.equal((await senden([eintrag('ADD', null, 'INC', 'scan-a1')])).status, 200);
    const erst = await senden([eintrag('MOVE', 'INC', 'FRUIT', 'scan-a2')]);
    assert.equal(erst.status, 200, JSON.stringify(erst.json));
    // The answer never reached the phone; it sends the same entry again.
    const nochmal = await senden([eintrag('MOVE', 'INC', 'FRUIT', 'scan-a2')]);
    assert.equal(nochmal.status, 200, JSON.stringify(nochmal.json));
    assert.deepEqual(nochmal.json.ids, erst.json.ids);
    assert.equal(zeilen('scan-a2'), 1, 'stored once');
  });

  it('still refuses a new move made on a stale view', async () => {
    const alt = await senden([eintrag('MOVE', 'INC', 'FRUIT', 'scan-a3')]);
    assert.equal(alt.status, 409);
    assert.equal(alt.json.error, 'zone_mismatch');
    assert.equal(zeilen('scan-a3'), 0);
  });

  it('checks the new entries of a post that also repeats a stored one', async () => {
    const res = await senden([eintrag('MOVE', 'INC', 'FRUIT', 'scan-a2'), eintrag('MOVE', 'INC', 'FRUIT', 'scan-a4')]);
    assert.equal(res.status, 409);
    assert.equal(zeilen('scan-a4'), 0);
  });
});
