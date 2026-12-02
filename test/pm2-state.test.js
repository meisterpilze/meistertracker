'use strict';
// scripts/pm2-state.js: what update_server.sh and START.bat read to tell a
// server that stayed up from one pm2 keeps restarting. See the file for why
// the restart count and not the status.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');
const { pm2State } = require('../scripts/pm2-state.js');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'pm2-state.js');
const proc = (name, status, restarts) => ({
  name,
  pm2_env: { status, restart_time: restarts, env: { GITHUB_WEBHOOK_SECRET: 'not-for-the-log' } }
});

describe('pm2-state', () => {
  it('reads the status and the restart count of the named process', () => {
    const list = JSON.stringify([proc('other', 'stopped', 9), proc('meisterpilze', 'online', 4)]);
    assert.equal(pm2State(list, 'meisterpilze'), 'online 4');
  });

  it('says missing for a name pm2 does not know, and for a listing it cannot read', () => {
    assert.equal(pm2State('[]', 'meisterpilze'), 'missing 0');
    assert.equal(pm2State('', 'meisterpilze'), 'missing 0');
    assert.equal(pm2State('connect EPERM //./pipe/rpc.sock', 'meisterpilze'), 'missing 0');
    assert.equal(pm2State('[{"name":', 'meisterpilze'), 'missing 0');
  });

  it('skips the lines pm2 prints when it has to start its daemon first', () => {
    const out = [
      '[PM2] Spawning PM2 daemon with pm2_home=/home/x/.pm2',
      '[PM2] PM2 Successfully daemonized',
      JSON.stringify([proc('meisterpilze', 'errored', 15)]),
      ''
    ].join('\r\n');
    assert.equal(pm2State(out, 'meisterpilze'), 'errored 15');
  });

  it('always prints two words a batch file can split', () => {
    assert.equal(pm2State(JSON.stringify([proc('meisterpilze', 'on line', 'x')]), 'meisterpilze'), 'unknown 0');
    assert.equal(pm2State(JSON.stringify([{ name: 'meisterpilze', pm2_env: {} }]), 'meisterpilze'), 'unknown 0');
  });

  it('prints the state and nothing of the environment pm2 lists with it', () => {
    const r = spawnSync(process.execPath, [SCRIPT, 'meisterpilze'], {
      input: JSON.stringify([proc('meisterpilze', 'online', 0)]),
      encoding: 'utf8'
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'online 0\n');
    assert.equal(r.stderr, '');
  });
});
