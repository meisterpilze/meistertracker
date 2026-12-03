@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"
title Meistertracker

REM ============================================================
REM  Phase 1 (outer wrapper): Update code from git FIRST, then
REM  copy the now-updated START.bat to a temp file and re-execute
REM  from there. This ensures the temp copy always has the latest
REM  code, and git reset can never corrupt the running script.
REM ============================================================
if not "%~1"=="--relaunched" (
    echo.
    echo  ========================================
    echo    Meistertracker
    echo  ========================================
    echo.
    echo [1/5] Updating code from git...
    set "IS_WORKTREE=0"
    set "PREV_HEAD="
    set "UPDATE_BROKEN="
    set "START_PID="
    set "DEPLOY_BUSY="
    where git >nul 2>&1
    if !errorlevel! equ 0 (
        set "GIT_DIR_VAL="
        for /f "tokens=*" %%G in ('git rev-parse --git-dir 2^>nul') do set "GIT_DIR_VAL=%%G"
        if defined GIT_DIR_VAL (
            set "WKT_CHECK=!GIT_DIR_VAL:.git/worktrees/=!"
            if not "!WKT_CHECK!"=="!GIT_DIR_VAL!" set "IS_WORKTREE=1"
        )
        if "!IS_WORKTREE!"=="1" (
            REM Auto-configure so a worktree run lives alongside prod:
            REM   - different PORT (default 3001) so prod on 3000 keeps serving
            REM   - different PM2 name so 'pm2 delete' won't touch prod
            REM   - WORKTREE_MODE flag so the server can render a UI warning
            REM Env vars set here are inherited by the Phase 2 temp copy via cmd /c.
            if not defined PORT set "PORT=3001"
            REM Always append -worktree so forks with a custom PM2_PROCESS_NAME
            REM still get isolation. Skip if already suffixed (re-entrant runs).
            if not defined PM2_PROCESS_NAME (
                set "PM2_PROCESS_NAME=meisterpilze-worktree"
            ) else (
                set "PM2_NAME_TAIL=!PM2_PROCESS_NAME:~-9!"
                if not "!PM2_NAME_TAIL!"=="-worktree" set "PM2_PROCESS_NAME=!PM2_PROCESS_NAME!-worktree"
            )
            set "WORKTREE_MODE=1"
            echo.
            echo  +------------------------------------------+
            echo  ^|  Running in git worktree                 ^|
            echo  ^|  Git pull will be skipped                ^|
            echo  +------------------------------------------+
            echo   -^> Port:     !PORT!
            echo   -^> PM2 name: !PM2_PROCESS_NAME!
            echo   -^> Production on port 3000 will NOT be touched.
        ) else if exist ".git" (
            REM The commit running before this update. Phase 2 puts it back
            REM when the new one fails the preflight, and so does a reset that
            REM fails halfway: git reset --hard can stop with some files
            REM rewritten and others not ^(a locked file^), and a tree like that
            REM is neither version. Phase 2 inherits PREV_HEAD through cmd /c.
            REM No `call :label` in here: the reset may just have rewritten
            REM this very file, and cmd looks a label up in the file on disk.
            REM This whole block was read before it started, so it is safe.
            set "PREV_HEAD="
            for /f "tokens=*" %%H in ('git rev-parse HEAD 2^>nul') do set "PREV_HEAD=%%H"
            REM One update of this checkout at a time: the webhook deploy,
            REM update_server.sh and this script each take data\deploy.lock
            REM first ^(scripts\deploy-lock.js^). This window holds it, by its
            REM process id, which node reads as its parent's; Phase 2 inherits
            REM START_PID and gives the lock back once the server is up, and the
            REM end of Phase 1 gives it back in any case. node runs directly
            REM here, not under for /f, whose own cmd.exe would be the parent.
            if exist "scripts\deploy-lock.js" (
                set "PID_FILE=%TEMP%\meisterpilze_pid_%RANDOM%.txt"
                node -p "process.ppid" > "!PID_FILE!" 2>nul
                set /p START_PID=<"!PID_FILE!"
                del "!PID_FILE!" >nul 2>&1
                node "scripts\deploy-lock.js" take START.bat !START_PID!
                if !errorlevel! equ 1 set "DEPLOY_BUSY=1"
            )
            if "!DEPLOY_BUSY!"=="1" (
                echo  -^> Not touching this folder while that update runs.
            ) else (
                git fetch origin >nul 2>&1
                if !errorlevel! equ 0 (
                    git reset --hard origin/main <nul 2>&1
                    if !errorlevel! neq 0 (
                        echo  WARNING: git reset had errors ^(locked files?^).
                        if defined PREV_HEAD (
                            echo  -^> Putting back the commit that was running: !PREV_HEAD!
                            git reset --hard !PREV_HEAD! <nul 2>&1
                            if !errorlevel! neq 0 set "UPDATE_BROKEN=1"
                        ) else (
                            set "UPDATE_BROKEN=1"
                        )
                    )
                ) else (
                    echo  WARNING: git fetch failed. Continuing with local code.
                )
            )
        ) else (
            echo  WARNING: No .git directory found ^(ZIP download?^). Auto-update disabled.
            echo  For auto-updates, re-download with: git clone https://github.com/meisterpilze/meistertracker.git
        )
    ) else (
        echo  WARNING: Git not found, skipping code update.
    )
    REM Another update is running: starting the server here would restart it
    REM under that update, half-way.
    REM A failed update that could not be put back either leaves a tree that
    REM is neither version. Starting that would run code nobody wrote.
    if "!DEPLOY_BUSY!"=="1" (
        echo.
        echo  ERROR: another update of this folder is running ^(see above^). Not
        echo  starting anything while it runs. Run START.bat again once it is done.
        set "RC=1"
    ) else if "!UPDATE_BROKEN!"=="1" (
        echo.
        echo  ERROR: the update stopped halfway and the previous commit could not
        echo  be put back. The files are a mix of two versions; not starting them.
        echo  Close whatever holds files in this folder ^(an editor, a second
        echo  window^) and run START.bat again, or by hand:
        echo      git reset --hard origin/main
        set "RC=1"
    ) else (
        REM Now copy the (possibly updated) START.bat to temp and run from there
        set "TMPBAT=%TEMP%\meisterpilze_start_%RANDOM%.bat"
        copy /y "%~f0" "!TMPBAT!" >nul
        cmd /c ""!TMPBAT!" --relaunched "%~dp0""
        set "RC=!errorlevel!"
        del "!TMPBAT!" >nul 2>&1
    )
    if defined START_PID if not "!DEPLOY_BUSY!"=="1" if exist "scripts\deploy-lock.js" node "scripts\deploy-lock.js" release !START_PID!
    if !RC! neq 0 ( pause )
    exit /b !RC!
)

