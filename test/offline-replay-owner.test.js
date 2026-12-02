// Offline queue on a shared phone: what one user scanned offline is not booked
// under the next user who logs in. It waits for its owner instead.
//
// The page stamps `queuedBy` on the two POSTs the service worker queues; the
// server refuses a stamp that is not the session's user (409 other_user); the
// service worker keeps such records and skips them while someone else is in.

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SW = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
const SRV = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const APP = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');

/** Lift a top-level function out of a source file and give it its own scope. */
function lift(src, name, inject) {
  const m = src.match(new RegExp('(async )?function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}', 'm'));
  assert.ok(m, name + ' is gone — if it was renamed, this test needs to follow it');
  const args = Object.keys(inject || {});
  return new Function(...args, m[0] + '\nreturn ' + name + ';')(...args.map((k) => inject[k]));
}

function fakeRes() {
  const r = { status: null, body: null };
  r.writeHead = (s) => (r.status = s);
  r.end = (b) => (r.body = JSON.parse(b));
  return r;
}

describe('server: a queued POST from another user is refused', () => {
  const refuse = lift(SRV, 'refuseOtherUsersQueue');

  it('passes the user who queued it', () => {
    assert.equal(refuse(fakeRes(), { queuedBy: 7 }, 7), false);
  });

  it('passes a post without a stamp (older pages, other clients)', () => {
    assert.equal(refuse(fakeRes(), { entries: [] }, 7), false);
  });

  it('refuses someone else, with 409 other_user, before anything is written', () => {
    const res = fakeRes();
    assert.equal(refuse(res, { queuedBy: 3 }, 7), true);
    assert.equal(res.status, 409);
    assert.equal(res.body.error, 'other_user');
  });

  it('runs first in both queued routes', () => {
    const scan = SRV.slice(SRV.indexOf("req.url === '/api/scan-log'"));
    assert.ok(scan.indexOf('refuseOtherUsersQueue') < scan.indexOf('appendScanEntries'));
    const contam = SRV.slice(SRV.indexOf("req.method === 'POST' && req.url === '/api/contamination-reports'"));
    assert.ok(contam.indexOf('refuseOtherUsersQueue') < contam.indexOf('createContaminationReport'));
  });
});

function harness(records, sessionUserId, serverUserId) {
  const store = new Map(records.map((r) => [r.id, r]));
  const posted = [];
  const messages = [];
  const fakeFetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (body.queuedBy != null && body.queuedBy !== serverUserId) {
      return { ok: false, status: 409, json: async () => ({ error: 'other_user' }) };
    }
    posted.push(body.entries.map((e) => e.bag));
    return { ok: true, status: 200, json: async () => ({ ids: [] }) };
  };
  const self = { clients: { matchAll: async () => [{ postMessage: (m) => messages.push(m) }] } };
  const tellHeld = lift(SW, '_tellHeld', { self, _heldShown: {}, STORE_CONTAM: 'pending-contam-reports' });
  const replay = lift(SW, '_replayQueue', {
    fetch: fakeFetch,
    self,
    notifyClients: () => {},
    _idbPut: async (_s, rec) => store.set(rec.id, rec),
    _withoutConflict: (l) => l,
    _tellHeld: tellHeld,
    _sessionUserId: sessionUserId,
    STORE_CONTAM: 'pending-contam-reports'
  });
  const run = () =>
    replay(
      'pending-scans',
      async () => [...store.values()],
      async (id) => store.delete(id),
      '/api/scan-log'
    );
  return { store, posted, messages, run };
}

const rec = (id, bag, by) => ({ id, body: { entries: [{ action: 'REMOVE', bag }], queuedBy: by } });

