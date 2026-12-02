'use strict';
// One update of this checkout at a time, whoever starts it.
//
// Three things reset and reinstall this checkout: the GitHub webhook's deploy
// (scripts/deploy-runner.js, then the chain, then deploy-watch.js),
// update_server.sh and START.bat. The runner only knew about itself, through
// an in-memory flag, so a manual update during a webhook deploy reset the tree
// under the chain's install or preflight, and the restart of one killed the
// other half-way. Each now takes data/deploy.lock first and leaves the
// checkout alone while somebody else holds it.
//
// The file says who holds it: { pid, owner, at }. A lock whose process is gone
// is stale and is taken over: a deploy that was killed, a window that was
// closed. So is one taken before the machine last started, whatever its pid
// says now, since ids start over at boot and START.bat runs at every boot; and
// one older than MAX_AGE_MS, because Windows reuses process ids quickly. No
// update takes that long.
//
// Taken with O_EXCL, so two that start together cannot both get it. Breaking a
// stale lock is not atomic: two that find the same stale lock in the same
// instant can both take it. That needs a stale lock and two updates started
// within milliseconds of each other.
//
// From a shell, with the caller's process as the holder by default:
//
//     node scripts/deploy-lock.js take <owner> [pid]   exit 0 when taken, 1 when held
//     node scripts/deploy-lock.js release [pid]        only the holder's own lock
//
// "take" prints who holds it when it is held; nothing else is printed.

const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_AGE_MS = 30 * 60 * 1000;
const OWNER = /^[A-Za-z0-9_.-]{1,40}$/;

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** The lock as it is on disk, or null when there is none or it cannot be read. */
function read(file) {
  try {
    const lock = JSON.parse(fs.readFileSync(file, 'utf8'));
    return lock && typeof lock === 'object' ? lock : null;
  } catch {
    return null;
  }
}

function isStale(lock, now = Date.now(), isAlive = alive, bootedAt = Date.now() - os.uptime() * 1000) {
  if (!lock) return true;
  const at = Date.parse(lock.at);
  if (!Number.isFinite(at) || now - at > MAX_AGE_MS || at < bootedAt) return true;
  return !isAlive(lock.pid);
}

/**
 * Take the lock for `pid`. Taking a lock this pid already holds succeeds.
 *
 * @returns {{ok: true} | {ok: false, holder: object}}
 */
function take(file, { pid, owner, now = Date.now(), isAlive = alive, bootedAt }) {
  const lock = JSON.stringify({
    pid,
    owner: OWNER.test(String(owner)) ? owner : 'unknown',
    at: new Date(now).toISOString()
  });
  // Outside the EEXIST handling below: a file where the folder should be is
  // EEXIST on Windows (ENOTDIR elsewhere), and read as "held" it would turn a
  // broken checkout into an update that waits for ever instead of failing.
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, lock, { flag: 'wx' });
      return { ok: true };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const held = read(file);
    if (held && held.pid === pid) return { ok: true };
    if (held && !isStale(held, now, isAlive, bootedAt)) return { ok: false, holder: held };
    fs.rmSync(file, { force: true });
  }
  return { ok: false, holder: read(file) };
}

/** Remove the lock if `pid` holds it. */
function release(file, pid) {
  const held = read(file);
  if (held && held.pid === pid) fs.rmSync(file, { force: true });
}

/** Who holds it, for a message: "the GitHub webhook deploy (pid 123, since ...)". */
function describe(holder) {
  if (!holder) return 'another update';
  return String(holder.owner || 'another update') + ' (pid ' + holder.pid + ', since ' + holder.at + ')';
}

module.exports = { take, release, read, isStale, describe, MAX_AGE_MS };

if (require.main === module) {
  const [cmd, a, b] = process.argv.slice(2);
  const file = path.join(__dirname, '..', 'data', 'deploy.lock');
  const pidArg = (s) => (s === undefined ? process.ppid : Number(s));
  // Exit 1 means held, and only that; anything that goes wrong is 2.
  try {
    if (cmd === 'take') {
      const r = take(file, { pid: pidArg(b), owner: a });
      if (!r.ok) {
        process.stdout.write(describe(r.holder) + '\n');
        process.exit(1);
      }
    } else if (cmd === 'release') {
      release(file, pidArg(a));
    } else {
      process.stderr.write('usage: deploy-lock.js take <owner> [pid] | release [pid]\n');
      process.exit(2);
    }
  } catch (e) {
    process.stderr.write('deploy-lock: ' + e.message + '\n');
    process.exit(2);
  }
}
