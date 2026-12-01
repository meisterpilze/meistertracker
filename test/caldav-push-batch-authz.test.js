'use strict';
// What POST /api/caldav/push-batch writes into the due-date calendar.
//
// The route wrote whatever batch the request body described: its id, its due
// date and its text went into the shared 'faelligkeiten' calendar, with the
// session gate as the only check. It now reads the batch by id from the
// database and writes the stored row, the way push-one and push-event do.
//
// The route is cut out of server.js and run against a real database; only the
// file writes are caught.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const db = require('../db.js');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const SRC = quelle('server.js');
const konstante = (name) => {
  const m = SRC.match(new RegExp('^const ' + name + ' = [^\\n]*;', 'm'));
  assert.ok(m, name + ' has moved');
  return m[0];
};
const abschnitt = (von, bis) => {
  const a = SRC.indexOf(von);
  const b = SRC.indexOf(bis, a);
  assert.ok(a > 0 && b > a, 'the push-batch route has moved');
  return SRC.slice(a, b);
};
// A helper the fix brought in is lifted when it is there, so the test fails on
// what the route does rather than on a missing name.
const vielleicht = (name) => (new RegExp('^function ' + name + '\\(', 'm').test(SRC) ? hebeFunktion(name, SRC) : '');

const MAX = { user_id: 7, username: 'max', role: 'user' };

describe('POST /api/caldav/push-batch', () => {
  let DIR, d, handle, geschrieben;

  before(() => {
    DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mt_caldav_push_batch_'));
    d = db.openDb(path.join(DIR, 'test.db'));
    geschrieben = {};
    const teile = [
      konstante('MAX_BODY_SIZE'),
      ...[
        'jsonErr',
        'safeErr',
        'escapeIcsText',
        'foldIcsLines',
        '_berlinDateCompact',
        '_nextDayCompact',
        'batchToVEVENT'
      ].map((n) => hebeFunktion(n, SRC)),
      vielleicht('pushedRecordId'),
      vielleicht('pushedBatchId')
    ];
    handle = new Function(
      'db',
      'database',
      'writeIcsFile',
      'log',
      `
      const getBatchLocServer = () => '';
      const readData = () => ({ scanLog: [] });
      ${teile.join('\n')}
      return function (req, res) {
        ${abschnitt('  // POST /api/caldav/push-batch', '  // GET /api/caldav/import')}
        return false;
      };`
    )(
      db,
      d,
      (cal, name, ics) => {
        geschrieben[cal + '/' + name] = ics;
      },
      () => {}
    );

    db.insertBatch(d, {
      batchId: 'T-0001',
      species: 'Testpilz',
      strain: 'TP1',
      qty: 2,
      days: 21,
      substrate: { hardwood: 75, wheatbran: 25, rh: 63, gypsum: false },
      bagKg: 3,
      batchType: 'block',
      notes: '',
      created: '2026-11-01T10:00:00Z',
      due: '2026-11-22T10:00:00Z',
      bags: ['T-0001-01', 'T-0001-02']
    });
  });
  after(() => {
    d.close();
    fs.rmSync(DIR, { recursive: true, force: true });
  });

  function anfrage(body, authUser) {
    const req = Object.assign(new EventEmitter(), {
      method: 'POST',
      url: '/api/caldav/push-batch',
      headers: {},
      authUser,
      destroy() {}
    });
    let status = null;
    let text = '';
    const res = {
      writeHead(code) {
        status = code;
        return res;
      },
      end(t) {
        text = t || '';
        res.fertig();
      }
    };
    return new Promise((fertig) => {
      res.fertig = () => {
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* no JSON */
        }
        fertig({ status, json });
      };
      handle(req, res);
      setImmediate(() => {
        req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
        req.emit('end');
      });
    });
  }
  const leer = () => {
    for (const k of Object.keys(geschrieben)) delete geschrieben[k];
  };

  it('writes the stored due date, not the one in the body', async () => {
    leer();
    // The body the page used to send, with a date and text of the caller's choosing.
    const a = await anfrage({ batch: { batchId: 'T-0001', due: '2030-01-01T10:00:00Z', strainName: 'Erfunden' } }, MAX);
    assert.equal(a.status, 200, JSON.stringify(a.json));
    const ics = geschrieben['faelligkeiten/batch-T-0001@meisterpilze.ics'];
    assert.ok(ics, Object.keys(geschrieben).join(', '));
    assert.match(ics, /DTSTART;VALUE=DATE:20261122/);
    assert.doesNotMatch(ics, /2030|Erfunden/);
  });

  it('takes the id alone, which is what the page sends now', async () => {
    leer();
    const a = await anfrage({ id: 'T-0001' }, MAX);
    assert.equal(a.status, 200, JSON.stringify(a.json));
    assert.equal(a.json.uid, 'batch-T-0001@meisterpilze');
    assert.match(geschrieben['faelligkeiten/batch-T-0001@meisterpilze.ics'], /SUMMARY:T-0001/);
  });

  it('writes nothing for a batch that does not exist', async () => {
    leer();
    const a = await anfrage({ batch: { batchId: 'X-9999', due: '2026-12-24T10:00:00Z' } }, MAX);
    assert.equal(a.status, 404, JSON.stringify(a.json));
    assert.deepEqual(Object.keys(geschrieben), []);
  });

  it('answers 400 for a body that names no batch, or is not JSON, without its parser message', async () => {
    leer();
    assert.equal((await anfrage({}, MAX)).status, 400);
    const kaputt = await anfrage('{nicht json', MAX);
    assert.equal(kaputt.status, 400);
    assert.doesNotMatch(JSON.stringify(kaputt.json), /JSON at position|Unexpected token/);
    assert.deepEqual(Object.keys(geschrieben), []);
  });
});
