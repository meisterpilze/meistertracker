'use strict';
// update_server.sh, the Linux update. Two ways it left the wrong code behind:
//
// - A refused preflight exited with the working tree already at the new
//   commit, while the old server kept running. That server reads its frontend
//   from disk per request, so it served the refused version's app.js, and the
//   next restart started the refused backend. scripts/deploy-chain.js puts the
//   running commit back in that case (test/deploy-chain.test.js); this script
//   now does the same, as START.bat does (test/start-bat-preflight.test.js).
//
// - A crash after the restart rolled back to the `stable` tag. Only this
//   script and START.bat move it, not the webhook deploy that most updates
//   come through, so it could be weeks old, and the rollback ran that code
//   against a database newer versions had migrated since. It now goes back to
//   the commit that was running before the update.
//
// The script starts pm2 and resets the checkout, so it is not run here. This
// reads it as text and pins the order of the steps that matter, the way
// test/start-bat-preflight.test.js does for START.bat.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SH = fs.readFileSync(path.join(ROOT, 'update_server.sh'), 'utf8');

// Without comments, so a comment that mentions a command does not count.
const CODE = SH.split('\n')
  .filter((line) => !/^\s*#/.test(line))
  .join('\n');

// The body of a shell function, up to its closing brace at column 0.
function fn(name) {
  const start = CODE.indexOf(name + '() {');
  assert.ok(start !== -1, name + '() is missing from update_server.sh');
  return CODE.slice(start, CODE.indexOf('\n}\n', start) + 2);
}

function at(haystack, needle, what) {
  const i = typeof needle === 'string' ? haystack.indexOf(needle) : haystack.search(needle);
  assert.ok(i !== -1, what + ' is missing from update_server.sh');
  return i;
}

describe('update_server.sh: the commit that was running', () => {
  const update = fn('do_update');

  it('is noted before the fetch and the reset', () => {
    const capture = at(update, /PREV_HEAD="\$\(git rev-parse --verify 'HEAD\^\{commit\}'/, 'capturing PREV_HEAD');
    const fetch = at(update, 'git fetch origin', 'git fetch');
    const reset = at(update, 'git reset --hard origin/main', 'the update reset');
    assert.ok(capture < fetch && fetch < reset, 'PREV_HEAD has to be read before the fetch and reset');
  });

  it('is what put_back_previous resets to, with a reinstall after', () => {
    const back = fn('put_back_previous');
    const reset = at(back, 'if ! git reset --hard "$PREV_HEAD"; then', 'the reset to PREV_HEAD');
    const install = at(back, 'if ! npm install --production; then', 'the reinstall');
    assert.ok(reset < install);
    assert.match(back, /IS_WORKTREE/, 'a worktree must never reset its own tree');
  });
});

describe('update_server.sh: a refused preflight', () => {
  it('puts the running commit back before it exits', () => {
    const pre = fn('run_preflight');
    const check = at(pre, 'node scripts/preflight.js', 'the preflight');
    const abort = at(pre, 'abort_update', 'the abort after a refusal');
    assert.ok(check < abort);
    assert.doesNotMatch(pre, /exit 1/, 'exiting here leaves the tree at the refused commit');

    const ab = fn('abort_update');
    const back = at(ab, 'put_back_previous', 'putting the commit back');
    const exit = at(ab, 'exit 1', 'the exit');
    assert.ok(back < exit, 'the tree is put back before the update stops');

    // And all of it after the update, before pm2 is touched.
    const update = fn('do_update');
    const reset = at(update, 'git reset --hard origin/main', 'the update reset');
    const step = at(update, 'run_preflight', 'the preflight step');
    const del = at(update, 'pm2 delete "$PM2_PROCESS_NAME"', 'stopping the old process');
    assert.ok(reset < step && step < del);
  });

  it('is not the only failure before the restart that puts the commit back', () => {
    const update = fn('do_update');
    const pre = update.indexOf('run_preflight');
    const before = update.slice(0, pre);
    // The reset that fails halfway, and the install.
    assert.match(before, /git reset --hard origin\/main; then[^}]*?abort_update/s);
    assert.match(before, /npm install --production; then[^}]*?abort_update/s);
    assert.match(fn('backup_data'), /abort_update/, 'a failed snapshot leaves the tree at the new commit');
  });
});

