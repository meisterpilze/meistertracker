'use strict';
// How many MCP sessions one token may keep alive.
//
// Every `initialize` on /mcp creates an McpServer and its transport, about a
// megabyte, and keeps it for MCP_SESSION_TTL, half an hour. Nothing limited
// how many: a client that never reuses its session id, or a script, could keep
// adding them for as long as its token is good. Now one identity (one OAuth
// user, or the static token) keeps its MCP_MAX_SESSIONS_PER_IDENTITY most
// recently used, and the process MCP_MAX_SESSIONS; the least recently used goes
// first. A client whose session went simply initializes again, as it does
// after a restart.
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const SRC = quelle('server.js');

function konstante(name) {
  const m = SRC.match(new RegExp('^const ' + name + ' = [^\\n]*;', 'm'));
  assert.ok(m, name + ' is gone from server.js');
  return m[0];
}

const laden = () =>
  new Function(
    'mcpSessions',
    konstante('MCP_MAX_SESSIONS_PER_IDENTITY') +
      '\n' +
      konstante('MCP_MAX_SESSIONS') +
      '\n' +
      hebeFunktion('makeRoomForMcpSession', SRC) +
      '\nreturn { makeRoomForMcpSession, MCP_MAX_SESSIONS_PER_IDENTITY, MCP_MAX_SESSIONS };'
  );

describe('makeRoomForMcpSession', () => {
  let sessions, t, closed, uhr;
  const add = (sid, auth) => {
    t.makeRoomForMcpSession(auth);
    sessions.set(sid, {
      auth,
      lastActive: ++uhr,
      server: {
        close: () => {
          closed.push(sid);
          return Promise.resolve();
        }
      }
    });
  };
  const erika = { userId: 1, role: 'admin', username: 'erika' };
  const max = { userId: 2, role: 'user', username: 'max' };
  const token = { userId: null, role: 'admin', username: null };

  beforeEach(() => {
    sessions = new Map();
    closed = [];
    uhr = 0;
    t = laden()(sessions);
  });

  it('keeps at most MCP_MAX_SESSIONS_PER_IDENTITY for one user, closing the oldest', () => {
    for (let i = 0; i < t.MCP_MAX_SESSIONS_PER_IDENTITY + 3; i++) add('e' + i, erika);
    const mine = [...sessions.values()].filter((s) => s.auth.userId === 1);
    assert.equal(mine.length, t.MCP_MAX_SESSIONS_PER_IDENTITY);
    assert.deepEqual(closed, ['e0', 'e1', 'e2']);
    assert.ok(sessions.has('e' + (t.MCP_MAX_SESSIONS_PER_IDENTITY + 2)), 'the new one stays');
  });

  it('goes by last use, not by age', () => {
    for (let i = 0; i < t.MCP_MAX_SESSIONS_PER_IDENTITY; i++) add('e' + i, erika);
    sessions.get('e0').lastActive = ++uhr; // the first session is still in use
    add('neu', erika);
    assert.deepEqual(closed, ['e1']);
    assert.ok(sessions.has('e0'));
  });

  it('leaves another identity alone, the static token included', () => {
    for (let i = 0; i < 3; i++) add('m' + i, max);
    for (let i = 0; i < 3; i++) add('t' + i, token);
    for (let i = 0; i < t.MCP_MAX_SESSIONS_PER_IDENTITY + 5; i++) add('e' + i, erika);
    for (const sid of ['m0', 'm1', 'm2', 't0', 't1', 't2']) assert.ok(sessions.has(sid), sid);
  });

  it('counts the static token as one identity of its own', () => {
    for (let i = 0; i < t.MCP_MAX_SESSIONS_PER_IDENTITY + 1; i++) add('t' + i, token);
    assert.deepEqual(closed, ['t0']);
  });

  it('keeps the whole process under MCP_MAX_SESSIONS', () => {
    let n = 0;
    for (let u = 1; n < t.MCP_MAX_SESSIONS + 4; u++) {
      for (let i = 0; i < 3; i++, n++) add('u' + u + '-' + i, { userId: 100 + u, role: 'user' });
    }
    assert.equal(sessions.size, t.MCP_MAX_SESSIONS);
    assert.deepEqual(closed.slice(0, 2), ['u1-0', 'u1-1']);
  });
});

describe('the /mcp route', () => {
  it('makes room before it keeps a new session', () => {
    const a = SRC.indexOf('onsessioninitialized: (sid) => {');
    assert.ok(a > 0, 'onsessioninitialized has moved');
    const rumpf = SRC.slice(a, SRC.indexOf('}', SRC.indexOf('mcpSessions.set(sid', a)));
    assert.ok(rumpf.indexOf('makeRoomForMcpSession(mcpAuth)') >= 0, 'no room is made');
    assert.ok(rumpf.indexOf('makeRoomForMcpSession(mcpAuth)') < rumpf.indexOf('mcpSessions.set(sid'));
  });
});