describe("service worker: another user's queue waits", () => {
  it("sends its own records and keeps the other user's", async () => {
    const h = harness([rec(1, 'B-1', 3), rec(2, 'B-2', 7)], 7, 7);
    await h.run();
    assert.deepEqual(h.posted, [['B-2']]);
    assert.deepEqual([...h.store.keys()], [1], "user 3's record is still queued");
  });

  it('keeps a record the server refused as other_user (worker not told who is in)', async () => {
    const h = harness([rec(1, 'B-1', 3)], null, 7);
    await h.run();
    assert.equal(h.store.size, 1);
    assert.deepEqual(h.posted, []);
  });

  it('says so once', async () => {
    const h = harness([rec(1, 'B-1', 3), rec(2, 'B-3', 3)], 7, 7);
    await h.run();
    await h.run();
    await new Promise((r) => setImmediate(r));
    const held = h.messages.filter((m) => m.type === 'replay-held');
    assert.equal(held.length, 1);
    assert.equal(held[0].n, 2);
    assert.equal(held[0].queue, 'scan');
  });

  it('the owner logging in again sends them', async () => {
    const h = harness([rec(1, 'B-1', 3)], 3, 3);
    await h.run();
    assert.deepEqual(h.posted, [['B-1']]);
    assert.equal(h.store.size, 0);
  });
});

describe('service worker: undoing one queued scan keeps the stamp', () => {
  // dropQueuedScan rewrote a record it took one entry out of as { entries },
  // without queuedBy. The rest of user 3's record then counted as unstamped
  // and was booked under whoever was logged in when the phone reconnected.
  function drop(records) {
    const store = new Map(records.map((r) => [r.id, r]));
    const run = lift(SW, 'dropQueuedScan', {
      getPendingScans: async () => [...store.values()],
      deletePendingScan: async (id) => store.delete(id),
      _idbPut: async (_s, rec) => store.set(rec.id, rec),
      STORE_SCANS: 'pending-scans',
      notifyClients: () => {}
    });
    return { store, run };
  }
  const twoScans = (by) => ({
    id: 1,
    queuedAt: '2026-12-02T09:00:00.000Z',
    body: {
      queuedBy: by,
      entries: [
        { action: 'REMOVE', bag: 'B-1', client_uuid: 'scan-u1' },
        { action: 'REMOVE', bag: 'B-2', client_uuid: 'scan-u2' }
      ]
    }
  });

  it('keeps queuedBy on the rest of the record', async () => {
    const h = drop([twoScans(3)]);
    await h.run('scan-u1');
    const rec = h.store.get(1);
    assert.equal(rec.body.queuedBy, 3);
    assert.deepEqual(
      rec.body.entries.map((e) => e.bag),
      ['B-2']
    );
    assert.equal(rec.queuedAt, '2026-12-02T09:00:00.000Z');
  });

  it('and so the rest still waits for its owner', async () => {
    const h = drop([twoScans(3)]);
    await h.run('scan-u1');
    const r = harness([h.store.get(1)], 7, 7);
    await r.run();
    assert.deepEqual(r.posted, [], "user 3's scan is not sent under user 7");
    assert.equal(r.store.size, 1);
  });

  it('drops the record when its last entry goes', async () => {
    const h = drop([twoScans(3)]);
    await h.run('scan-u1');
    await h.run('scan-u2');
    assert.equal(h.store.size, 0);
  });
});

describe('page: stamps and announces the user', () => {
  it('stamps queuedBy on scan-log and contamination-report posts', () => {
    const call = APP.slice(APP.indexOf('function _apiCall('), APP.indexOf('function apiPost('));
    assert.match(call, /queuedBy: currentUser\.userId/);
    assert.match(call, /'\/api\/scan-log'/);
    assert.match(call, /'\/api\/contamination-reports'/);
  });

  it('tells the service worker who logged in', () => {
    const load = APP.slice(APP.indexOf('async function loadCurrentUser('));
    assert.match(load.slice(0, 1200), /type: 'session-user', userId: currentUser\.userId/);
  });

  for (const lang of ['de', 'en', 'pt']) {
    it(lang + ' has both waiting texts', () => {
      const src = fs.readFileSync(path.join(ROOT, 'lang', lang + '.js'), 'utf8');
      assert.match(src, /'sw\.scanReplayHeld':/);
      assert.match(src, /'sw\.contamReplayHeld':/);
    });
  }
});
