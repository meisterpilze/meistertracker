'use strict';
// scripts/deploy-watch.js, the webhook deploy's restart: pm2 restart, then a
// wait for the new server's boot marker, and the running commit back when it
// does not come. The chain used to write "success" and restart with no look
// at what came up, so a commit that threw during start-up left pm2 restarting
// a dead server under a success record, and the webhook that could bring the
// fix lived in that server.
//
// watch() is driven here with stand-ins for the commands, the marker and the
// clock. The whole hand-over, chain included, is run at the end with stand-ins
// for git, npm and pm2 on PATH.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { watch, readJob, takeOverLock, releaseLock } = require('../scripts/deploy-watch.js');
const deployChain = require('../scripts/deploy-chain.js');

const SHA = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
const ROLLBACK = '0123456789abcdef0123456789abcdef01234567';
const STARTED = '2026-07-29T18:00:00.000Z';
const SNAPSHOT = 'meistertracker_20260729_200000.db';
const ATTEMPT = { sha: SHA, started: STARTED, snapshot: SNAPSHOT };
const isWin = process.platform === 'win32';

const JOB = {
  dir: '/srv/mt',
  stateFile: '/srv/mt/data/deploy-state.json',
  bootFile: '/srv/mt/data/booted.json',
  sha: SHA,
  started: STARTED,
  snapshot: SNAPSHOT,
  pm2Name: 'meisterpilze-test',
  rollback: ROLLBACK,
  waitMs: 5000
};

// A checkout as watch() sees it: `boots` says which commit comes up after a
// restart (by what git last reset to), `fails` which commands exit 1.
function stage({ boots = [SHA, ROLLBACK], fails = [] } = {}) {
  let clock = 0;
  let head = SHA;
  let boot = { commit: 'old-marker' };
  const ran = [];
  const states = [];
  const said = [];
  const d = {
    exec: (cmd, args) => {
      const line = cmd + ' ' + args.join(' ');
      ran.push(line);
      if (fails.some((f) => line.startsWith(f))) return false;
      if (cmd === 'git' && args[0] === 'reset') head = args[2];
      if (cmd === 'pm2' && args[0] === 'restart' && boots.includes(head)) boot = { commit: head, pid: 1 };
      return true;
    },
    readBoot: () => boot,
    removeBoot: () => {
      ran.push('rm booted');
      boot = null;
    },
    writeState: (r) => states.push(r),
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    say: (l) => said.push(l)
  };
  return { d, ran, states, said, elapsed: () => clock };
}

const RESTART = 'pm2 restart meisterpilze-test';