REM ============================================================
REM  Phase 2 (temp copy): Everything after git update
REM ============================================================
cd /d "%~2"

REM ---- Configuration ----
REM Override via env to run multiple instances under distinct PM2 names
REM or to match a fork's branding. Must match the value server.js reads
REM from PM2_PROCESS_NAME.
if not defined PM2_PROCESS_NAME set "PM2_PROCESS_NAME=meisterpilze"
if not defined PORT set "PORT=3000"
set "NEED_PATH_REFRESH=0"

REM ---- Drop administrator rights before anything can start pm2 ----
REM
REM pm2's daemon, its pipe and the server it starts all inherit the token of
REM whatever starts pm2 first. Started with administrator rights, they belong
REM to Administrators, and an ordinary window can then neither stop the server
REM nor send pm2 a command: taskkill is refused, and pm2 fails with
REM "connect EPERM //./pipe/rpc.sock".
REM
REM The boot task is where that comes from. It runs this script through an
REM S4U logon, and Windows does not apply a task's RunLevel to S4U: registered
REM Limited, the boot run still gets the full administrator token. So neither
REM re-registering the task nor asking the scheduler to end it could help --
REM and the task had long finished anyway, leaving pm2 behind.
REM
REM A run that finds itself elevated therefore hands itself to
REM scripts\unelevated.ps1, which runs it again as a standard user. Not when
REM Node.js or Git is missing: installing those is the one thing here that
REM does need administrator rights.
REM
REM The second run deletes the marker file first thing. If it is still there
REM afterwards, the helper never got as far as starting it -- and this run
REM carries on with its rights rather than leave the machine without a server.
REM
REM Keep `exit /b` the last command of every block it sits in. Anything after
REM it in the same block, even a line that never runs, makes cmd /c exit 0 --
REM and then Phase 1 takes a failed second run for a good one and does not
REM stop to show the error.
set "SELF=%~f0"
set "HERE=%~2"
if "%~3"=="--unelevated" (
    if defined UNELEVATED_MARK del "!UNELEVATED_MARK!" >nul 2>&1
) else (
    call :check_admin
    if !errorlevel! equ 0 (
        call :check_node
        if !errorlevel! equ 0 call :check_git
        if !errorlevel! equ 0 (
            set "UNELEVATED_ARGS=/d /c ""!SELF!" --relaunched "!HERE!" --unelevated""
            set "UNELEVATED_MARK=!TEMP!\meisterpilze_unelevated_!RANDOM!.mark"
            type nul > "!UNELEVATED_MARK!"
            powershell -NoProfile -ExecutionPolicy Bypass -File "!HERE!scripts\unelevated.ps1"
            set "UNELEVATED_RC=!errorlevel!"
            if exist "!UNELEVATED_MARK!" (
                del "!UNELEVATED_MARK!" >nul 2>&1
                echo  WARNING: could not drop administrator rights; continuing with them.
            ) else (
                exit /b !UNELEVATED_RC!
            )
        )
    )
)

