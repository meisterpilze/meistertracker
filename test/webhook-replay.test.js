'use strict';
// A GitHub webhook delivery deploys once.
//
// The webhook checks GitHub's HMAC over the body, and a signed body stays
// valid: a captured delivery sent again ran a full deploy each time, with a
// pre-update snapshot that pushes a good one out of the rotation. The id in
// X-GitHub-Delivery of every delivery that deployed is now remembered on disk,
// and a repeat is answered without a deploy.
//
// GitHub's own "Redeliver" sends the same id, and it is how a deploy is
// recovered whose first delivery failed. So an id only counts once its deploy
// started (or queued, or the push was not to main); one that stopped before
// the deploy started stays redeliverable, and so does one whose deploy then
// failed, which the deploy record names.
//
// The route and its helpers are cut out of server.js; the deploy runner is a
// stand-in that says what became of each delivery.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const SRC = quelle('server.js');
const GEHEIM = 'test-webhook-secret';

const ausschnitt = (von, bis) => {
  const a = SRC.indexOf(von);
  const b = SRC.indexOf(bis, a);
  return a > 0 && b > a ? SRC.slice(a, b) : null;
};

function laden(DIR, ausgang) {
  const route = ausschnitt('  // -- GitHub Webhook', '  // -- Notifications');
  assert.ok(route, 'the webhook route has moved');
  // Brought in by the fix; on a server.js without it the route runs as it stands.
  const helfer = ausschnitt('// ── Replayed webhook deliveries', '// R-14: deploy-state sentinel I/O') || '';
  const zuge = [];
  const deploys = {
    deliver(info) {
      zuge.push(info);
      return Promise.resolve(ausgang.naechster);
    }
  };
  const handle = new Function(
    'fs',
    'path',
    'crypto',
    'DIR',
    'deploys',
    'setTimeout',
    'readDeployState',
    `
    const WORKTREE_MODE = false;
    const MAX_BODY_SIZE = 5 * 1024 * 1024;
    const WEBHOOK_DELIVERIES_FILE = path.join(DIR, 'data', 'webhook-deliveries.json');
    const log = () => {};
    ${hebeFunktion('jsonOk', SRC)}
    ${hebeFunktion('jsonErr', SRC)}
    ${helfer}
    return function (req, res, url) {
      ${route}
      return false;
    };`
  )(
    fs,
    path,
    crypto,
    DIR,
    deploys,
    (fn) => setImmediate(fn),
    () => ausgang.zustand || null
  );
  return { handle, zuge };
}

function zustellen(handle, { id, ref = 'refs/heads/main', event = 'push' }) {
  const body = Buffer.from(JSON.stringify({ ref, after: 'abc1234', sender: { login: 'max' } }));
  const sig = 'sha256=' + crypto.createHmac('sha256', GEHEIM).update(body).digest('hex');
  const headers = { 'x-hub-signature-256': sig, 'x-github-event': event };
  if (id) headers['x-github-delivery'] = id;
  const req = Object.assign(new EventEmitter(), {
    method: 'POST',
    url: '/api/webhook/github',
    headers,
    destroy() {}
  });
  return new Promise((fertig) => {
    let status = null;
    const res = {
      writeHead(code) {
        status = code;
        return res;
      },
      end(t) {
        // Give the deferred deploy and its bookkeeping a turn to finish.
        setTimeout(() => fertig({ status, json: JSON.parse(t) }), 20);
      }
    };
    handle(req, res, '/api/webhook/github');
    setImmediate(() => {
      req.emit('data', body);
      req.emit('end');
    });
  });
}