describe('deploy-watch: the restart and the wait', () => {
  it('records success once the new server says it started on the deployed commit', async () => {
    const s = stage();
    const r = await watch(JOB, s.d);
    assert.deepEqual(s.ran, ['rm booted', RESTART]);
    assert.deepEqual(r, { status: 'success', ...ATTEMPT });
    assert.deepEqual(s.states, [r]);
  });

  it('puts the running commit back, reinstalls and restarts, when the new one does not start', async () => {
    const s = stage({ boots: [ROLLBACK] });
    const r = await watch(JOB, s.d);
    assert.deepEqual(s.ran, [
      'rm booted',
      RESTART,
      'git reset --hard ' + ROLLBACK,
      'npm install --omit=dev',
      'rm booted',
      RESTART
    ]);
    assert.equal(r.status, 'failed');
    assert.equal(r.step, 'start');
    assert.equal(r.rolledBack, true);
    assert.match(r.error, /did not start within 5 s\. The previous version runs again\./);
    assert.deepEqual(s.states, [r], 'one record, written at the end');
    assert.ok(s.said.includes('== rolling back'), 'the log marker the runner reads by');
    assert.ok(s.elapsed() >= JOB.waitMs, 'it gave the new version the whole wait');
  });

  it('says so when the previous version does not start either', async () => {
    const s = stage({ boots: [] });
    const r = await watch(JOB, s.d);
    assert.equal(r.rolledBack, false);
    assert.match(r.error, /put back and did not start either/);
  });

  it('says so when the previous version cannot be put back, and restarts nothing more', async () => {
    const s = stage({ boots: [ROLLBACK], fails: ['npm install'] });
    const r = await watch(JOB, s.d);
    assert.deepEqual(s.ran.slice(-2), ['git reset --hard ' + ROLLBACK, 'npm install --omit=dev']);
    assert.equal(r.rolledBack, false);
    assert.match(r.error, /could not be put back/);
  });

  it('records the failure without a commit to go back to', async () => {
    const s = stage({ boots: [] });
    const r = await watch({ ...JOB, rollback: null }, s.d);
    assert.deepEqual(s.ran, ['rm booted', RESTART]);
    assert.equal(r.rolledBack, false);
    assert.match(r.error, /not known/);
  });

  it('goes by the marker, not by what pm2 says about the restart', async () => {
    // A restart pm2 reports as failed may still have started the server.
    const s = stage({ fails: ['pm2 restart'] });
    s.d.exec = ((exec) => (cmd, args) => {
      const ok = exec(cmd, args);
      if (cmd === 'pm2') s.d.readBoot = () => ({ commit: SHA });
      return ok;
    })(s.d.exec);
    assert.equal((await watch(JOB, s.d)).status, 'success');
  });

  it('names the GitHub delivery in a failed record, so it can be redelivered', async () => {
    const s = stage({ boots: [ROLLBACK] });
    const r = await watch({ ...JOB, delivery: '11111111-aaaa-4bbb-8ccc-000000000009' }, s.d);
    assert.equal(r.delivery, '11111111-aaaa-4bbb-8ccc-000000000009');
    const ok = await watch({ ...JOB, delivery: '11111111-aaaa-4bbb-8ccc-000000000009' }, stage().d);
    assert.equal('delivery' in ok, false, 'a success needs no redelivery');
  });

  it('does not take the marker of another commit for the deployed one', async () => {
    const s = stage();
    s.d.readBoot = () => ({ commit: ROLLBACK });
    const r = await watch({ ...JOB, rollback: null }, s.d);
    assert.equal(r.status, 'failed');
  });
});

describe('deploy-watch: the deploy lock', () => {
  const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mt-watch-lock-')), 'deploy.lock');

  it('takes it over from the server that held it, and gives back only its own', () => {
    const lockFile = file();
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 4242, owner: 'webhook-deploy', at: 'x' }));
    assert.equal(takeOverLock({ lockFile, lockPid: 4242 }, 777, Date.parse(STARTED)), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(lockFile, 'utf8')), {
      pid: 777,
      owner: 'webhook-deploy',
      at: STARTED
    });
    releaseLock({ lockFile }, 778);
    assert.ok(fs.existsSync(lockFile));
    releaseLock({ lockFile }, 777);
    assert.equal(fs.existsSync(lockFile), false);
  });

  it('leaves alone a lock somebody else holds', () => {
    const lockFile = file();
    const theirs = JSON.stringify({ pid: 999, owner: 'update_server.sh', at: STARTED });
    fs.writeFileSync(lockFile, theirs);
    assert.equal(takeOverLock({ lockFile, lockPid: 4242 }, 777, Date.parse(STARTED)), false);
    assert.equal(fs.readFileSync(lockFile, 'utf8'), theirs);
  });
});

describe('deploy-watch: the job', () => {
  const write = (job) => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mt-watch-job-')), 'job.json');
    fs.writeFileSync(file, JSON.stringify(job));
    return file;
  };

  it('reads what the runner wrote', () => {
    assert.deepEqual(readJob(write(JOB)), JOB);
  });

  it('refuses values that would go onto a command line unchecked', () => {
    assert.throws(() => readJob(write({ ...JOB, sha: SHA + '; rm -rf /' })), /sha/);
    assert.throws(() => readJob(write({ ...JOB, rollback: 'HEAD~1' })), /rollback/);
    assert.throws(() => readJob(write({ ...JOB, pm2Name: 'a b' })), /pm2Name/);
    assert.throws(() => readJob(write({ ...JOB, bootFile: '' })), /bootFile/);
    assert.throws(() => readJob(write({ ...JOB, delivery: '"><script>' })), /delivery/);
  });
});