REM ============================================================
REM  Check and auto-install prerequisites
REM ============================================================

REM ---- Check for admin rights (needed for winget installs) ----
call :check_admin
if !errorlevel! neq 0 (
    call :check_node
    if !errorlevel! neq 0 (
        echo.
        echo  ERROR: Node.js is missing and this terminal is not running as Administrator.
        echo  winget install requires admin rights. Please right-click START.bat
        echo  and choose "Run as administrator", then try again.
        echo.
        exit /b 1
    )
)

where winget >nul 2>&1
if !errorlevel! neq 0 (
    set "HAS_WINGET=0"
) else (
    set "HAS_WINGET=1"
)

REM ---- Check / Install Node.js ----
call :check_node
if !errorlevel! neq 0 (
    echo.
    echo  Node.js is not installed.
    if "!HAS_WINGET!"=="1" (
        echo  Installing Node.js automatically via winget...
        echo.
        winget install OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
        if !errorlevel! neq 0 (
            echo.
            echo  ERROR: Automatic Node.js installation failed.
            echo  Please install manually from https://nodejs.org
            exit /b 1
        )
        set "NEED_PATH_REFRESH=1"
    ) else (
        echo  ERROR: Cannot auto-install ^(winget not available^).
        echo  Please install Node.js manually from https://nodejs.org
        echo  Then run this script again.
        echo.
        exit /b 1
    )
)

REM ---- Check / Install Git ----
call :check_git
if !errorlevel! neq 0 (
    echo.
    echo  Git is not installed.
    if "!HAS_WINGET!"=="1" (
        echo  Installing Git automatically via winget...
        echo.
        winget install Git.Git --accept-source-agreements --accept-package-agreements
        if !errorlevel! neq 0 (
            echo.
            echo  ERROR: Automatic Git installation failed.
            echo  Please install manually from https://git-scm.com
            exit /b 1
        )
        set "NEED_PATH_REFRESH=1"
    ) else (
        echo  WARNING: Git not available.
    )
)

REM ---- Refresh PATH if we installed anything ----
if "!NEED_PATH_REFRESH!"=="1" (
    echo.
    echo  Refreshing system PATH...
    call :refresh_path
)

REM ---- Verify Node.js is now available ----
call :check_node
if !errorlevel! neq 0 (
    echo.
    echo  ERROR: Node.js is still not found after installation.
    echo  Please close this window, open a NEW command prompt, and run START.bat again.
    echo  ^(Windows needs a new terminal to pick up the new PATH.^)
    echo.
    exit /b 1
)
for /f "tokens=*" %%v in ('node --version') do set "NODE_VER=%%v"
echo  -^> Node.js %NODE_VER% found.

