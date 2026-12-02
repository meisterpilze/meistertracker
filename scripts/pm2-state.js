'use strict';
// What pm2 says about one process, for the update scripts: its status and how
// often pm2 has restarted it, as one line "<status> <restarts>". A name pm2
// does not know, or a listing that cannot be read, is "missing 0".
//
//     pm2 jlist | node scripts/pm2-state.js meisterpilze
//
// update_server.sh and START.bat used to check that a restarted server stayed
// up with one look at `pm2 show`, three or four seconds after the start. pm2
// restarts a crashing process at once and keeps doing so, so that look nearly
// always read "online"; and the server takes several seconds to start, so a
// crash during start-up came after it. The rollback never fired and the stable
// tag moved to a commit that never came up. The restart count is what moves:
// the scripts read it right before the start and again after a wait, and any
// increase, or a status other than online, is a crash.
//
// Prints nothing else. The listing carries each process's environment, secrets
// from .env included, and none of it may reach a terminal or a log.

function pm2State(listing, name) {
  // `pm2 jlist` prints the list as one line of JSON, after "[PM2] ..." lines
  // when it had to start the daemon first.
  const lines = String(listing || '')
    .split(/\r?\n/)
    .reverse();
  for (const line of lines) {
    const text = line.trim();
    if (!text.startsWith('[')) continue;
    let list;
    try {
      list = JSON.parse(text);
    } catch {
      continue;
    }
    if (!Array.isArray(list)) continue;
    const p = list.find((x) => x && x.name === name && x.pm2_env);
    if (!p) return 'missing 0';
    const status =
      typeof p.pm2_env.status === 'string' && /^[a-z-]+$/.test(p.pm2_env.status) ? p.pm2_env.status : 'unknown';
    const restarts = Number(p.pm2_env.restart_time);
    return status + ' ' + (Number.isInteger(restarts) && restarts >= 0 ? restarts : 0);
  }
  return 'missing 0';
}

module.exports = { pm2State };

if (require.main === module) {
  const name = process.argv[2];
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (input += d));
  process.stdin.on('end', () => process.stdout.write(pm2State(input, name) + '\n'));
}