// The chain's restart step, run for real: deploy-watch.js hands over to a
// second copy of itself and exits, the chain ends, and the second copy
// restarts (a stand-in pm2 that "boots" the commit git last reset to, unless
// it is the one in MT_STUB_CRASH) and writes the record.
describe('deploy-watch: handed over by the chain', () => {
  // The second copy runs in the checkout and ends a moment after it writes the
  // record (and gives the lock back). Windows will not remove a folder that is
  // some process's working directory: rmdir answers EBUSY until it has gone.
  //
  // rmSync's maxRetries does not cover that. Node 22 retries only when the
  // first rmdir of the folder says it is not empty (_rmdirSync in
  // lib/internal/fs/rimraf.js); an EBUSY there is thrown at once. The clean-up
  // stood on that retry, and on a Windows runner it failed in 350 ms. So it
  // waits itself, until the folder can go, for at most a quarter of a minute.
  const WEG_WARTEN_MS = 15000;
  async function weg(dir) {
    const bis = Date.now() + WEG_WARTEN_MS;
    for (;;) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        return;
      } catch (e) {
        if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(e.code) || Date.now() >= bis) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }
  function checkout() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt watch '));
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(dir, 'data'));
    const log = path.join(dir, 'stub.log');
    const boot = path.join(dir, 'data', 'booted.json');
    const head = path.join(dir, 'head');
    if (isWin) {
      const stub = (tool, body) =>
        fs.writeFileSync(
          path.join(bin, tool + '.cmd'),
          ['@echo off', '>>"%MT_STUB_LOG%" echo ' + tool + ' %*', ...body, 'exit /b 0', ''].join('\r\n')
        );
      stub('git', ['if "%1"=="reset" >"' + head + '" echo %3']);
      stub('npm', []);
      stub('pm2', [
        'set /p H=<"' + head + '"',
        'if "%1"=="restart" if not "%H%"=="%MT_STUB_CRASH%" >"' + boot + '" echo {"commit":"%H%"}'
      ]);
    } else {
      const stub = (tool, body) => {
        const f = path.join(bin, tool);
        fs.writeFileSync(
          f,
          ['#!/bin/sh', 'echo "' + tool + ' $*" >> "$MT_STUB_LOG"', ...body, 'exit 0', ''].join('\n')
        );
        fs.chmodSync(f, 0o755);
      };
      stub('git', ['[ "$1" = reset ] && echo "$3" > "' + head + '"']);
      stub('npm', []);
      stub('pm2', [
        'H=$(cat "' + head + '")',
        '[ "$1" = restart ] && [ "$H" != "$MT_STUB_CRASH" ] && printf \'{"commit":"%s"}\' "$H" > "' + boot + '"'
      ]);
    }
    return { dir, bin, log, boot, state: path.join(dir, 'data', 'deploy-state.json') };
  }

  async function deploy(co, crash, { lockedBy } = {}) {
    const lockFile = path.join(co.dir, 'data', 'deploy.lock');
    if (lockedBy)
      fs.writeFileSync(
        lockFile,
        JSON.stringify({ pid: lockedBy, owner: 'webhook-deploy', at: new Date().toISOString() })
      );
    const script = path.join(co.dir, 'data', 'deploy-watch.js');
    fs.copyFileSync(path.join(__dirname, '..', 'scripts', 'deploy-watch.js'), script);
    const job = path.join(co.dir, 'data', 'deploy-watch.json');
    fs.writeFileSync(
      job,
      JSON.stringify({
        ...JOB,
        dir: co.dir,
        stateFile: co.state,
        bootFile: co.boot,
        logFile: path.join(co.dir, 'data', 'deploy.log'),
        waitMs: 1500,
        pollMs: 50,
        ...(lockedBy ? { lockFile, lockPid: lockedBy } : {})
      })
    );
    const chain = deployChain.buildDeployChain({
      platform: process.platform,
      dir: co.dir,
      node: process.execPath,
      stateFile: co.state,
      sha: SHA,
      started: STARTED,
      snapshot: SNAPSHOT,
      pm2Name: JOB.pm2Name,
      rollback: ROLLBACK,
      watcher: { script, job }
    });
    const env = { ...process.env, MT_STUB_LOG: co.log, MT_STUB_CRASH: crash || '' };
    const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
    env[key] = co.bin + path.delimiter + env[key];
    const code = await new Promise((resolve, reject) => {
      const child = spawn(chain.command, chain.args, {
        cwd: co.dir,
        detached: true,
        env,
        stdio: 'ignore',
        windowsVerbatimArguments: true
      });
      child.on('error', reject);
      child.on('exit', resolve);
    });
    // The chain is done; the second copy is not.
    const handedOver = JSON.parse(fs.readFileSync(co.state, 'utf8'));
    const until = Date.now() + 20000;
    let record;
    for (;;) {
      record = JSON.parse(fs.readFileSync(co.state, 'utf8'));
      if (record.status !== 'restarting' || Date.now() > until) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const ran = fs
      .readFileSync(co.log, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    // The lock goes just after the record.
    while (lockedBy && fs.existsSync(lockFile) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    return { code, handedOver, record, ran, locked: fs.existsSync(lockFile) };
  }

  it('cleans up a folder that is busy for a moment, as Windows reports it while the second copy exits', async () => {
    // Stands in for Windows, where the folder answers EBUSY for as long as
    // the second copy is in it. Without the wait the first EBUSY ends the test.
    const echt = fs.rmSync;
    const versuche = [];
    fs.rmSync = (dir) => {
      versuche.push(dir);
      if (versuche.length < 3)
        throw Object.assign(new Error('EBUSY: resource busy or locked, rmdir'), { code: 'EBUSY' });
    };
    try {
      await weg('mt watch busy');
    } finally {
      fs.rmSync = echt;
    }
    assert.equal(versuche.length, 3);
  });

  it('gives up on a folder that stays busy, and on any other error at once', async () => {
    const echt = fs.rmSync;
    const echtesJetzt = Date.now;
    let versuche = 0;
    fs.rmSync = () => {
      versuche++;
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    };
    // The clock jumps past the wait after the first try, so this does not
    // sit out a quarter of a minute.
    let jetzt = echtesJetzt();
    Date.now = () => (jetzt += WEG_WARTEN_MS);
    try {
      await assert.rejects(weg('mt watch stuck'), { code: 'EBUSY' });
      assert.ok(versuche >= 1);
      versuche = 0;
      fs.rmSync = () => {
        versuche++;
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      };
      await assert.rejects(weg('mt watch denied'), { code: 'EACCES' });
      assert.equal(versuche, 1, 'an error the wait cannot cure is tried again');
    } finally {
      fs.rmSync = echt;
      Date.now = echtesJetzt;
    }
  });

  it('exits once it has handed over, and the second copy records the start', async () => {
    const co = checkout();
    try {
      const r = await deploy(co);
      assert.equal(r.code, 0);
      assert.deepEqual(r.handedOver, { status: 'restarting', ...ATTEMPT });
      assert.deepEqual(r.record, { status: 'success', ...ATTEMPT });
      assert.equal(r.ran.filter((l) => l.startsWith('pm2 restart')).length, 1);
    } finally {
      await weg(co.dir);
    }
  });

  it('takes the deploy lock over from the server the restart ends, and gives it back', async () => {
    // This test process stands in for the server that held it.
    const co = checkout();
    try {
      const r = await deploy(co, null, { lockedBy: process.pid });
      assert.equal(r.record.status, 'success');
      assert.equal(r.locked, false, 'the lock was neither taken over nor given back');
    } finally {
      await weg(co.dir);
    }
  });

  it('puts back the running commit when the new one does not start', async () => {
    const co = checkout();
    try {
      const r = await deploy(co, SHA);
      assert.equal(r.record.status, 'failed', JSON.stringify(r));
      assert.equal(r.record.step, 'start');
      assert.equal(r.record.rolledBack, true, JSON.stringify(r));
      assert.ok(r.ran.includes('git reset --hard ' + ROLLBACK), r.ran.join('\n'));
      assert.equal(JSON.parse(fs.readFileSync(co.boot, 'utf8')).commit, ROLLBACK);
    } finally {
      await weg(co.dir);
    }
  });
});