REM ---- Ensure PM2 ----
call :check_pm2
if !errorlevel! neq 0 (
    echo  PM2 not found, installing globally...
    call npm install -g pm2
    if !errorlevel! neq 0 (
        echo  ERROR: Failed to install PM2.
        exit /b 1
    )
    call :refresh_path
)
call :check_pm2
if !errorlevel! neq 0 (
    echo  ERROR: PM2 is still not found after installation.
    echo  Please close this window, open a NEW command prompt, and run START.bat again.
    exit /b 1
)
REM The version comes from pm2's package.json, not from `pm2 --version`. Every
REM pm2 command, --version included, connects to the daemon first and starts
REM one when it cannot -- so with the boot instance's daemon out of reach, each
REM run left a second daemon behind that could never take over the pipe. Step 5
REM checks the daemon before the first pm2 command.
set "PM2_VER="
set "PM2_PKG="
for /f "delims=" %%P in ('where pm2.cmd 2^>nul') do if not defined PM2_PKG set "PM2_PKG=%%~dpPnode_modules\pm2\package.json"
if defined PM2_PKG if exist "!PM2_PKG!" (
    for /f "delims=" %%v in ('node -p "require(process.argv[1]).version" "!PM2_PKG!" 2^>nul') do set "PM2_VER=%%v"
)
if defined PM2_VER (
    echo  -^> PM2 !PM2_VER! found.
) else (
    echo  -^> PM2 found.
)

REM ============================================================
REM  Step 2: Install dependencies
REM ============================================================
echo.
echo [2/5] Installing dependencies...
call npm install --omit=dev
if !errorlevel! equ 0 goto :install_done
echo  ERROR: npm install failed.
REM When Phase 1 moved the tree to a new commit, that commit is checked out and
REM nothing of it runs yet. Stopping here left a rebooted machine without a
REM server, and with the new tree under an old server on a manual run. So, as
REM after a refused preflight below, put back the commit that was running
REM ^(PREV_HEAD^), reinstall its dependencies and start that. Without an update
REM there is nothing to go back to.
set "HEAD_NOW="
if defined PREV_HEAD for /f "tokens=*" %%H in ('git rev-parse HEAD 2^>nul') do set "HEAD_NOW=%%H"
if not defined PREV_HEAD exit /b 1
if "!HEAD_NOW!"=="!PREV_HEAD!" exit /b 1
echo  -^> Rolling back to the commit that was running: !PREV_HEAD!
git reset --hard !PREV_HEAD! <nul
if !errorlevel! neq 0 (
    echo  ERROR: rollback failed; the files may be a mix of two versions.
    echo  Not starting them. Close whatever holds files in this folder and run
    echo  START.bat again, or by hand: git reset --hard !PREV_HEAD!
    exit /b 1
)
call npm install --omit=dev
if !errorlevel! neq 0 (
    echo  ERROR: npm install failed after the rollback as well.
    exit /b 1
)
echo  -^> Rolled back. Starting the previous version; the new commit is still
echo     on origin/main and is tried again at the next start.
:install_done

