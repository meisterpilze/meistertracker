// Offline replay: one stale scan must not cost the others queued with it.
//
// A queued record is a whole POST, often many bags moved at once. The server
// refuses the whole POST with 409 when one MOVE expected a zone the bag has
// since left. The service worker used to drop the record; now it drops only
// that entry and sends the rest again.

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SW = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
const APP = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');

/** Lift a top-level function out of a source file and give it its own scope. */
function lift(src, name, inject) {
  const m = src.match(new RegExp('(async )?function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}', 'm'));
  assert.ok(m, name + ' is gone — if it was renamed, this test needs to follow it');
  const args = Object.keys(inject || {});
  return new Function(...args, m[0] + '\nreturn ' + name + ';')(...args.map((k) => inject[k]));
}

const withoutConflict = lift(SW, '_withoutConflict');

const move = (bag, from, to) => ({ action: 'MOVE', bag, from, to, expected_current_zone: from });

/** A fake server that refuses any POST holding a MOVE of `staleBag`, as server.js does. */
function harness(records, staleBag) {
  const store = new Map(records.map((r) => [r.id, r]));
  const posted = [];
  const messages = [];
  const fakeFetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const bad = body.entries.find((e) => e.bag === staleBag && e.action === 'MOVE');
    if (bad) {
      return {
        ok: false,
        status: 409,
        json: async () => ({
          error: 'zone_mismatch',
          bag: bad.bag,
          current_zone: 'FRUIT',
          expected: bad.expected_current_zone
        })
      };
    }
    posted.push(body.entries.map((e) => e.bag));
    return { ok: true, status: 200, json: async () => ({ ids: [] }) };
  };
  const replay = lift(SW, '_replayQueue', {
    fetch: fakeFetch,
    self: { clients: { matchAll: async () => [{ postMessage: (m) => messages.push(m) }] } },
    notifyClients: () => {},
    _idbPut: async (_s, rec) => store.set(rec.id, JSON.parse(JSON.stringify(rec))),
    _withoutConflict: withoutConflict,
    _tellHeld: () => {},
    _sessionUserId: null,
    STORE_CONTAM: 'pending-contam-reports'
  });
  const run = () =>
    replay(
      'pending-scans',
      async () => [...store.values()].map((r) => JSON.parse(JSON.stringify(r))),
      async (id) => store.delete(id),
      '/api/scan-log'
    );
  return { store, posted, messages, run };
}

describe('offline replay after a conflict', () => {
  it('drops only the stale entry and sends the rest of the batch', async () => {
    const h = harness(
      [
        {
          id: 1,
          body: { entries: [move('B-1', 'INC', 'FRUIT'), move('B-2', 'INC', 'FRUIT'), move('B-3', 'INC', 'FRUIT')] }
        }
      ],
      'B-2'
    );
    await h.run();
    assert.deepEqual(h.posted, [['B-1', 'B-3']], 'the two good moves arrive');
    assert.equal(h.store.size, 0, 'nothing is left queued');
  });

  it('tells the page which bag it was, where the page looks for it', async () => {
    const h = harness(
      [{ id: 1, body: { entries: [move('B-1', 'INC', 'FRUIT'), move('B-2', 'INC', 'FRUIT')] } }],
      'B-2'
    );
    await h.run();
    await new Promise((r) => setImmediate(r));
    assert.equal(h.messages.length, 1);
    assert.equal(h.messages[0].reason, 'zone_mismatch');
    assert.equal(h.messages[0].bag, 'B-2');
    assert.equal(h.messages[0].current_zone, 'FRUIT');
  });

  it('drops a record whose only entry is the stale one', async () => {
    const h = harness([{ id: 1, body: { entries: [move('B-2', 'INC', 'FRUIT')] } }], 'B-2');
    await h.run();
    assert.deepEqual(h.posted, []);
    assert.equal(h.store.size, 0);
  });

  it('keeps going with the next record', async () => {
    const h = harness(
      [
        { id: 1, body: { entries: [move('B-2', 'INC', 'FRUIT')] } },
        { id: 2, body: { entries: [move('B-4', 'INC', 'FRUIT')] } }
      ],
      'B-2'
    );
    await h.run();
    assert.deepEqual(h.posted, [['B-4']]);
  });

  it('a 409 it cannot match drops the record rather than loop', () => {
    const list = [move('B-1', 'INC', 'FRUIT')];
    assert.equal(withoutConflict(list, null), list);
    assert.equal(withoutConflict(list, { bag: 'B-9', expected: 'INC' }).length, 1);
  });
});

describe('the page names the refusal it got', () => {
  it('shows "moved meanwhile" only for a 409', () => {
    const i = APP.indexOf("e.data.type === 'scan-replay-rejected'");
    const block = APP.slice(i, i + 900);
    assert.match(block, /e\.data\.reason === 'zone_mismatch'/);
    assert.match(block, /sw\.scanReplayRejected/);
    assert.match(block, /sw\.contamReplayRejected/);
  });

  for (const lang of ['de', 'en', 'pt']) {
    it(lang + ' has both refusal texts', () => {
      const src = fs.readFileSync(path.join(ROOT, 'lang', lang + '.js'), 'utf8');
      assert.match(src, /'sw\.scanReplayRejected':/);
      assert.match(src, /'sw\.contamReplayRejected':/);
    });
  }
});
