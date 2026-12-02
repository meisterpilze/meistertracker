'use strict';
// Which calendars a task's copies are written to, and that they leave the ones
// it no longer belongs in.
//
// The assignee column is a comma-separated list (db.taskAssignees), but every
// CalDAV writer handed it whole to db.caldavSlug. A task for "erika,max" was
// written to a calendar called "erika-max": no account can open it, and neither
// erika's nor max's own calendar showed the task.
//
// And a change only ever wrote. Taking max off a task left it in his calendar,
// ticking "only visible to the assigned person" left the task and its due date
// in the shared calendars, and clearing the due date left the due-date event,
// until the next full sync at a restart or a settings save.
//
// The task routes, push-one, the full syncs and the CalDAV PUT and DELETE run
// here cut out of server.js, against a real database and real calendar folders.
const { describe, it, before, after, beforeEach } = require('node:test');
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

const HELFER = [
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
  'icsFileName',
  'ensureCalDir',
  'listCalendars',
  'readFileHead',
  'writeIcsFile',
  'deleteIcsFile',
  'generateUID',
  'escapeIcsText',
  'foldIcsLines',
  'unfoldIcs',
  'buildRRuleLine',
  'taskToVTODO',
  'writeTaskToCalendar',
  'taskDueToVEVENT',
  'deleteTaskFromCalendar',
  'taskCalendarFiles',
  'autoPushTaskCaldav',
  'autoDeleteTaskCaldav',
  '_doAutoSyncAllCaldav',
  'syncAllTasksLocal',
  'pushedRecordId',
  'parseIcsLine',
  'parseIcsComponents',
  'readCalendarObject',
  'icsProp',
  'icsValue',
  'icsText',
  'icsMaster',
  'icsAppType',
  'icsDateTime',
  '_allDayLastDate',
  'caldavRecordAllowed',
  'handlePut',
  'handleDelete'
];

function server(database, CAL_DIR, logs) {
  const teile = [
    konstante('MAX_BODY_SIZE'),
    konstante('CALDAV_MAX_ICS_BYTES'),
    konstante('ICS_ITEM_COMPONENTS'),
    hebeKonstante('CALDAV_CATEGORY_CALS', SRC),
    hebeKonstante('CALDAV_EVENT_CATEGORY_MAP', SRC),
    hebeKonstante('CALDAV_CATEGORY_COLORS', SRC),
    hebeKonstante('KNOWN_CATEGORIES', SRC),
    hebeKonstante('CALDAV_PRIO_MAP', SRC),
    ...HELFER.map((n) => hebeFunktion(n, SRC))
  ];
  return new Function(
    'db',
    'database',
    'fs',
    'path',
    'CAL_DIR',
    'log',
    `
    const invalidateCtag = () => {};
    const recordChange = () => {};
    const broadcastSSE = () => {};
    const checkCalendarAccess = () => true;
    const jsonBody = (req, res, cb) => cb(null, JSON.parse(req.rohBody));
    // Room in the calendar is test/caldav-calendar-room.test.js's subject.
    const caldavRoomFor = () => null;
    const caldavUsage = new Map();
    ${teile.join('\n')}
    function aufgaben(req, res) {
      ${abschnitt('  // -- Tasks --', '  // ── Versuche und ihre Ansaetze')}
      return false;
    }
    function pushOne(req, res) {
      ${abschnitt('  // POST /api/caldav/push-one', '  // POST /api/caldav/push-event')}
      return false;
    }
    return { aufgaben, pushOne, handlePut, handleDelete, _doAutoSyncAllCaldav, syncAllTasksLocal };`
  )(db, database, fs, path, CAL_DIR, (level, msg, meta) => logs.push({ level, msg, meta }));
}

const ERIKA = { user_id: 1, username: 'erika', role: 'admin' };
const MAX = { user_id: 7, username: 'max', role: 'user' };