describe('GitHub webhook deliveries', () => {
  let DIR, alt;
  before(() => {
    alt = process.env.GITHUB_WEBHOOK_SECRET;
    process.env.GITHUB_WEBHOOK_SECRET = GEHEIM;
    DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mt_webhook_replay_'));
  });
  after(() => {
    if (alt === undefined) delete process.env.GITHUB_WEBHOOK_SECRET;
    else process.env.GITHUB_WEBHOOK_SECRET = alt;
    fs.rmSync(DIR, { recursive: true, force: true });
  });

  it('deploys a replayed delivery only once', async () => {
    const ausgang = { naechster: 'started' };
    const w = laden(DIR, ausgang);
    const a = await zustellen(w.handle, { id: '11111111-aaaa-4bbb-8ccc-000000000001' });
    assert.equal(a.status, 200);
    assert.equal(w.zuge.length, 1);
    const b = await zustellen(w.handle, { id: '11111111-aaaa-4bbb-8ccc-000000000001' });
    assert.equal(b.status, 200);
    assert.equal(b.json.msg, 'duplicate delivery');
    assert.equal(w.zuge.length, 1, 'the replay deployed again');
  });

  it('remembers it across a restart', async () => {
    const w = laden(DIR, { naechster: 'started' });
    const b = await zustellen(w.handle, { id: '11111111-aaaa-4bbb-8ccc-000000000001' });
    assert.equal(b.json.msg, 'duplicate delivery');
    assert.equal(w.zuge.length, 0);
  });

  it('refuses a copy that arrives while the first is still under way', async () => {
    const w = laden(DIR, { naechster: 'started' });
    const [a, b] = await Promise.all([
      zustellen(w.handle, { id: '11111111-aaaa-4bbb-8ccc-000000000002' }),
      zustellen(w.handle, { id: '11111111-aaaa-4bbb-8ccc-000000000002' })
    ]);
    assert.equal(w.zuge.length, 1);
    assert.ok([a.json.msg, b.json.msg].includes('duplicate delivery'));
  });

  it('keeps a delivery whose deploy stopped before it started redeliverable', async () => {
    const ausgang = { naechster: 'stopped' };
    const w = laden(DIR, ausgang);
    await zustellen(w.handle, { id: '11111111-aaaa-4bbb-8ccc-000000000003' });
    assert.equal(w.zuge.length, 1);
    // GitHub's "Redeliver": the same id again, and this time it goes through.
    ausgang.naechster = 'started';
    const b = await zustellen(w.handle, { id: '11111111-aaaa-4bbb-8ccc-000000000003' });
    assert.notEqual(b.json.msg, 'duplicate delivery');
    assert.equal(w.zuge.length, 2);
    // After which it counts.
    await zustellen(w.handle, { id: '11111111-aaaa-4bbb-8ccc-000000000003' });
    assert.equal(w.zuge.length, 2);
  });

  it('lets "Redeliver" through once the deploy it started has failed', async () => {
    // The id was remembered when the chain started. The chain then failed (a
    // preflight that refused, a server that did not come up), and the deploy
    // record names the delivery. A redelivery answered "duplicate" here, so the
    // way the comment above promised to recover a failed deploy did not work.
    const id = '11111111-aaaa-4bbb-8ccc-000000000006';
    const ausgang = { naechster: 'started' };
    const w = laden(DIR, ausgang);
    await zustellen(w.handle, { id });
    assert.equal(w.zuge.length, 1);
    assert.equal(w.zuge[0].delivery, id, 'the runner is not told which delivery it deploys');

    ausgang.zustand = { status: 'failed', step: 'start', delivery: 'another-delivery' };
    assert.equal((await zustellen(w.handle, { id })).json.msg, 'duplicate delivery', 'another delivery failed');

    ausgang.zustand = { status: 'failed', step: 'preflight', delivery: id };
    const b = await zustellen(w.handle, { id });
    assert.notEqual(b.json.msg, 'duplicate delivery');
    assert.equal(w.zuge.length, 2);

    // Under way again, or deployed: a repeat is a repeat.
    ausgang.zustand = { status: 'in_progress', delivery: id };
    assert.equal((await zustellen(w.handle, { id })).json.msg, 'duplicate delivery');
    assert.equal(w.zuge.length, 2);
  });

  it('counts a queued deploy and a push to another branch as handled', async () => {
    const w = laden(DIR, { naechster: 'queued' });
    await zustellen(w.handle, { id: '11111111-aaaa-4bbb-8ccc-000000000004' });
    await zustellen(w.handle, { id: '11111111-aaaa-4bbb-8ccc-000000000004' });
    assert.equal(w.zuge.length, 1);
    const n = await zustellen(w.handle, { id: '11111111-aaaa-4bbb-8ccc-000000000005', ref: 'refs/heads/feature' });
    assert.match(n.json.msg, /ignored ref/);
    const m = await zustellen(w.handle, { id: '11111111-aaaa-4bbb-8ccc-000000000005' });
    assert.equal(m.json.msg, 'duplicate delivery');
    assert.equal(w.zuge.length, 1);
  });

  it('keeps a bounded list on disk', async () => {
    const w = laden(DIR, { naechster: 'started' });
    for (let i = 0; i < 210; i++) {
      await zustellen(w.handle, { id: 'feature-' + i, ref: 'refs/heads/feature' });
    }
    const liste = JSON.parse(fs.readFileSync(path.join(DIR, 'data', 'webhook-deliveries.json'), 'utf8'));
    assert.ok(liste.length <= 200, liste.length + ' ids kept');
    assert.ok(liste.includes('feature-209'));
  });
});