describe('update_server.sh: a crash after the restart', () => {
  it('rolls back to the commit that was running, not to the stable tag', () => {
    const crash = CODE.slice(at(CODE, 'ERROR: Server process crashed on startup', 'the crash check'));
    assert.match(crash, /rollback_to_previous/);
    const rb = fn('rollback_to_previous');
    const back = at(rb, 'put_back_previous', 'the reset to PREV_HEAD');
    const start = at(rb, 'pm2 start server.js', 'starting the old version');
    assert.ok(back < start);
    assert.doesNotMatch(CODE, /git reset --hard stable/, 'stable can be weeks behind the database');

    // stable still moves after a start that stayed up.
    const update = fn('do_update');
    const online = at(update, 'if ! stayed_up "$before"; then', 'the check that it stayed up');
    const tag = at(update, 'git tag -f stable HEAD', 'tagging stable');
    assert.ok(online < tag);
  });

  it('reads the restart count right before each start, and checks it after', () => {
    // One look at `pm2 show` three seconds in read "online" through a crash
    // loop: pm2 restarts a crashing server at once, and the server takes
    // several seconds to start. The count is what moves.
    for (const name of ['do_update', 'rollback_to_previous']) {
      const body = fn(name);
      const read = at(body, 'before="$(pm2_state)"', name + ': the count before the start');
      const start = at(body, 'pm2 start server.js', name + ': the start');
      const check = at(body, 'stayed_up "$before"', name + ': the check after it');
      assert.ok(read < start && start < check, name);
      assert.doesNotMatch(body, /sleep 3/, name + ': a look three seconds in misses a crash during start-up');
    }
  });
});