describe('a task in the calendars of the people it is for', () => {
  let DIR, CAL, d, s, logs;

  before(() => {
    DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mt_caldav_aufgaben_'));
    CAL = path.join(DIR, 'calendars');
    d = db.openDb(path.join(DIR, 'test.db'));
    const neu = d.prepare('INSERT INTO users(id,username,hash,salt,role,created) VALUES(?,?,?,?,?,?)');
    neu.run(ERIKA.user_id, 'erika', 'x', 'y', 'admin', '2026-11-01T00:00:00Z');
    neu.run(MAX.user_id, 'max', 'x', 'y', 'user', '2026-11-01T00:00:00Z');
    db.updateCaldavCfg(d, { enabled: true });
    logs = [];
    s = server(d, CAL, logs);
  });
  after(() => {
    d.close();
    fs.rmSync(DIR, { recursive: true, force: true });
  });
  beforeEach(() => {
    fs.rmSync(CAL, { recursive: true, force: true });
    d.prepare('DELETE FROM manual_tasks').run();
    logs.length = 0;
  });

  // What lies in each calendar folder, as 'calendar/file'.
  const kalender = () => {
    if (!fs.existsSync(CAL)) return [];
    const out = [];
    for (const cal of fs.readdirSync(CAL).sort()) {
      for (const f of fs.readdirSync(path.join(CAL, cal)).sort()) out.push(cal + '/' + f);
    }
    return out;
  };
  const datei = (rel) => fs.readFileSync(path.join(CAL, rel), 'utf8');
  const zeile = (id) => d.prepare('SELECT * FROM manual_tasks WHERE id = ?').get(id);
  const aufgabe = (felder) =>
    Number(
      db.insertTask(d, {
        text: 'Autoklav prüfen',
        created: '2026-11-16T08:00:00Z',
        caldavUid: 'uid-autoklav',
        ...felder
      })
    );

  function antwort(fertig) {
    let status = null;
    let text = '';
    return {
      writeHead(code) {
        status = code;
        return this;
      },
      end(t) {
        text = t || '';
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* no JSON */
        }
        fertig({ status, json });
      }
    };
  }
  // A request to the task routes, which read their body through jsonBody.
  const route = (method, url, body, authUser = ERIKA) =>
    new Promise((fertig) => {
      const req = { method, url, headers: {}, authUser, rohBody: JSON.stringify(body || {}) };
      if (s.aufgaben(req, antwort(fertig)) === false) fertig({ status: 'no route' });
    });
  // push-one reads its own body.
  const pushOne = (id, authUser = ERIKA) =>
    new Promise((fertig) => {
      const req = Object.assign(new EventEmitter(), {
        method: 'POST',
        url: '/api/caldav/push-one',
        headers: {},
        authUser,
        destroy() {}
      });
      s.pushOne(req, antwort(fertig));
      setImmediate(() => {
        req.emit('data', Buffer.from(JSON.stringify({ id })));
        req.emit('end');
      });
    });
  const caldavReq = (wer) => ({
    headers: {},
    caldavUser: { username: wer.username, role: wer.role },
    caldavUserSlug: wer.username
  });
  const caldavPut = (cal, name, body, wer = ERIKA) => {
    const res = antwort(() => {});
    let status = null;
    res.writeHead = (code) => {
      status = code;
      return res;
    };
    s.handlePut(['calendars', cal, name], body, caldavReq(wer), res);
    return status;
  };
  const caldavDelete = (cal, name, wer = ERIKA) => {
    const res = antwort(() => {});
    let status = null;
    res.writeHead = (code) => {
      status = code;
      return res;
    };
    s.handleDelete(['calendars', cal, name], caldavReq(wer), res);
    return status;
  };

  describe('several assignees', () => {
    it('writes the task into each of their calendars, not into one named after both', async () => {
      const id = aufgabe({ assignee: 'erika,max', dueDate: '2026-12-03' });
      const a = await route('PATCH', '/api/tasks/' + id, { text: 'Autoklav prüfen und entkalken' });
      assert.equal(a.status, 200, JSON.stringify(a.json));
      assert.deepEqual(kalender(), [
        'aufgaben/uid-autoklav-event.ics',
        'erika/uid-autoklav.ics',
        'max/uid-autoklav.ics',
        'meisterpilze/uid-autoklav.ics'
      ]);
      assert.match(datei('max/uid-autoklav.ics'), /SUMMARY:Autoklav prüfen und entkalken/);
    });

    it('splits the list the way the rest of the app does, spaces and all', async () => {
      const id = aufgabe({ assignee: ' erika , max ,', private: true });
      await route('PATCH', '/api/tasks/' + id, { text: 'Privat' });
      assert.deepEqual(kalender(), ['erika/uid-autoklav.ics', 'max/uid-autoklav.ics']);
    });

    it('a new task with a due date lands with each of them', async () => {
      const a = await route('POST', '/api/tasks', {
        text: 'Substrat ansetzen',
        created: '2026-11-16T08:00:00Z',
        assignee: 'erika,max',
        dueDate: '2026-12-03'
      });
      assert.equal(a.status, 200, JSON.stringify(a.json));
      const uid = zeile(a.json.id).caldav_uid;
      assert.ok(uid, 'the row keeps the uid its files are named after');
      assert.ok(kalender().includes('erika/' + uid + '.ics'), kalender().join(', '));
      assert.ok(kalender().includes('max/' + uid + '.ics'), kalender().join(', '));
    });

    it('push-one writes into each of their calendars', async () => {
      const id = aufgabe({ assignee: 'erika,max' });
      const a = await pushOne(id, MAX);
      assert.equal(a.status, 200, JSON.stringify(a.json));
      assert.deepEqual(kalender(), ['erika/uid-autoklav.ics', 'max/uid-autoklav.ics', 'meisterpilze/uid-autoklav.ics']);
    });

    it('the full sync writes into each of their calendars, and keeps both copies', () => {
      aufgabe({ assignee: 'erika,max', private: true });
      // A copy left over in the calendar nobody can open goes with the sync.
      fs.mkdirSync(path.join(CAL, 'erika-max'), { recursive: true });
      fs.writeFileSync(
        path.join(CAL, 'erika-max', 'uid-autoklav.ics'),
        'BEGIN:VCALENDAR\r\nPRODID:-//Meisterpilze Lab Tracker//EN\r\n'
      );
      s._doAutoSyncAllCaldav(db.readAll(d));
      const alle = kalender();
      assert.ok(alle.includes('erika/uid-autoklav.ics'), alle.join(', '));
      assert.ok(alle.includes('max/uid-autoklav.ics'), alle.join(', '));
      assert.ok(!alle.some((f) => f.startsWith('erika-max/')), alle.join(', '));
    });

    it('so does the sync button', () => {
      aufgabe({ assignee: 'erika,max', private: true });
      s.syncAllTasksLocal(db.readAll(d));
      const alle = kalender();
      assert.ok(alle.includes('erika/uid-autoklav.ics'), alle.join(', '));
      assert.ok(alle.includes('max/uid-autoklav.ics'), alle.join(', '));
      assert.ok(!alle.some((f) => f.startsWith('erika-max/')), alle.join(', '));
    });

    it('deleting the task takes it out of each of their calendars', async () => {
      const id = aufgabe({ assignee: 'erika,max', dueDate: '2026-12-03' });
      await route('PATCH', '/api/tasks/' + id, { text: 'Autoklav prüfen' });
      assert.equal(kalender().length, 4);
      const a = await route('DELETE', '/api/tasks/' + id);
      assert.equal(a.status, 200, JSON.stringify(a.json));
      assert.deepEqual(kalender(), []);
    });

    it('deleting it from one calendar app takes the copy in the other calendar along', () => {
      const id = aufgabe({ assignee: 'erika,max', private: true });
      // erika's app holds the task as it saved it, without the server's
      // markers, which is the file a DELETE removes the task by. max's calendar
      // holds the copy the server wrote.
      const vtodo = (...kopf) =>
        [
          'BEGIN:VCALENDAR',
          'VERSION:2.0',
          ...kopf,
          'BEGIN:VTODO',
          'UID:uid-autoklav',
          'SUMMARY:Autoklav prüfen',
          'END:VTODO',
          'END:VCALENDAR'
        ].join('\r\n') + '\r\n';
      for (const [cal, body] of [
        ['erika', vtodo()],
        ['max', vtodo('PRODID:-//Meisterpilze Lab Tracker//EN')]
      ]) {
        fs.mkdirSync(path.join(CAL, cal), { recursive: true });
        fs.writeFileSync(path.join(CAL, cal, 'uid-autoklav.ics'), body);
      }
      assert.equal(caldavDelete('erika', 'uid-autoklav.ics'), 204);
      assert.equal(zeile(id), undefined);
      assert.deepEqual(kalender(), []);
    });
  });

  describe('the full sync and the shared calendar', () => {
    // Both full syncs clear files of their own in the category calendars that
    // they did not write this time, and the shared calendar is one of them. The
    // VTODOs they wrote there were never counted as written, so every full sync
    // deleted the shared copy of each task it had just written, unless its
    // summary pushed the marker past the 500 bytes the clean-up reads.
    const fremd = (uid) =>
      [
        'BEGIN:VCALENDAR',
        'PRODID:-//Meisterpilze Lab Tracker//EN',
        'BEGIN:VTODO',
        'UID:' + uid,
        'X-MEISTERPILZE-TYPE:task',
        'END:VTODO',
        'END:VCALENDAR'
      ].join('\r\n') + '\r\n';
    const liegenLassen = () => {
      fs.mkdirSync(path.join(CAL, 'meisterpilze'), { recursive: true });
      fs.writeFileSync(path.join(CAL, 'meisterpilze', 'uid-geloescht.ics'), fremd('uid-geloescht'));
    };

    it('the sync at a start keeps the shared copy of every task it writes, and drops the rest', () => {
      aufgabe({ assignee: 'max', dueDate: '2026-12-03' });
      liegenLassen();
      s._doAutoSyncAllCaldav(db.readAll(d));
      assert.deepEqual(kalender(), [
        'aufgaben/uid-autoklav-event.ics',
        'max/uid-autoklav.ics',
        'meisterpilze/uid-autoklav.ics'
      ]);
    });

    it('so does the sync button', () => {
      aufgabe({ assignee: 'max', dueDate: '2026-12-03' });
      liegenLassen();
      s.syncAllTasksLocal(db.readAll(d));
      assert.deepEqual(kalender(), [
        'aufgaben/uid-autoklav-event.ics',
        'max/uid-autoklav.ics',
        'meisterpilze/uid-autoklav.ics'
      ]);
    });
  });

  describe('a change takes the copies out of where the task no longer belongs', () => {
    it('taking max off the task takes it out of his calendar', async () => {
      const id = aufgabe({ assignee: 'erika,max' });
      await route('PATCH', '/api/tasks/' + id, { text: 'Autoklav prüfen' });
      assert.ok(kalender().includes('max/uid-autoklav.ics'));
      const a = await route('PATCH', '/api/tasks/' + id, { assignee: 'erika' });
      assert.equal(a.status, 200, JSON.stringify(a.json));
      assert.deepEqual(kalender(), ['erika/uid-autoklav.ics', 'meisterpilze/uid-autoklav.ics']);
    });

    it('handing it from max to erika moves it from his calendar to hers', async () => {
      const id = aufgabe({ assignee: 'max' });
      await route('PATCH', '/api/tasks/' + id, { text: 'Autoklav prüfen' });
      await route('PATCH', '/api/tasks/' + id, { assignee: 'erika' });
      assert.deepEqual(kalender(), ['erika/uid-autoklav.ics', 'meisterpilze/uid-autoklav.ics']);
    });

    it('making it private takes it and its due date out of the shared calendars', async () => {
      const id = aufgabe({ assignee: 'max', dueDate: '2026-12-03' });
      await route('PATCH', '/api/tasks/' + id, { text: 'Autoklav prüfen' });
      assert.deepEqual(kalender(), [
        'aufgaben/uid-autoklav-event.ics',
        'max/uid-autoklav.ics',
        'meisterpilze/uid-autoklav.ics'
      ]);
      const a = await route('PATCH', '/api/tasks/' + id, { private: 1 });
      assert.equal(a.status, 200, JSON.stringify(a.json));
      assert.deepEqual(kalender(), ['max/uid-autoklav.ics']);
    });

    it('clearing the due date takes the due-date event out, and keeps the task', async () => {
      const id = aufgabe({ assignee: 'max', dueDate: '2026-12-03', dueTime: '09:00' });
      await route('PATCH', '/api/tasks/' + id, { text: 'Autoklav prüfen' });
      assert.ok(kalender().includes('aufgaben/uid-autoklav-event.ics'));
      await route('PATCH', '/api/tasks/' + id, { dueDate: null, dueTime: null, dueEndTime: null });
      assert.deepEqual(kalender(), ['max/uid-autoklav.ics', 'meisterpilze/uid-autoklav.ics']);
      assert.doesNotMatch(datei('max/uid-autoklav.ics'), /^DUE/m);
    });

    it('a change that moves nothing takes nothing away', async () => {
      const id = aufgabe({ assignee: 'erika,max', dueDate: '2026-12-03' });
      await route('PATCH', '/api/tasks/' + id, { text: 'Autoklav prüfen' });
      const vorher = kalender();
      await route('PATCH', '/api/tasks/' + id, { priority: 'high', done: true });
      assert.deepEqual(kalender(), vorher);
    });

    it('a task that had no uid yet keeps the one its copies were written under', async () => {
      const id = aufgabe({ assignee: 'max', caldavUid: null });
      await route('PATCH', '/api/tasks/' + id, { text: 'Autoklav prüfen' });
      const uid = zeile(id).caldav_uid;
      assert.ok(uid, 'the uid the files are named after is stored');
      assert.deepEqual(kalender(), ['max/' + uid + '.ics', 'meisterpilze/' + uid + '.ics']);
      // A second change writes the same files again rather than a second set.
      await route('PATCH', '/api/tasks/' + id, { text: 'Autoklav prüfen, gründlich' });
      assert.deepEqual(kalender(), ['max/' + uid + '.ics', 'meisterpilze/' + uid + '.ics']);
      // And taking max off finds his copy.
      await route('PATCH', '/api/tasks/' + id, { assignee: null });
      assert.deepEqual(kalender(), ['meisterpilze/' + uid + '.ics']);
    });

    it('a calendar app that drops the due date takes the due-date event along', async () => {
      const id = aufgabe({ assignee: 'max', dueDate: '2026-12-03' });
      await route('PATCH', '/api/tasks/' + id, { text: 'Autoklav prüfen' });
      assert.ok(kalender().includes('aufgaben/uid-autoklav-event.ics'));
      const ohneDue = datei('max/uid-autoklav.ics')
        .split('\r\n')
        .filter((z) => !z.startsWith('DUE'))
        .join('\r\n');
      assert.equal(caldavPut('max', 'uid-autoklav.ics', ohneDue, MAX), 204);
      assert.equal(zeile(id).due_date, null);
      assert.ok(!kalender().includes('aufgaben/uid-autoklav-event.ics'), kalender().join(', '));
      assert.ok(kalender().includes('max/uid-autoklav.ics'));
    });
  });
});
