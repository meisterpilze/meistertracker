'use strict';
// scripts/deploy-lock.js: one update of the checkout at a time, between the
// webhook deploy, update_server.sh and START.bat. The runner had only an
// in-memory flag, so a manual update during a webhook deploy reset and
// reinstalled the checkout under the chain, and one restart killed the other.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const lock = require('../scripts/deploy-lock.js');

const NOW = Date.parse('2026-07-29T18:00:00.000Z');
const BOOTED = NOW - 24 * 3600 * 1000;
const live = () => true;
const dead = () => false;

describe('deploy-lock', () => {
  let dir;
  let file;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-lock-'));
    file = path.join(dir, 'data', 'deploy.lock');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const hold = (l) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(l));
  };

  it('is taken once, and says who holds it to the next one', () => {
    assert.deepEqual(lock.take(file, { pid: 100, owner: 'webhook-deploy', now: NOW, isAlive: live }), { ok: true });
    const r = lock.take(file, { pid: 200, owner: 'update_server.sh', now: NOW, isAlive: live, bootedAt: BOOTED });
    assert.equal(r.ok, false);
    assert.deepEqual(r.holder, { pid: 100, owner: 'webhook-deploy', at: new Date(NOW).toISOString() });
    assert.equal(lock.describe(r.holder), 'webhook-deploy (pid 100, since 2026-07-29T18:00:00.000Z)');
  });

  it('is taken again by the process that holds it', () => {
    lock.take(file, { pid: 100, owner: 'a', now: NOW });
    assert.equal(lock.take(file, { pid: 100, owner: 'a', now: NOW, isAlive: live }).ok, true);
  });

  it('is taken over when its holder is gone, was taken before the last boot, or is too old', () => {
    const at = new Date(NOW - 60 * 1000).toISOString();
    for (const [held, isAlive, bootedAt] of [
      [{ pid: 100, owner: 'START.bat', at }, dead, BOOTED],
      // Process ids start over at boot, and START.bat runs at every boot.
      [{ pid: 100, owner: 'START.bat', at }, live, NOW - 30 * 1000],
      [{ pid: 100, owner: 'START.bat', at: new Date(NOW - lock.MAX_AGE_MS - 1).toISOString() }, live, BOOTED],
      [{ pid: 100, owner: 'START.bat', at: 'garbage' }, live, BOOTED],
      ['not json', live, BOOTED]
    ]) {
      fs.rmSync(file, { force: true });
      hold(held);
      const r = lock.take(file, { pid: 200, owner: 'webhook-deploy', now: NOW, isAlive, bootedAt });
      assert.equal(r.ok, true, JSON.stringify(held));
      assert.equal(lock.read(file).pid, 200);
    }
  });

  it('is released only by its holder', () => {
    lock.take(file, { pid: 100, owner: 'a', now: NOW });
    lock.release(file, 200);
    assert.equal(lock.read(file).pid, 100);
    lock.release(file, 100);
    assert.equal(lock.read(file), null);
    lock.release(file, 100);
  });

  // The shells call it with their own process id, or let it use its parent's.
  describe('from a shell', () => {
    let script;
    beforeEach(() => {
      fs.mkdirSync(path.join(dir, 'scripts'));
      script = path.join(dir, 'scripts', 'deploy-lock.js');
      fs.copyFileSync(path.join(__dirname, '..', 'scripts', 'deploy-lock.js'), script);
    });
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

    it('takes it beside the checkout, says who holds it, and gives it back', () => {
      // This test process is alive, so a lock in its name holds.
      assert.equal(run('take', 'update_server.sh', String(process.pid)).status, 0);
      assert.equal(lock.read(file).owner, 'update_server.sh');
      const r = run('take', 'START.bat', '12345');
      assert.equal(r.status, 1);
      assert.match(r.stdout, /^update_server\.sh \(pid \d+, since /);
      assert.equal(run('release', '12345').status, 0);
      assert.equal(lock.read(file).pid, process.pid, 'released by somebody else');
      assert.equal(run('release', String(process.pid)).status, 0);
      assert.equal(lock.read(file), null);
    });

    it('holds it in the name of the process that ran it, without a pid', () => {
      assert.equal(spawnSync(process.execPath, [script, 'take', 'x']).status, 0);
      assert.equal(lock.read(file).pid, process.pid);
    });

    it('exits 2, not 1, when it cannot work at all', () => {
      fs.writeFileSync(path.join(dir, 'data'), 'a file where the folder should be');
      const r = run('take', 'x', String(process.pid));
      assert.equal(r.status, 2, r.stdout + r.stderr);
    });
  });
});