REM ============================================================
REM  Step 3: Backup data
REM ============================================================
echo.
echo [3/5] Backing up data...
if not exist "backups" mkdir "backups"
set "TIMESTAMP="
for /f "tokens=*" %%T in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd_HHmmss"') do set "TIMESTAMP=%%T"
REM Without PowerShell the name used to be the fixed meistertracker_backup.db.
REM backup-db.js refuses a file that exists, so from the second such run on
REM every attempt failed and the raw copy overwrote the snapshot before it.
REM DATE and TIME are the fallback. Their format depends on the locale, so the
REM separators and spaces come out before the value goes into a file name.
if not defined TIMESTAMP set "TIMESTAMP=!DATE!_!TIME!"
set "TIMESTAMP=!TIMESTAMP:/=!"
set "TIMESTAMP=!TIMESTAMP:\=!"
set "TIMESTAMP=!TIMESTAMP::=!"
set "TIMESTAMP=!TIMESTAMP:.=!"
set "TIMESTAMP=!TIMESTAMP:,=!"
set "TIMESTAMP=!TIMESTAMP:-=!"
set "TIMESTAMP=!TIMESTAMP: =0!"
if not defined TIMESTAMP set "TIMESTAMP=backup"
REM Never write over a snapshot that is already there: a name that is taken
REM gets a counter. The rotation (scripts\rotate-backups.js) only deletes
REM names of the plain yyyyMMdd_HHmmss form, so these are kept, not lost.
set "BACKUP_FILE=backups\meistertracker_!TIMESTAMP!.db"
for /l %%N in (1,1,99) do if exist "!BACKUP_FILE!" set "BACKUP_FILE=backups\meistertracker_!TIMESTAMP!_%%N.db"
set "BACKUP_OK=0"
if not exist "meistertracker.db" (
    echo  -^> No meistertracker.db found, skipping backup.
) else if exist "!BACKUP_FILE!" (
    echo  -^> WARNING: no free snapshot name left for !TIMESTAMP!, no snapshot taken.
) else (
    REM node runs the server, so it is always here. The sqlite3 CLI is not:
    REM Git for Windows does not ship it, so the raw-copy branch below was not
    REM a fallback at all, it was the path that always ran. And `copy` takes
    REM meistertracker.db alone: in WAL mode that file is only as current as the
    REM last checkpoint, so every snapshot silently dropped whatever was still
    REM sitting in meistertracker.db-wal.
    node "scripts\backup-db.js" "meistertracker.db" "!BACKUP_FILE!" >nul 2>&1
    if !errorlevel! equ 0 (
        echo  -^> meistertracker.db backed up ^(WAL-consistent^).
        set "BACKUP_OK=1"
    )
    if "!BACKUP_OK!"=="0" (
        where sqlite3 >nul 2>&1
        if !errorlevel! equ 0 (
            sqlite3 meistertracker.db ".backup '!BACKUP_FILE!'" >nul 2>&1
            if !errorlevel! equ 0 (
                echo  -^> meistertracker.db backed up ^(WAL-consistent via sqlite3^).
                set "BACKUP_OK=1"
            )
        )
    )
    if "!BACKUP_OK!"=="0" (
        REM The last resort, taken while the old server is still running in WAL
        REM mode. meistertracker.db alone is only as current as the last
        REM checkpoint; what was committed since is in meistertracker.db-wal, so
        REM that goes beside the copy and SQLite applies it when the copy is
        REM opened. -shm too, though SQLite rebuilds it. The name was free a
        REM moment ago, so what /y can replace is only a half-written file from
        REM the attempts above. A raw copy of a live database is still not
        REM guaranteed to be consistent, and says so.
        if exist "meistertracker.db-wal" copy /y "meistertracker.db-wal" "!BACKUP_FILE!-wal" >nul
        if exist "meistertracker.db-shm" copy /y "meistertracker.db-shm" "!BACKUP_FILE!-shm" >nul
        copy /y "meistertracker.db" "!BACKUP_FILE!" >nul
        echo.
        echo  -^> WARNING: scripts\backup-db.js failed. This snapshot is a RAW COPY of the
        echo     live files, taken while the server was running:
        echo         !BACKUP_FILE!  ^(with -wal and -shm beside it^)
        echo     It may not be consistent. Keep the three files together; do not rely
        echo     on this one alone. Check that scripts\backup-db.js is present.
        echo.
    )
)
REM The photos are not zipped here any more. Every start zipped all of
REM data\photos again, onto this same disk, and no zip was ever deleted:
REM the same pictures piling up until the disk is full. The server keeps a
REM second copy under backups\photos as hard links, which cost no space, and
REM the USB stick backup copies each photo once. An update does not touch
REM photo files anyway; what it changes is the database, saved above.

