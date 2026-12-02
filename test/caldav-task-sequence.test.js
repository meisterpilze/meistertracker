'use strict';
// The SEQUENCE a pushed VTODO carries is the task's own.
//
// db.updateTaskById counts every real change into manual_tasks.sequence, and
// taskToVTODO writes it, so calendar apps that compare SEQUENCE take the newer
// copy. Since push-one writes the stored row (#870), both it and the automatic
// push after a PATCH read the task with readTaskById, which left the column
// out: every VTODO they wrote said SEQUENCE:0, lower than the copy the full
// sync had written, and an app that compares could keep the older one.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const db = require('../db.js');
const { quelle, hebeFunktion, hebeKonstante } = require('./helpers/quelle');

const SRC = quelle('server.js');
const konstante = (name) => {
  const m = SRC.match(new RegExp('^const ' + name + ' = [^\\n]*;', 'm'));
  assert.ok(m, name + ' has moved');
  return m[0];
};
const abschnitt = (von, bis) => {
  const a = SRC.indexOf(von);
  const b = SRC.indexOf(bis);
  assert.ok(a > 0 && b > a, 'the section from "' + von + '" has moved');
  return SRC.slice(a, b);
};

const ERIKA = { user_id: 1, username: 'erika', role: 'admin' };

describe('a pushed VTODO carries the SEQUENCE of the stored task', () => {
  let DIR, d, s, geschrieben, id;

  before(() => {
    DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mt_caldav_sequence_'));
    d = db.openDb(path.join(DIR, 'test.db'));
    db.updateCaldavCfg(d, { enabled: true });
    geschrieben = {};
    const teile = [
      konstante('MAX_BODY_SIZE'),
      ...[
        'jsonOk',
        'jsonErr',
        'safeErr',
        'validateRequired',
        'validateTypes',
        'validateLengths',
        'validateEnum',
        'validateDate',
        'validateTimeOfDay',
        'validateTaskFields',
        'resolveUsernamesToIds',
        'parseTaskAssigneeCsv',
        'notifyTaskAssignees',
        'generateUID',
        'escapeIcsText',
        'foldIcsLines',
        'buildRRuleLine',
        'taskToVTODO',
        'writeTaskToCalendar',
        'taskDueToVEVENT',
        'deleteTaskFromCalendar',
        'taskCalendarFiles',
        'autoPushTaskCaldav',
        'autoDeleteTaskCaldav',
        'pushedRecordId'
      ].map((n) => hebeFunktion(n, SRC)),
      hebeKonstante('CALDAV_CATEGORY_COLORS', SRC)
    ];
    s = new Function(
      'db',
      'database',
      'writeIcsFile',
      'deleteIcsFile',
      'log',
      `
      const broadcastSSE = () => {};
      const jsonBody = (req, res, cb) => cb(null, JSON.parse(req.rohBody));
      ${teile.join('\n')}
      function aufgaben(req, res) {
        ${abschnitt('  // -- Tasks --', '  // ── Versuche und ihre Ansaetze')}
        return false;
      }
      function pushOne(req, res) {
        ${abschnitt('  // POST /api/caldav/push-one', '  // POST /api/caldav/push-event')}
        return false;
      }
      return { aufgaben, pushOne };`
    )(
      db,
      d,
      (cal, name, ics) => {
        geschrieben[cal + '/' + name] = ics;
      },
      (cal, name) => {
        delete geschrieben[cal + '/' + name];
      },
      () => {}
    );

    id = Number(
      db.insertTask(d, {
        text: 'Autoklav prüfen',
        assignee: 'erika',
        created: '2026-11-16T08:00:00Z',
        caldavUid: 'uid-autoklav',
        dueDate: '2026-12-03'
      })
    );
    db.updateTaskById(d, id, { text: 'Autoklav prüfen und entkalken' });
    db.updateTaskById(d, id, { priority: 'high' });
  });
  after(() => {
    d.close();
    fs.rmSync(DIR, { recursive: true, force: true });
  });

  const gespeichert = () => d.prepare('SELECT sequence FROM manual_tasks WHERE id = ?').get(id).sequence;
  const sequenz = (datei) => {
    const m = /^SEQUENCE:(\d+)\r?$/m.exec(geschrieben[datei] || '');
    assert.ok(m, datei + ' was not written');
    return Number(m[1]);
  };
  function antwort(fertig) {
    let status = null;
    return {
      writeHead(code) {
        status = code;
        return this;
      },
      end(t) {
        fertig({ status, text: t || '' });
      }
    };
  }

  it('readTaskById reads the counter', () => {
    assert.equal(gespeichert(), 2);
    assert.equal(db.readTaskById(d, id).sequence, 2);
  });

  it('push-one writes it', async () => {
    const a = await new Promise((fertig) => {
      const req = Object.assign(new EventEmitter(), {
        method: 'POST',
        url: '/api/caldav/push-one',
        headers: {},
        authUser: ERIKA,
        destroy() {}
      });
      s.pushOne(req, antwort(fertig));
      setImmediate(() => {
        req.emit('data', Buffer.from(JSON.stringify({ id })));
        req.emit('end');
      });
    });
    assert.equal(a.status, 200, a.text);
    assert.equal(sequenz('meisterpilze/uid-autoklav.ics'), 2);
    assert.equal(sequenz('erika/uid-autoklav.ics'), 2);
  });

  it('the push after a PATCH writes the counter the PATCH raised, into the task and its due date', async () => {
    const a = await new Promise((fertig) => {
      const req = { method: 'PATCH', url: '/api/tasks/' + id, headers: {}, authUser: ERIKA, rohBody: '{"done":true}' };
      s.aufgaben(req, antwort(fertig));
    });
    assert.equal(a.status, 200, a.text);
    assert.equal(gespeichert(), 3);
    assert.equal(sequenz('meisterpilze/uid-autoklav.ics'), 3);
    assert.equal(sequenz('erika/uid-autoklav.ics'), 3);
    assert.equal(sequenz('aufgaben/uid-autoklav-event.ics'), 3);
  });
});
