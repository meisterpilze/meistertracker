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
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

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

// Step 3, the snapshot before the update. Two ways it lost one:
//
// - Without PowerShell the timestamp fell back to the fixed word "backup".
//   backup-db.js refuses a file that exists, so from the second such run on
//   it failed every time and `copy /y` wrote over the previous snapshot.
// - The raw copy took meistertracker.db alone while the old server still ran
//   in WAL mode, leaving out everything committed since the last checkpoint.
describe('START.bat, step 3: the snapshot', () => {
  const step3 = at(PHASE2_CODE, 'echo [3/5] Backing up data...', 'step 3');
  const step3End = at(PHASE2_CODE, 'set "PREFLIGHT_DB=', 'the preflight after step 3');
  const STEP3 = PHASE2_CODE.slice(step3, step3End);

  it('falls back to DATE and TIME, made safe for a file name, not to a fixed name', () => {
    const ps = at(STEP3, 'Get-Date -Format yyyyMMdd_HHmmss', 'the PowerShell timestamp');
    const fallback = at(STEP3, 'if not defined TIMESTAMP set "TIMESTAMP=!DATE!_!TIME!"', 'the DATE/TIME fallback');
    assert.ok(ps < fallback);
    for (const ch of ['/', ':', ' ', '.', ',']) {
      assert.ok(STEP3.includes('set "TIMESTAMP=!TIMESTAMP:' + ch + '='), 'TIMESTAMP keeps "' + ch + '" from DATE/TIME');
    }
  });

  it('picks a name that is not taken before any attempt writes to it', () => {
    const counter = at(
      STEP3,
      /for \/l %%N in \(1,1,\d+\) do if exist "!BACKUP_FILE!" set "BACKUP_FILE=backups\\meistertracker_!TIMESTAMP!_%%N\.db"/,
      'the counter for a taken name'
    );
    const taken = at(STEP3, ') else if exist "!BACKUP_FILE!" (', 'the refusal when every name is taken');
    const node = at(STEP3, 'node "scripts\\backup-db.js"', 'backup-db.js');
    assert.ok(counter < taken && taken < node);
  });

  it('copies the -wal and -shm files beside a raw copy, and says it is one', () => {
    const raw = at(STEP3, 'copy /y "meistertracker.db" "!BACKUP_FILE!"', 'the raw copy');
    const block = STEP3.slice(STEP3.lastIndexOf('if "!BACKUP_OK!"=="0" (', raw));
    assert.match(block, /copy \/y "meistertracker\.db-wal" "!BACKUP_FILE!-wal"/);
    assert.match(block, /copy \/y "meistertracker\.db-shm" "!BACKUP_FILE!-shm"/);
    assert.match(block, /WARNING: [^\n]*RAW COPY/);
  });

  // The block itself, run by cmd.exe in a scratch folder with no
  // scripts\backup-db.js, so it ends in the raw copy every time.
  it(
    'run twice under one timestamp, keeps both snapshots',
    { skip: process.platform !== 'win32' && 'needs cmd.exe' },
    () => {
      const lines = BAT.split(/\r?\n/);
      const from = lines.findIndex((l) => l.includes('echo [3/5] Backing up data...'));
      const to = lines.findIndex((l, i) => i > from && l.includes('---- Preflight'));
      assert.ok(from > 0 && to > from);
      const block = lines
        .slice(from, to)
        // A fixed clock reading, as two runs within one second, or two without
        // PowerShell under the old fallback, would get.
        .map((l) => (/powershell -NoProfile -Command "Get-Date/.test(l) ? 'set "TIMESTAMP=20260101_000000"' : l));

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-startbat-backup-'));
      try {
        const bat = path.join(dir, 'step3.bat');
        fs.writeFileSync(
          bat,
          ['@echo off', 'setlocal enabledelayedexpansion', 'cd /d "%~dp0"', ...block, ''].join('\r\n')
        );
        const run = (db, wal) => {
          fs.writeFileSync(path.join(dir, 'meistertracker.db'), db);
          fs.writeFileSync(path.join(dir, 'meistertracker.db-wal'), wal);
          const r = spawnSync('cmd.exe', ['/d', '/c', bat], { encoding: 'utf8', windowsHide: true });
          assert.equal(r.status, 0, r.stdout + r.stderr);
          return r.stdout;
        };
        const out = run('first', 'first-wal');
        run('second', 'second-wal');
        assert.match(out, /RAW COPY/);

        const backups = path.join(dir, 'backups');
        const read = (f) => fs.readFileSync(path.join(backups, f), 'utf8');
        assert.equal(read('meistertracker_20260101_000000.db'), 'first', 'the second run wrote over the first');
        assert.equal(read('meistertracker_20260101_000000.db-wal'), 'first-wal');
        assert.equal(read('meistertracker_20260101_000000_1.db'), 'second');
        assert.equal(read('meistertracker_20260101_000000_1.db-wal'), 'second-wal');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );
});

// Step 5, the check after the start. One look at `pm2 show` three seconds in
// read "online" through a crash loop: pm2 restarts a crashing server at once,
// and the server takes several seconds to start. So the stable tag moved to a
// commit that never came up. The restart count is what moves
// (scripts/pm2-state.js, test/pm2-state.test.js).
describe('START.bat, step 5: did the server stay up', () => {
  const before = at(PHASE2_CODE, 'set "PM2_RESTARTS_BEFORE=!PM2_RESTARTS!"', 'the count before the start');
  const start = at(PHASE2_CODE, 'call pm2 start server.js', 'pm2 start');
  const wait = at(PHASE2_CODE, 'ping -n !PM2_PINGS! 127.0.0.1', 'the wait');
  const crashed = at(PHASE2_CODE, 'ERROR: Server process crashed on startup', 'the crash branch');
  const tag = at(PHASE2_CODE, 'git tag -f stable HEAD', 'tagging stable');

  it('reads the count before the start, and again after a wait, before it tags stable', () => {
    const lookBefore = PHASE2_CODE.lastIndexOf('call :pm2_state', before);
    const lookAfter = PHASE2_CODE.indexOf('call :pm2_state', wait);
    assert.ok(
      lookBefore !== -1 && lookBefore < before && before < start,
      'the count is not read right before the start'
    );
    assert.ok(start < wait && wait < lookAfter && lookAfter < crashed && crashed < tag);
    const verdict = PHASE2_CODE.slice(lookAfter, crashed);
    assert.match(verdict, /if not "!PM2_STATUS!"=="online" set "STAYED_UP=0"/);
    assert.match(verdict, /if !PM2_RESTARTS! gtr !PM2_RESTARTS_BEFORE! set "STAYED_UP=0"/);
    assert.doesNotMatch(
      PHASE2_CODE,
      /ping -n 4 127\.0\.0\.1/,
      'a look three seconds in misses a crash during start-up'
    );
  });

  it('waits long enough for the server to have started', () => {
    assert.match(PHASE2_CODE, /if not defined PM2_STARTUP_WAIT set "PM2_STARTUP_WAIT=30"/);
  });

  // The label, run by cmd.exe against a stand-in for pm2.
  it('reads status and count through pm2 jlist', { skip: process.platform !== 'win32' && 'needs cmd.exe' }, () => {
    const lines = BAT.split(/\r?\n/);
    const from = lines.findIndex((l) => l === ':pm2_state');
    const to = lines.findIndex((l, i) => i > from && l === 'exit /b 0');
    assert.ok(from > 0 && to > from);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-startbat-pm2-'));
    try {
      fs.mkdirSync(path.join(dir, 'scripts'));
      fs.copyFileSync(path.join(ROOT, 'scripts', 'pm2-state.js'), path.join(dir, 'scripts', 'pm2-state.js'));
      fs.writeFileSync(
        path.join(dir, 'pm2.cmd'),
        ['@echo off', 'if "%1"=="jlist" type "%~dp0jlist.txt"', 'if "%1"=="show" type "%~dp0show.txt"', ''].join('\r\n')
      );
      const bat = path.join(dir, 'state.bat');
      fs.writeFileSync(
        bat,
        [
          '@echo off',
          'setlocal enabledelayedexpansion',
          'cd /d "%~dp0"',
          'set "PM2_PROCESS_NAME=meisterpilze"',
          'call :pm2_state',
          'echo STATE !PM2_STATUS! !PM2_RESTARTS!',
          'exit /b 0',
          ...lines.slice(from, to + 1),
          ''
        ].join('\r\n')
      );
      const run = (jlist) => {
        fs.writeFileSync(path.join(dir, 'jlist.txt'), jlist);
        const r = spawnSync('cmd.exe', ['/d', '/c', bat], {
          encoding: 'utf8',
          windowsHide: true,
          env: { ...process.env, PATH: [dir, path.dirname(process.execPath), process.env.PATH].join(path.delimiter) }
        });
        assert.equal(r.status, 0, r.stdout + r.stderr);
        return r.stdout.split(/\r?\n/).find((l) => l.startsWith('STATE '));
      };
      const entry = (status, restarts) =>
        JSON.stringify([{ name: 'meisterpilze', pm2_env: { status, restart_time: restarts } }]);
      assert.equal(run('[PM2] Spawning PM2 daemon\r\n' + entry('online', 3) + '\r\n'), 'STATE online 3');
      assert.equal(run('[]\r\n'), 'STATE missing 0');

      // A tree from before the helper: the status alone.
      fs.rmSync(path.join(dir, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'show.txt'), '| status | online |\r\n');
      assert.equal(run(''), 'STATE online 0');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Step 2, the install. After an update it failed with the new commit checked
// out and exited: at boot that left no server at all, and autostart.bat ended
// in `exit /b 0`, so the scheduled task took the run for a success and its
// restart settings never applied.
describe('START.bat, step 2: a failed install', () => {
  const install = at(PHASE2_CODE, 'call npm install --omit=dev', 'npm install');
  const done = at(PHASE2_CODE, /^:install_done$/m, 'the :install_done label');
  const STEP2 = PHASE2_CODE.slice(install, done);

  it('puts back the running commit, reinstalls, and goes on to start it', () => {
    const passed = at(STEP2, 'if !errorlevel! equ 0 goto :install_done', 'the pass check');
    const back = at(STEP2, 'git reset --hard !PREV_HEAD! <nul', 'the reset to PREV_HEAD');
    const reinstall = STEP2.indexOf('call npm install --omit=dev', back);
    assert.ok(passed < back && back < reinstall, 'no reinstall after the reset');
    const backup = at(PHASE2_CODE, 'scripts\\backup-db.js', 'the snapshot');
    const start = at(PHASE2_CODE, 'call pm2 start server.js', 'pm2 start');
    assert.ok(done < backup && backup < start);
  });

  it('stops only when there is nothing to go back to, or going back failed', () => {
    const exits = STEP2.split('\n').filter((l) => /exit \/b/.test(l));
    assert.deepEqual(
      exits.map((l) => l.trim()),
      ['if not defined PREV_HEAD exit /b 1', 'if "!HEAD_NOW!"=="!PREV_HEAD!" exit /b 1', 'exit /b 1', 'exit /b 1']
    );
    assert.match(STEP2, /git reset --hard !PREV_HEAD! <nul\nif !errorlevel! neq 0 \([^)]*?exit \/b 1\n\)/s);
  });

  it('leaves the preflight to the commit the update brought, not the one put back', () => {
    // The preflight runs only when HEAD is not PREV_HEAD, which after the
    // rollback it is.
    const pre = at(PHASE2_CODE, 'if "!HEAD_NOW!"=="!PREV_HEAD!" goto :preflight_done', 'the unchanged-commit skip');
    assert.ok(done < pre);
  });

  it('autostart.bat hands START.bat’s exit code to the scheduled task', () => {
    const AUTO = fs
      .readFileSync(path.join(ROOT, 'autostart.bat'), 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim() && !/^\s*REM\b/i.test(l));
    assert.equal(AUTO.at(-2), 'call "%~dp0START.bat" <NUL');
    assert.equal(AUTO.at(-1), 'exit /b %errorlevel%');
  });

  // The block itself, by cmd.exe, with a stand-in npm that fails its first
  // install and a stand-in git. The stand-in is a .cmd, and a batch file that
  // names another one without `call` never comes back from it; the real git
  // is an .exe, so the test adds the `call`.
  it('runs the rollback and carries on', { skip: process.platform !== 'win32' && 'needs cmd.exe' }, () => {
    const lines = BAT.split(/\r?\n/);
    const from = lines.findIndex((l) => l.includes('echo [2/5] Installing dependencies...'));
    const to = lines.findIndex((l, i) => i > from && l === ':install_done');
    assert.ok(from > 0 && to > from);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-startbat-install-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'npm.cmd'),
        [
          '@echo off',
          '>>"%~dp0calls.txt" echo npm %*',
          'if exist "%~dp0npm-failed" exit /b 0',
          'type nul > "%~dp0npm-failed"',
          'exit /b 1',
          ''
        ].join('\r\n')
      );
      fs.writeFileSync(
        path.join(dir, 'git.cmd'),
        ['@echo off', '>>"%~dp0calls.txt" echo git %*', 'if "%1"=="rev-parse" echo newcommit', 'exit /b 0', ''].join(
          '\r\n'
        )
      );
      const bat = path.join(dir, 'step2.bat');
      fs.writeFileSync(
        bat,
        [
          '@echo off',
          'setlocal enabledelayedexpansion',
          'cd /d "%~dp0"',
          'set "PREV_HEAD=oldcommit"',
          ...lines.slice(from, to + 1).map((l) => l.replace(/^(\s*)git /, '$1call git ')),
          'echo REACHED THE SNAPSHOT',
          'exit /b 0',
          ''
        ].join('\r\n')
      );
      const r = spawnSync('cmd.exe', ['/d', '/c', bat], {
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, PATH: [dir, process.env.PATH].join(path.delimiter) }
      });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /REACHED THE SNAPSHOT/);
      const calls = fs
        .readFileSync(path.join(dir, 'calls.txt'), 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      assert.deepEqual(calls, [
        'npm install --omit=dev',
        'git rev-parse HEAD',
        'git reset --hard oldcommit',
        'npm install --omit=dev'
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The lock shared with the webhook deploy and update_server.sh
// (scripts/deploy-lock.js). A START.bat run during a webhook deploy reset and
// reinstalled the checkout under the chain, and its pm2 restart ended the
// chain half-way.
describe('START.bat: one update of the checkout at a time', () => {
  const take = at(PHASE1_CODE, 'node "scripts\\deploy-lock.js" take START.bat !START_PID!', 'taking the lock');
  const fetch = at(PHASE1_CODE, 'git fetch origin', 'git fetch');
  const reset = at(PHASE1_CODE, 'git reset --hard origin/main', 'the update reset');

  it('takes the lock before it fetches, and touches nothing while another update holds it', () => {
    assert.ok(take < fetch && fetch < reset);
    const busy = at(PHASE1_CODE, 'if !errorlevel! equ 1 set "DEPLOY_BUSY=1"', 'noting a held lock');
    const gate = at(PHASE1_CODE, 'if "!DEPLOY_BUSY!"=="1" (', 'the check before the fetch');
    assert.ok(take < busy && busy < gate && gate < fetch);
    // Phase 2, which restarts pm2, is not launched either.
    const noStart = PHASE1_CODE.indexOf('if "!DEPLOY_BUSY!"=="1" (', fetch);
    const relaunch = at(PHASE1_CODE, '--relaunched "%~dp0"', 'the relaunch');
    assert.ok(noStart > fetch && noStart < relaunch, 'Phase 2 is launched while another update holds the lock');
  });

  it('holds it by this window’s own process id, read by a node it runs itself', () => {
    // Under for /f node's parent would be a cmd.exe of its own that exits at
    // once, and the lock would be stale the moment it was taken.
    const pid = at(PHASE1_CODE, 'node -p "process.ppid" > "!PID_FILE!"', 'reading the process id');
    assert.ok(pid < take);
    assert.doesNotMatch(PHASE1_CODE, /for \/f[^\n]*deploy-lock\.js/);
  });

  it('gives it back once the server is up, and at the end in any case', () => {
    const release = 'node "scripts\\deploy-lock.js" release !START_PID!';
    const inPhase2 = at(PHASE2_CODE, release, 'the release in Phase 2');
    const tag = at(PHASE2_CODE, 'git tag -f stable HEAD', 'tagging stable');
    const pause = PHASE2_CODE.indexOf('pause', inPhase2);
    assert.ok(tag < inPhase2 && inPhase2 < pause, 'the lock is held while the window waits for a key');
    const inPhase1 = at(PHASE1_CODE, release, 'the release in Phase 1');
    const end = at(PHASE1_CODE, 'if !RC! neq 0 ( pause )', 'the end of Phase 1');
    assert.ok(inPhase1 < end);
  });

  // The block itself, by cmd.exe: the lock has to name the cmd.exe that runs
  // the batch file, or it is stale at once.
  it(
    'names the cmd.exe running the batch file as the holder',
    { skip: process.platform !== 'win32' && 'needs cmd.exe' },
    () => {
      const lines = BAT.split(/\r?\n/);
      const from = lines.findIndex((l) => l.trim() === 'if exist "scripts\\deploy-lock.js" (');
      const to = lines.findIndex((l, i) => i > from && l.trim() === ')');
      assert.ok(from > 0 && to > from);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-startbat-lock-'));
      try {
        fs.mkdirSync(path.join(dir, 'scripts'));
        fs.copyFileSync(path.join(ROOT, 'scripts', 'deploy-lock.js'), path.join(dir, 'scripts', 'deploy-lock.js'));
        const bat = path.join(dir, 'lock.bat');
        fs.writeFileSync(
          bat,
          [
            '@echo off',
            'setlocal enabledelayedexpansion',
            'cd /d "%~dp0"',
            ...lines.slice(from, to + 1),
            // Still this cmd.exe, so the lock it holds is its own and alive.
            "node -e \"const l=require('./scripts/deploy-lock.js').read('data/deploy.lock'); process.exit(l && l.pid === process.ppid && String(l.pid) === process.argv[1] ? 0 : 3)\" !START_PID!",
            'if !errorlevel! neq 0 exit /b 3',
            'node "scripts\\deploy-lock.js" take START.bat 1',
            'if !errorlevel! neq 1 exit /b 4',
            'node "scripts\\deploy-lock.js" release !START_PID!',
            'if exist "data\\deploy.lock" exit /b 5',
            'exit /b 0',
            ''
          ].join('\r\n')
        );
        const r = spawnSync('cmd.exe', ['/d', '/c', bat], { encoding: 'utf8', windowsHide: true });
        assert.equal(r.status, 0, r.stdout + r.stderr);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );
});
