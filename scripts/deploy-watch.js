'use strict';
// The last step of the webhook deploy: restart the server, and wait for the
// new one to say it has started. If it does not, put back the commit that was
// running, reinstall, and start that again.
//
// The chain (scripts/deploy-chain.js) used to write "success" and run
// `pm2 restart` as its last step, and nothing looked at what came up. A commit
// that throws while the server starts (anything synchronous before the
// uncaughtException handler at the end of server.js is fatal) left pm2
// restarting a server that never came up, under a record that said success.
// And the webhook that would have brought the fix lives in that server, so it
// stayed down until somebody went to the machine.
//
// ── Why it detaches ─────────────────────────────────────────────────────────
//
// `pm2 restart` stops the server and every process descended from it, found
// by parent pid: the chain is one, and so is anything the chain starts,
// detached or not. So the chain runs this script, which starts a second copy
// of itself and exits. The second copy's parent is then gone, it no longer
// descends from the server, and it waits for that before it asks pm2 for the
// restart. The first copy writes "restarting" first, so the runner can tell a
// chain that handed over from one that ended (scripts/deploy-runner.js).
//
// ── Which copy ──────────────────────────────────────────────────────────────
//
// It does not run from the tree the deploy has just checked out. The runner
// writes this file to data/ from the source the running server loaded at
// start-up: what decides whether to go back has to be the code known to work,
// not the code on trial. That is why it requires nothing but Node's own
// modules. The job, a JSON file the runner writes beside it, says what to do;
// nothing on a command line needs quoting.
//
// ── What counts as started ──────────────────────────────────────────────────
//
// server.js writes data/booted.json, with the commit it runs, once it is
// listening (writeBootMarker). This removes the file before the restart and
// waits for it to come back naming the deployed commit. A restart that pm2
// reports as failed may still have started the server, so pm2's exit code
// decides nothing; the marker does.
//
// The record it leaves, in the deploy-state file:
//   success                          the new version started
//   failed, step "start", rolledBack true   it did not; the previous one runs again
//   failed, step "start", rolledBack false  it did not, and neither did the previous
//                                    one (or there was none to put back)

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const SHA = /^[a-f0-9]{40}$/;
const PM2_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const DELIVERY_ID = /^[A-Za-z0-9-]{1,100}$/;
// The server takes several seconds to start, more with a migration to run.
const WAIT_MS = 90 * 1000;

/** The job as the runner wrote it, checked: its values go onto command lines. */
function readJob(file) {
  const job = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!SHA.test(String(job.sha))) throw new Error('sha is not a full commit id');
  if (job.rollback != null && !SHA.test(String(job.rollback))) throw new Error('rollback is not a full commit id');
  if (!PM2_NAME.test(String(job.pm2Name))) throw new Error('pm2Name has characters outside [A-Za-z0-9_-]');
  if (job.delivery != null && !DELIVERY_ID.test(String(job.delivery))) throw new Error('delivery is not a delivery id');
  if (job.lockFile != null && (typeof job.lockFile !== 'string' || !Number.isInteger(job.lockPid))) {
    throw new Error('lockFile needs the pid that holds it');
  }
  for (const k of ['dir', 'stateFile', 'bootFile', 'started', 'snapshot']) {
    if (typeof job[k] !== 'string' || !job[k]) throw new Error(k + ' is required');
  }
  return job;
}

/**
 * Restart, wait for the marker, and go back when it does not come.
 *
 * @param {object} job   readJob()
 * @param {object} d
 * @param {(cmd: string, args: string[]) => boolean} d.exec   runs a command in the checkout; true when it exited 0
 * @param {() => object|null} d.readBoot     the marker, or null when there is none (or half of one)
 * @param {() => void} d.removeBoot
 * @param {(record: object) => void} d.writeState
 * @param {(ms: number) => Promise<void>} d.sleep
 * @param {() => number} d.now
 * @param {(line: string) => void} d.say     to the deploy log
 * @returns {Promise<object>} the record it wrote
 */
