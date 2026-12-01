'use strict';
// START.bat runs at every boot (autostart.bat). It pulls origin/main, installs
// and starts pm2 — and used to do so with no preflight, although the webhook
// deploy (scripts/deploy-chain.js) and update_server.sh both run one. A commit
// the webhook's preflight had refused, and rolled back, was then started at
// the next reboot, migrations and all. And a `git reset --hard` that failed
// halfway printed a warning and carried on with a tree that was neither
// version.
//
// START.bat cannot be run here: it starts pm2 and kills whatever holds the
// port. So this reads it as text and pins the order of the steps that matter.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const BAT = fs.readFileSync(path.join(ROOT, 'START.bat'), 'utf8');

// Without its comments, so a REM that mentions a command does not count.
const CODE = BAT.split(/\r?\n/)
  .filter((line) => !/^\s*REM\b/i.test(line))
  .join('\n');

const PHASE2 = CODE.indexOf('cd /d "%~2"');
const PHASE1_CODE = CODE.slice(0, PHASE2);
const PHASE2_CODE = CODE.slice(PHASE2);

function at(haystack, needle, what) {
  const i = typeof needle === 'string' ? haystack.indexOf(needle) : haystack.search(needle);
  assert.ok(i !== -1, what + ' is missing from START.bat');
  return i;
}

describe('START.bat, phase 1: the update', () => {
  it('has both phases, as the tests below assume', () => {
    assert.ok(PHASE2 > 0, 'the Phase 2 entry `cd /d "%~2"` is gone');
  });

  it('notes the running commit before it fetches', () => {
    const capture = at(PHASE1_CODE, /git rev-parse HEAD[^\n]*\) do set "PREV_HEAD=/, 'capturing PREV_HEAD');
    const fetch = at(PHASE1_CODE, 'git fetch origin', 'git fetch');
    assert.ok(capture < fetch, 'PREV_HEAD has to be read before the fetch and reset');
  });

  it('puts the previous commit back when the reset fails, instead of carrying on', () => {
    const reset = at(PHASE1_CODE, 'git reset --hard origin/main', 'the update reset');
    const back = at(PHASE1_CODE, 'git reset --hard !PREV_HEAD!', 'the reset back to PREV_HEAD');
    assert.ok(reset < back);
    assert.doesNotMatch(PHASE1_CODE, /git reset had errors[^\n]*Continuing with local code/);
  });

  it('does not start a tree that is neither version', () => {
    // When even the reset back fails, phase 2 is not launched at all.
    const broken = at(PHASE1_CODE, 'set "UPDATE_BROKEN=1"', 'marking a broken update');
    const gate = at(PHASE1_CODE, 'if "!UPDATE_BROKEN!"=="1" (', 'the check before the relaunch');
    const relaunch = at(PHASE1_CODE, '--relaunched "%~dp0"', 'the relaunch');
    assert.ok(broken < gate && gate < relaunch, 'the relaunch is not behind the UPDATE_BROKEN check');
  });

  it('calls no label in phase 1, where the reset may just have rewritten this file', () => {
    assert.doesNotMatch(PHASE1_CODE, /call :/);
  });
});

describe('START.bat, phase 2: the preflight', () => {
  const install = at(PHASE2_CODE, 'call npm install --omit=dev', 'npm install');
  const backup = at(PHASE2_CODE, 'scripts\\backup-db.js', 'the snapshot');
  const preflight = at(
    PHASE2_CODE,
    'node "scripts\\preflight.js" --quiet --db "!PREFLIGHT_DB!"',
    'the preflight, called as deploy-chain.js calls it'
  );
  const start = at(PHASE2_CODE, 'call pm2 start server.js', 'pm2 start');
  const done = at(PHASE2_CODE, /^:preflight_done$/m, 'the :preflight_done label');

  it('runs after the install and the snapshot, before pm2 starts anything', () => {
    assert.ok(install < preflight, 'preflight runs before npm install');
    assert.ok(backup < preflight, 'preflight runs before the snapshot is taken');
    assert.ok(preflight < done && done < start, 'pm2 can start before the preflight has decided');
  });

  it('checks against the snapshot it has just taken, when there is one', () => {
    assert.match(PHASE2_CODE, /if "!BACKUP_OK!"=="1" set "PREFLIGHT_DB=!BACKUP_FILE!"/);
  });

  it('runs when the update moved the tree to another commit', () => {
    const skipSame = at(
      PHASE2_CODE,
      'if "!HEAD_NOW!"=="!PREV_HEAD!" goto :preflight_done',
      'the unchanged-commit skip'
    );
    assert.ok(skipSame < preflight);
    assert.match(PHASE2_CODE, /git rev-parse HEAD[^\n]*\) do set "HEAD_NOW=/);
  });

  it('on failure puts back the previous commit, reinstalls, and starts that', () => {
    const rc = at(PHASE2_CODE, 'set "PREFLIGHT_RC=!errorlevel!"', 'reading the preflight exit code');
    const passed = at(PHASE2_CODE, 'if "!PREFLIGHT_RC!"=="0" (', 'the pass check');
    const back = PHASE2_CODE.indexOf('git reset --hard !PREV_HEAD!', passed);
    assert.ok(back !== -1, 'no reset to PREV_HEAD after a failed preflight');
    const reinstall = PHASE2_CODE.indexOf('call npm install --omit=dev', back);
    assert.ok(preflight < rc && rc < passed && passed < back, 'the rollback is not behind the preflight check');
    assert.ok(reinstall !== -1 && reinstall < done, 'no npm install after the rollback');
    assert.ok(done < start, 'the rolled-back commit is not the one started');
  });

  it('refuses to start when the rollback itself fails', () => {
    const back = PHASE2_CODE.indexOf('git reset --hard !PREV_HEAD!');
    const tail = PHASE2_CODE.slice(back, done);
    assert.match(tail, /git reset --hard !PREV_HEAD! <nul\nif !errorlevel! neq 0 \([^)]*?exit \/b 1\n\)/s);
  });
});
