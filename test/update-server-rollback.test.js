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