async function watch(job, d) {
  const waitMs = job.waitMs || WAIT_MS;
  const pollMs = job.pollMs || 1000;
  const attempt = { sha: job.sha, started: job.started, snapshot: job.snapshot };
  // The GitHub delivery goes into a failure, which lets its redelivery through
  // (webhookDeployFailed in server.js).
  const failed = (rolledBack, error) =>
    Object.assign(
      { status: 'failed', step: 'start', ...attempt, rolledBack, error },
      job.delivery ? { delivery: job.delivery } : {}
    );

  // Restart, then wait for a server that has started on `commit`. A marker
  // without a commit is one whose git could not say; it still came from a
  // server that got as far as listening, after the restart.
  async function startOn(commit) {
    d.removeBoot();
    // No --update-env: see scripts/deploy-chain.js.
    d.exec('pm2', ['restart', job.pm2Name]);
    const until = d.now() + waitMs;
    for (;;) {
      const boot = d.readBoot();
      if (boot && (boot.commit == null || boot.commit === commit)) return true;
      if (d.now() >= until) return false;
      await d.sleep(pollMs);
    }
  }

  d.say('== start');
  let r;
  if (await startOn(job.sha)) {
    r = { status: 'success', ...attempt };
  } else {
    const late = 'The new version did not start within ' + Math.round(waitMs / 1000) + ' s.';
    if (!job.rollback) {
      r = failed(false, late + ' The commit that ran before it is not known.');
    } else {
      // What the chain does when a step before the restart fails, and then
      // the same wait for the version that comes back.
      d.say(late);
      d.say('== rolling back');
      const back = d.exec('git', ['reset', '--hard', job.rollback]) && d.exec('npm', ['install', '--omit=dev']);
      const up = back && (await startOn(job.rollback));
      r = failed(
        up,
        late +
          (up
            ? ' The previous version runs again.'
            : back
              ? ' The previous version was put back and did not start either.'
              : ' The previous version could not be put back.')
      );
    }
    d.say(r.error);
  }
  d.writeState(r);
  return r;
}

// What the second copy runs on: the real checkout, pm2 and clock.
function realDeps(job) {
  const write = (file, text) => {
    const tmp = file + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  };
  return {
    exec: (cmd, args) => {
      // A shell on Windows, where npm and pm2 are .cmd files. Every argument
      // is a fixed word, a checked commit id or a checked pm2 name.
      const r = spawnSync(cmd, args, {
        cwd: job.dir,
        stdio: ['ignore', 'inherit', 'inherit'],
        shell: process.platform === 'win32',
        windowsHide: true
      });
      return r.status === 0;
    },
    readBoot: () => {
      try {
        return JSON.parse(fs.readFileSync(job.bootFile, 'utf8'));
      } catch {
        return null;
      }
    },
    removeBoot: () => fs.rmSync(job.bootFile, { force: true }),
    writeState: (r) => write(job.stateFile, JSON.stringify(r, null, 2)),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    say: (line) => process.stdout.write(line + '\n')
  };
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// First copy: record the hand-over, start the second copy outside the
// server's process tree, and exit so that it is.
function handOver(jobFile) {
  const job = readJob(jobFile);
  const state = { status: 'restarting', sha: job.sha, started: job.started, snapshot: job.snapshot };
  const tmp = job.stateFile + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, job.stateFile);
  const out = job.logFile ? fs.openSync(job.logFile, 'a') : 'ignore';
  const child = spawn(process.execPath, [__filename, '--second', jobFile, String(process.pid)], {
    cwd: job.dir,
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true
  });
  child.unref();
}

// The deploy lock (scripts/deploy-lock.js, whose file format this repeats so
// as to need nothing but Node). The server held it until now, and the restart
// is about to end the server, so this copy takes it over, and gives it back
// when the record is written. Left alone when somebody else holds it.
function takeOverLock(job, pid, now) {
  if (!job.lockFile) return false;
  let held = null;
  try {
    held = JSON.parse(fs.readFileSync(job.lockFile, 'utf8'));
  } catch {
    held = null;
  }
  if (held && held.pid !== job.lockPid) return false;
  const tmp = job.lockFile + '.tmp.' + pid;
  fs.writeFileSync(tmp, JSON.stringify({ pid, owner: 'webhook-deploy', at: new Date(now).toISOString() }));
  fs.renameSync(tmp, job.lockFile);
  return true;
}

function releaseLock(job, pid) {
  try {
    if (JSON.parse(fs.readFileSync(job.lockFile, 'utf8')).pid === pid) fs.rmSync(job.lockFile, { force: true });
  } catch {
    /* gone already */
  }
}

// Second copy: wait until the first is gone, then restart and watch.
async function second(jobFile, firstPid) {
  const job = readJob(jobFile);
  const d = realDeps(job);
  for (let i = 0; i < 100 && alive(firstPid); i++) await d.sleep(100);
  const locked = takeOverLock(job, process.pid, Date.now());
  try {
    await watch(job, d);
  } finally {
    if (locked) releaseLock(job, process.pid);
  }
}

module.exports = { watch, readJob, takeOverLock, releaseLock, WAIT_MS };

if (require.main === module) {
  const [flag, jobFile, firstPid] = process.argv.slice(2);
  if (flag === '--second') {
    second(jobFile, Number(firstPid)).catch((e) => {
      process.stderr.write('deploy-watch: ' + e.message + '\n');
      process.exit(1);
    });
  } else {
    try {
      handOver(path.resolve(flag));
    } catch (e) {
      process.stderr.write('deploy-watch: ' + e.message + '\n');
      process.exit(1);
    }
  }
}