REM ---- Preflight: the new version against a copy of the real data ----
REM
REM The webhook deploy (scripts\deploy-chain.js) and update_server.sh both run
REM scripts\preflight.js before they start new code; this script did not. A
REM commit the webhook's preflight had refused, and rolled back, was then
REM pulled and started here at the next reboot, migrations and all.
REM
REM So when Phase 1 moved the tree to a new commit, run the same check the
REM webhook runs, against the snapshot just taken. If it fails, put back the
REM commit that was running before the update ^(PREV_HEAD, from Phase 1^),
REM reinstall its dependencies and start that instead. When the commit did not
REM change there is nothing to go back to, and this is the code that already
REM ran; like the webhook, the check is for an update.
REM
REM Flags and goto rather than exit /b inside nested blocks: see the note on
REM `exit /b` above.
set "PREFLIGHT_RC=0"
set "HEAD_NOW="
if defined PREV_HEAD for /f "tokens=*" %%H in ('git rev-parse HEAD 2^>nul') do set "HEAD_NOW=%%H"
set "PREFLIGHT_DB=meistertracker.db"
if "!BACKUP_OK!"=="1" set "PREFLIGHT_DB=!BACKUP_FILE!"
if not defined PREV_HEAD goto :preflight_done
if "!HEAD_NOW!"=="!PREV_HEAD!" goto :preflight_done
if not exist "scripts\preflight.js" goto :preflight_done
if not exist "meistertracker.db" goto :preflight_done
echo  -^> Checking the new version against your data ^(preflight^)...
node "scripts\preflight.js" --quiet --db "!PREFLIGHT_DB!"
set "PREFLIGHT_RC=!errorlevel!"
if "!PREFLIGHT_RC!"=="0" (
    echo  -^> Preflight passed.
    goto :preflight_done
)
echo.
echo  WARNING: the new version did not pass the preflight ^(exit !PREFLIGHT_RC!^).
echo  -^> Rolling back to the commit that was running: !PREV_HEAD!
git reset --hard !PREV_HEAD! <nul
if !errorlevel! neq 0 (
    echo  ERROR: rollback failed; the files may be a mix of two versions.
    echo  Not starting them. Close whatever holds files in this folder and run
    echo  START.bat again, or by hand: git reset --hard !PREV_HEAD!
    exit /b 1
)
call npm install --omit=dev
if !errorlevel! neq 0 (
    echo  ERROR: npm install failed after the rollback.
    exit /b 1
)
echo  -^> Rolled back. Starting the previous version; the refused commit is
echo     still on origin/main and is tried again at the next start.
:preflight_done

REM ============================================================
REM  Step 4: Ensure TLS certificates
REM ============================================================
echo.
echo [4/5] Ensuring TLS certificates...
call :ensure_certs

REM ============================================================
REM  Step 5: Start / Restart server via PM2
REM ============================================================
echo.
echo [5/5] Starting server...

REM ---- Can this window send pm2 a command at all? ----
REM Every pm2 command connects to the daemon over a named pipe first. A daemon
REM started with administrator rights owns that pipe as Administrators, and
REM this window may then read it but not write to it: pm2 fails with
REM "connect EPERM //./pipe/rpc.sock" and a stack trace, which reads like the
REM application crashing, after starting a second daemon that can never take
REM the pipe over. So ask before the first pm2 command, and say what it is.
REM Worktree runs ask too -- there is one daemon per machine, and they use it.
set "PM2_ACCESS="
for /f "delims=" %%A in ('powershell -NoProfile -ExecutionPolicy Bypass -File "%CD%\scripts\pm2-access.ps1" 2^>nul') do set "PM2_ACCESS=%%A"
if "!PM2_ACCESS!"=="denied" (
    echo.
    echo  ERROR: pm2 runs with administrator rights, and this window has none.
    echo.
    echo  Every pm2 command from here is refused, so the server can be neither
    echo  stopped nor updated. Its daemon was started elevated: by the boot
    echo  task, before this script learned to drop those rights, or from a
    echo  window run as administrator.
    echo.
    echo  Once, in an Administrator PowerShell:
    echo      ^& "$env:APPDATA\npm\pm2.cmd" kill
    echo  then run this script again.
    echo.
    echo  If this is back after the next restart, the boot run could not drop
    echo  its rights. It wrote down why in %TEMP%\meistertracker-unelevated.log
    echo.
    pause
    exit /b 1
)

REM Match update_server.sh: always delete + start with --update-env so the
REM new process picks up any .env changes made since the last launch.
REM Through pm2 first, before anything is killed on the port: a process pm2
REM runs, killed from outside, is one pm2 starts straight back up.
call pm2 describe %PM2_PROCESS_NAME% >nul 2>&1
if !errorlevel! equ 0 (
    echo  -^> Process found, deleting for clean restart...
    call pm2 delete %PM2_PROCESS_NAME% >nul 2>&1
)

