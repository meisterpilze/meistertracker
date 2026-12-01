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
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const SH = fs.readFileSync(path.join(__dirname, '..', 'update_server.sh'), 'utf8');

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
    const online = at(update, "grep -qi 'online'", 'the online check');
    const tag = at(update, 'git tag -f stable HEAD', 'tagging stable');
    assert.ok(online < tag);
  });
});