// The check itself, run by bash against a stand-in for pm2 that answers
// `pm2 jlist` from files, one per call.
describe('update_server.sh: did the server stay up', { skip: process.platform === 'win32' && 'needs bash' }, () => {
  const FUNCS = SH.slice(0, SH.indexOf('# ---- Main ----'));
  let dir;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-pm2-'));
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(
      path.join(dir, 'bin', 'pm2'),
      [
        '#!/bin/sh',
        'case "$1" in',
        '  jlist)',
        '    n=$(( $(cat "$FAKE_PM2/n" 2>/dev/null || echo 0) + 1 )); echo $n > "$FAKE_PM2/n"',
        '    [ -f "$FAKE_PM2/jlist.$n" ] || exit 1',
        '    cat "$FAKE_PM2/jlist.$n" ;;',
        '  show) cat "$FAKE_PM2/show" 2>/dev/null ;;',
        'esac',
        ''
      ].join('\n'),
      { mode: 0o755 }
    );
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const entry = (status, restarts) =>
    JSON.stringify([{ name: 'meisterpilze', pm2_env: { status, restart_time: restarts, env: { SECRET: 'x' } } }]);

  // Answers for the look before the start and the one after the wait.
  function check(answers, { cwd = ROOT, show } = {}) {
    const state = fs.mkdtempSync(path.join(dir, 'state-'));
    answers.forEach((a, i) => a !== null && fs.writeFileSync(path.join(state, 'jlist.' + (i + 1)), a));
    if (show) fs.writeFileSync(path.join(state, 'show'), show);
    const r = spawnSync(
      'bash',
      ['-c', FUNCS + '\nbefore="$(pm2_state)"\nif stayed_up "$before"; then echo STAYED_UP; else echo CRASHED; fi\n'],
      {
        cwd,
        encoding: 'utf8',
        timeout: 30000,
        env: {
          ...process.env,
          FAKE_PM2: state,
          PM2_STARTUP_WAIT: '0',
          PATH: [path.join(dir, 'bin'), path.dirname(process.execPath), process.env.PATH].join(path.delimiter)
        }
      }
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return r.stdout.trim().split('\n').pop();
  }

  it('counts a start that stays online without a restart as up', () => {
    assert.equal(check(['[]', entry('online', 0)]), 'STAYED_UP');
  });

  it('counts a crash loop as a crash, although pm2 says online', () => {
    assert.equal(check(['[]', entry('online', 3)]), 'CRASHED');
  });

  it('counts a process pm2 gave up on as a crash', () => {
    assert.equal(check(['[]', entry('errored', 15)]), 'CRASHED');
  });

  it('counts a process that is gone, or a pm2 that cannot be read, as a crash', () => {
    assert.equal(check(['[]', '[]']), 'CRASHED');
    assert.equal(check(['[]', null]), 'CRASHED');
  });

  it('reads the listing after the lines pm2 prints when it starts its daemon', () => {
    assert.equal(
      check(['[PM2] Spawning PM2 daemon\n[]', '[PM2] Spawning PM2 daemon\n' + entry('online', 0)]),
      'STAYED_UP'
    );
  });

  it('falls back to the status alone in a tree from before the helper', () => {
    // A rollback can put back a commit that has no scripts/pm2-state.js.
    const old = fs.mkdtempSync(path.join(dir, 'old-tree-'));
    assert.equal(check([], { cwd: old, show: '| status | online |' }), 'STAYED_UP');
    assert.equal(check([], { cwd: old, show: '| status | errored |' }), 'CRASHED');
  });
});

// The whole update, run by bash in a scratch clone whose origin/main is one
// commit ahead, with stand-ins for pm2, npm and whatever a case makes fail.
// From the reset on, every way out has to leave the tree on the commit that
// runs: under `set -e` a failing chmod, gen-cert.sh or pm2 start used to end
// the script with the new commit checked out under the old server, or with no
// server at all.
describe('update_server.sh: the update, end to end', { skip: process.platform === 'win32' && 'needs bash' }, () => {
  let root;
  let work;
  let oldHead;
  let newHead;
  const git = (args, cwd) => spawnSync('git', args, { cwd, encoding: 'utf8' });

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-update-e2e-'));
    const origin = path.join(root, 'origin.git');
    git(['init', '-q', '--bare', origin]);
    work = path.join(root, 'work');
    git(['clone', '-q', origin, work]);
    for (const [k, v] of [
      ['user.email', 'erika@example.com'],
      ['user.name', 'Erika Musterfrau'],
      ['commit.gpgsign', 'false']
    ]) {
      git(['config', k, v], work);
    }
    fs.mkdirSync(path.join(work, 'scripts'));
    for (const f of ['pm2-state.js', 'deploy-lock.js']) {
      fs.copyFileSync(path.join(ROOT, 'scripts', f), path.join(work, 'scripts', f));
    }
    fs.writeFileSync(path.join(work, 'package.json'), '{"name":"t","version":"1.0.0","private":true}\n');
    fs.writeFileSync(path.join(work, 'server.js'), '// running\n');
    fs.writeFileSync(path.join(work, 'gen-cert.sh'), 'exit 1\n');
    git(['add', '-A'], work);
    git(['commit', '-q', '-m', 'running'], work);
    git(['push', '-q', 'origin', 'HEAD:main'], work);
    oldHead = git(['rev-parse', 'HEAD'], work).stdout.trim();
    fs.writeFileSync(path.join(work, 'server.js'), '// new\n');
    git(['commit', '-q', '-am', 'new'], work);
    git(['push', '-q', 'origin', 'HEAD:main'], work);
    newHead = git(['rev-parse', 'HEAD'], work).stdout.trim();
  });
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  // pm2 as the script sees it. PM2_START_FAILS: how many starts fail.
  // PM2_RESTARTS_<n>: the restart count `pm2 jlist` reports after start n.
  const PM2 = [
    '#!/bin/sh',
    'echo "pm2 $*" >> "$STUB_LOG"',
    'case "$1" in',
    '  describe) exit 0 ;;',
    '  delete) touch "$STUB_DIR/gone" ;;',
    '  start)',
    '    n=$(( $(cat "$STUB_DIR/starts" 2>/dev/null || echo 0) + 1 )); echo $n > "$STUB_DIR/starts"',
    '    [ "$n" -le "${PM2_START_FAILS:-0}" ] && exit 1',
    '    rm -f "$STUB_DIR/gone" ;;',
    '  save) [ -n "$PM2_SAVE_FAILS" ] && exit 1 ;;',
    '  jlist)',
    '    if [ -f "$STUB_DIR/gone" ]; then echo "[]"; exit 0; fi',
    '    n=$(cat "$STUB_DIR/starts" 2>/dev/null || echo 0)',
    '    r=$(eval echo "\\${PM2_RESTARTS_$n:-0}")',
    '    printf \'[{"name":"%s","pm2_env":{"status":"online","restart_time":%s}}]\\n\' "$PM2_PROCESS_NAME" "$r" ;;',
    'esac',
    'exit 0',
    ''
  ].join('\n');

  // One update from the running commit, with `failing` commands replaced by
  // ones that exit 1. Returns what it printed, its exit code, where HEAD is,
  // and what was asked of pm2 and npm.
  function update({ env = {}, failing = [], certs = true, lock = null } = {}) {
    git(['reset', '-q', '--hard', oldHead], work);
    git(['tag', '-d', 'stable'], work);
    const lockFile = path.join(work, 'data', 'deploy.lock');
    fs.rmSync(lockFile, { force: true });
    if (lock) {
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      fs.writeFileSync(lockFile, lock);
    }
    fs.rmSync(path.join(work, 'certs'), { recursive: true, force: true });
    if (certs) {
      fs.mkdirSync(path.join(work, 'certs'));
      fs.writeFileSync(path.join(work, 'certs', 'server.key'), '');
      fs.writeFileSync(path.join(work, 'certs', 'server.crt'), '');
    }
    const stub = fs.mkdtempSync(path.join(root, 'stub-'));
    const bin = path.join(stub, 'bin');
    fs.mkdirSync(bin);
    const log = path.join(stub, 'calls');
    const tool = (name, body) => fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
    tool('pm2', PM2);
    tool('npm', '#!/bin/sh\necho "npm $*" >> "$STUB_LOG"\nexit 0\n');
    tool('openssl', '#!/bin/sh\nexit 0\n');
    for (const name of failing) tool(name, '#!/bin/sh\nexit 1\n');
    const r = spawnSync('bash', [path.join(ROOT, 'update_server.sh')], {
      cwd: work,
      encoding: 'utf8',
      timeout: 60000,
      env: {
        ...process.env,
        PM2_PROCESS_NAME: 'meisterpilze-test',
        PM2_STARTUP_WAIT: '0',
        STUB_LOG: log,
        STUB_DIR: stub,
        PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
        ...env
      }
    });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
    return {
      status: r.status,
      out: r.stdout + r.stderr,
      lock: fs.existsSync(lockFile) ? fs.readFileSync(lockFile, 'utf8') : null,
      head: git(['rev-parse', 'HEAD'], work).stdout.trim(),
      stable: git(['rev-parse', '-q', '--verify', 'stable'], work).stdout.trim(),
      starts: calls.filter((c) => c.startsWith('pm2 start')).length,
      calls
    };
  }

  it('starts the new commit and tags it stable when it stays up', () => {
    const r = update();
    assert.equal(r.status, 0, r.out);
    assert.equal(r.head, newHead);
    assert.equal(r.stable, newHead);
  });

  it('rolls back and starts the running commit when the new one keeps restarting', () => {
    const r = update({ env: { PM2_RESTARTS_1: '3' } });
    assert.equal(r.status, 1, r.out);
    assert.equal(r.head, oldHead, r.out);
    assert.equal(r.starts, 2, r.out);
    assert.match(r.out, /Rolled back\. The previous version is running again\./);
    assert.equal(r.stable, '', 'stable moved to a commit that never came up');
  });

  it('puts the running commit back when the backups folder cannot be made writable', () => {
    const r = update({ failing: ['chmod'] });
    assert.equal(r.status, 1, r.out);
    assert.equal(r.head, oldHead, r.out);
    assert.equal(r.starts, 0, 'nothing may be started after a failed step');
    assert.ok(!r.calls.includes('pm2 delete meisterpilze-test'), 'the old server was stopped');
  });

  it('puts the running commit back when no certificate can be generated', () => {
    const r = update({ certs: false });
    assert.equal(r.status, 1, r.out);
    assert.equal(r.head, oldHead, r.out);
    assert.equal(r.starts, 0, r.out);
  });

  it('rolls back and starts the running commit when pm2 cannot start the new one', () => {
    const r = update({ env: { PM2_START_FAILS: '1' } });
    assert.equal(r.status, 1, r.out);
    assert.equal(r.head, oldHead, r.out);
    assert.equal(r.starts, 2, 'the previous version was not started again\n' + r.out);
    assert.match(r.out, /Rolled back\. The previous version is running again\./);
  });

  it('leaves the checkout and pm2 alone while another update holds the lock', () => {
    // data/deploy.lock (scripts/deploy-lock.js), held by a live process: this
    // test, standing in for the webhook deploy's server.
    const theirs = JSON.stringify({ pid: process.pid, owner: 'webhook-deploy', at: new Date().toISOString() });
    const r = update({ lock: theirs });
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /webhook-deploy \(pid \d+, since [^)]*\) is updating this checkout/);
    assert.equal(r.head, oldHead, 'it reset the checkout under the other update');
    assert.deepEqual(
      r.calls.filter((c) => /^(pm2 (delete|start)|npm)/.test(c)),
      []
    );
    assert.equal(r.lock, theirs, 'it took or removed a lock it does not hold');
  });

  it('takes over a lock whose holder is gone, and gives the lock back when it ends', () => {
    const gone = JSON.stringify({ pid: 2147483646, owner: 'START.bat', at: new Date().toISOString() });
    const r = update({ lock: gone });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.lock, null, 'the lock outlived the update');
    const failed = update({ failing: ['chmod'] });
    assert.equal(failed.status, 1);
    assert.equal(failed.lock, null, 'the lock outlived a failed update');
  });

  it('carries on when only pm2 save fails', () => {
    const r = update({ env: { PM2_SAVE_FAILS: '1' } });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.head, newHead);
    assert.match(r.out, /WARNING: pm2 save failed/);
  });
});