REM Then kill whatever else still holds our port, and look again rather than
REM assume: taskkill's refusal goes to nul, and a refused kill printed exactly
REM what a successful one does.
REM In worktree mode skip this entirely so a parallel run never reaches
REM across into the production instance on a different port.
if "%WORKTREE_MODE%"=="1" (
    echo  -^> Worktree mode: skipping stale-port cleanup ^(prod on 3000 untouched^).
) else (
    for /f "tokens=5" %%P in ('netstat -ano 2^>nul ^| findstr /r "0.0.0.0:%PORT%.*LISTENING"') do (
        echo  -^> Killing stale process on port %PORT% ^(PID %%P^)...
        taskkill /PID %%P /F >nul 2>&1
    )
    set "PORT_HOLDER="
    for /f "tokens=5" %%P in ('netstat -ano 2^>nul ^| findstr /r "0.0.0.0:%PORT%.*LISTENING"') do set "PORT_HOLDER=%%P"
    if defined PORT_HOLDER (
        set "HOLDER_NAME=unknown program"
        for /f "tokens=1 delims=," %%N in ('tasklist /FI "PID eq !PORT_HOLDER!" /FO CSV /NH 2^>nul') do set "HOLDER_NAME=%%~N"
        echo.
        echo  ERROR: port %PORT% is held by PID !PORT_HOLDER! ^(!HOLDER_NAME!^), and this window cannot stop it.
        echo.
        echo  It is not run by the pm2 this window talks to - that one was asked
        echo  first. To stop it, in an Administrator PowerShell:
        echo      Stop-Process -Id !PORT_HOLDER! -Force
        echo  then run this script again.
        echo.
        pause
        exit /b 1
    )
)

REM The restart count right before the start, to compare against below.
call :pm2_state
set "PM2_RESTARTS_BEFORE=!PM2_RESTARTS!"
echo  -^> Starting instance...
call pm2 start server.js --name %PM2_PROCESS_NAME% --update-env
call pm2 save >nul 2>&1

REM Then wait, and check it stayed up. pm2 restarts a crashing server at once
REM and keeps doing so, so its status alone reads "online" through a crash
REM loop; and the server takes several seconds to start, so one look three
REM seconds in missed every crash during start-up, and the stable tag below
REM moved to a commit that never came up. So any restart since the start, or a
REM status other than online, is a crash. PM2_STARTUP_WAIT sets the wait in
REM seconds, as in update_server.sh.
if not defined PM2_STARTUP_WAIT set "PM2_STARTUP_WAIT=30"
set /a "PM2_PINGS=PM2_STARTUP_WAIT+1"
echo  -^> Waiting !PM2_STARTUP_WAIT!s to see that it stays up...
ping -n !PM2_PINGS! 127.0.0.1 >nul 2>&1
call :pm2_state
set "STAYED_UP=1"
if not "!PM2_STATUS!"=="online" set "STAYED_UP=0"
if !PM2_RESTARTS! gtr !PM2_RESTARTS_BEFORE! set "STAYED_UP=0"
if "!STAYED_UP!"=="0" (
    echo.
    echo  ERROR: Server process crashed on startup.
    echo.
    echo  Recent error log:
    call pm2 logs %PM2_PROCESS_NAME% --lines 15 --nostream --err 2>nul
    echo.
    exit /b 1
)

REM Tag this commit as stable (last known-good deployment).
REM Skip in worktree mode — that tag is for prod only and must not move
REM when running a feature-branch instance.
if not "%WORKTREE_MODE%"=="1" (
    where git >nul 2>&1
    if !errorlevel! equ 0 (
        git tag -f stable HEAD >nul 2>&1
        if !errorlevel! equ 0 (
            echo  -^> Tagged current commit as 'stable'.
        )
    )
)

REM The update is done: give back the lock Phase 1 took ^(START_PID^) before
REM this window waits for a key, which can be for a long time.
if defined START_PID if exist "scripts\deploy-lock.js" node "scripts\deploy-lock.js" release !START_PID!

echo.
echo  ========================================
echo    Server started successfully!
if "%WORKTREE_MODE%"=="1" (
    echo    [WORKTREE INSTANCE - production on 3000 is separate]
)
if exist "certs\server.crt" (
    echo    URL: https://localhost:%PORT%
) else (
    echo    URL: http://localhost:%PORT%
    echo.
    echo    WARNING: No TLS certs found, running HTTP only.
    echo    iOS camera scanning requires HTTPS.
)
echo    Run 'pm2 logs %PM2_PROCESS_NAME%' to see output.
echo  ========================================
echo.
pause
exit /b 0

REM ============================================================
REM  Helper functions
REM ============================================================

:check_node
where node >nul 2>&1
exit /b %errorlevel%

:check_git
where git >nul 2>&1
exit /b %errorlevel%

:check_pm2
where pm2 >nul 2>&1
exit /b %errorlevel%

:pm2_state
REM pm2's status of the server and how often pm2 has restarted it, into
REM PM2_STATUS and PM2_RESTARTS (scripts\pm2-state.js says why the count). A
REM tree from before that helper, which the rollback after a refused preflight
REM can put back, gets the old look at the status alone.
set "PM2_STATUS=missing"
set "PM2_RESTARTS=0"
if exist "scripts\pm2-state.js" (
    for /f "tokens=1,2" %%A in ('pm2 jlist 2^>nul ^| node "scripts\pm2-state.js" %PM2_PROCESS_NAME%') do (
        set "PM2_STATUS=%%A"
        set "PM2_RESTARTS=%%B"
    )
) else (
    call pm2 show %PM2_PROCESS_NAME% 2>nul | findstr /i /c:"online" >nul 2>&1
    if !errorlevel! equ 0 set "PM2_STATUS=online"
)
exit /b 0

:check_admin
REM Listing file system filters is for administrators only. Unlike
REM `net session`, fltmc does not need the Server service to be running.
fltmc >nul 2>&1
exit /b %errorlevel%

:ensure_certs
if exist "certs\server.key" if exist "certs\server.crt" (
    echo  -^> TLS certificates found.
    REM LE cert renewal is handled by the server on startup.
    exit /b 0
)
if exist "gen-cert.ps1" (
    echo  -^> TLS certificates missing, generating...
    if defined CERT_DOMAIN (
        echo  -^> Including domain in cert: %CERT_DOMAIN%
        powershell -NoProfile -ExecutionPolicy Bypass -File "%CD%\gen-cert.ps1" -Domain "%CERT_DOMAIN%"
    ) else (
        powershell -NoProfile -ExecutionPolicy Bypass -File "%CD%\gen-cert.ps1"
    )
    if exist "certs\server.key" if exist "certs\server.crt" (
        echo  -^> TLS certificates generated successfully.
        exit /b 0
    )
    echo  -^> WARNING: Certificate generation failed.
)
if exist "gen-cert.sh" (
    where bash >nul 2>&1
    if !errorlevel! equ 0 (
        echo  -^> Trying gen-cert.sh...
        bash "%CD%/gen-cert.sh"
        if exist "certs\server.key" if exist "certs\server.crt" (
            echo  -^> TLS certificates generated successfully.
            exit /b 0
        )
    )
)
echo  -^> WARNING: Could not generate TLS certificates.
echo     Server will start in HTTP-only mode ^(mobile camera will not work^).
exit /b 0

:refresh_path
set "NEWPATH="
for /f "tokens=2*" %%A in ('reg query "HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment" /v Path 2^>nul') do set "NEWPATH=%%B"
for /f "tokens=2*" %%A in ('reg query "HKCU\Environment" /v Path 2^>nul') do (
    if defined NEWPATH (
        set "NEWPATH=!NEWPATH!;%%B"
    ) else (
        set "NEWPATH=%%B"
    )
)
if defined NEWPATH (
    set "PATH=!NEWPATH!;%SystemRoot%\system32;%SystemRoot%"
)
if exist "%ProgramFiles%\nodejs" set "PATH=!PATH!;%ProgramFiles%\nodejs"
if exist "%ProgramFiles%\Git\cmd" set "PATH=!PATH!;%ProgramFiles%\Git\cmd"
if exist "%ProgramFiles%\Git\usr\bin" set "PATH=!PATH!;%ProgramFiles%\Git\usr\bin"
if exist "%LOCALAPPDATA%\Programs\Git\cmd" set "PATH=!PATH!;%LOCALAPPDATA%\Programs\Git\cmd"
if exist "%APPDATA%\npm" set "PATH=!PATH!;%APPDATA%\npm"
exit /b 0
