'use strict';
// Who may write a task or an event into the calendar files, and from what.
//
// POST /api/caldav/push-one and /push-event wrote whatever the request body
// described: a task into the shared calendar and into the personal calendar of
// whoever the body named, an event into the shared calendar. The session gate
// was the only check, so any logged-in worker could overwrite a colleague's
// VTODO or a pickup window with their own text. The routes now read the record
// by id from the database, ask the question PATCH asks for the same record, and
// write the stored row.
//
// CalDAV PUT judged the UID inside the uploaded body, but wrote to the file the
// URL named. A body with a fresh UID therefore replaced a protected file. It is
// now also judged by the record the replaced file belongs to.
//
// Both are run here, cut out of server.js, against a real database; only the
// file writes are caught.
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
  assert.ok(a > 0 && b > a, 'the push routes have moved');
  return SRC.slice(a, b);
};
// A helper the fix brought in is lifted when it is there; without it the
// section runs as it stands, so the test fails on what the route does rather
// than on a missing name.
const vielleicht = (name) => (new RegExp('^function ' + name + '\\(', 'm').test(SRC) ? hebeFunktion(name, SRC) : '');

const ERIKA = { user_id: 1, username: 'erika', role: 'admin' };
const MAX = { user_id: 7, username: 'max', role: 'user' };

describe('POST /api/caldav/push-one and push-event', () => {
  let DIR, d, handle, geschrieben;

  before(() => {
    DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mt_caldav_push_'));
    d = db.openDb(path.join(DIR, 'test.db'));
    geschrieben = {};
    const teile = [
      konstante('MAX_BODY_SIZE'),
      hebeKonstante('CALDAV_EVENT_CATEGORY_MAP', SRC),
      hebeKonstante('CALDAV_CATEGORY_COLORS', SRC),
      ...[
        'jsonErr',
        'safeErr',
        'requireAdmin',
        'generateUID',
        'escapeIcsText',
        'foldIcsLines',
        'buildRRuleLine',
        'formatExceptionDate',
        'buildExdateLine',
        'pickupLocationLabel',
        'taskToVTODO',
        'customEventToVEVENT',
        'writeTaskToCalendar'
      ].map((n) => hebeFunktion(n, SRC)),
      vielleicht('pushedRecordId'),
      vielleicht('writeCalendarEventFiles')
    ];
    handle = new Function(
      'db',
      'database',
      'writeIcsFile',
      'deleteIcsFile',
      'log',
      `${teile.join('\n')}
      return function (req, res) {
        ${abschnitt('  // POST /api/caldav/push-one', '  // POST /api/caldav/push-batch')}
        return false;
      };`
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

    db.insertTask(d, {
      text: 'Autoklav prüfen',
      assignee: 'erika',
      created: '2026-11-16T08:00:00Z',
      caldavUid: 'uid-erika'
    });
    db.insertTask(d, {
      text: 'Regal auffüllen',
      assignee: 'max',
      created: '2026-11-16T09:00:00Z',
      caldavUid: 'uid-max'
    });
    db.insertCalendarEvent(d, {
      id: 'cev-abholung',
      title: 'Abholung Musterstadt',
      startDate: '2026-12-04',
      startTime: '16:00',
      endTime: '18:00',
      category: 'pickup'
    });
    db.insertCalendarEvent(d, {
      id: 'cev-sitzung',
      title: 'Teamsitzung',
      startDate: '2026-12-05',
      startTime: '09:00',
      endTime: '10:00',
      category: 'meeting'
    });
  });
  after(() => {
    d.close();
    fs.rmSync(DIR, { recursive: true, force: true });
  });

  const aufgabe = (uid) => d.prepare('SELECT * FROM manual_tasks WHERE caldav_uid = ?').get(uid);

  function anfrage(url, body, authUser) {
    const req = Object.assign(new EventEmitter(), {
      method: 'POST',
      url,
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

  it("refuses max a push of erika's task, and writes nothing", async () => {
    leer();
    const id = aufgabe('uid-erika').id;
    // The body the page used to send, carrying text of max's choosing.
    const a = await anfrage(
      '/api/caldav/push-one',
      {
        task: {
          id,
          text: 'Überschrieben',
          assignee: 'erika',
          caldavUid: 'uid-erika',
          created: '2026-11-16T08:00:00Z'
        }
      },
      MAX
    );
    assert.equal(a.status, 403, JSON.stringify(a.json));
    assert.deepEqual(Object.keys(geschrieben), []);
    assert.equal(aufgabe('uid-erika').text, 'Autoklav prüfen');
  });

  it('refuses a body that only describes a task and names none', async () => {
    leer();
    const a = await anfrage(
      '/api/caldav/push-one',
      { task: { text: 'Ohne Nummer', assignee: 'erika', caldavUid: 'uid-erika' } },
      MAX
    );
    assert.equal(a.status, 400, JSON.stringify(a.json));
    assert.deepEqual(Object.keys(geschrieben), []);
  });

  it('writes max his own task, from the stored row and not from the body', async () => {
    leer();
    const id = aufgabe('uid-max').id;
    const a = await anfrage(
      '/api/caldav/push-one',
      { task: { id, text: 'Erfunden', assignee: 'erika', caldavUid: 'uid-erika' } },
      MAX
    );
    assert.equal(a.status, 200, JSON.stringify(a.json));
    assert.equal(a.json.uid, 'uid-max');
    assert.deepEqual(Object.keys(geschrieben).sort(), ['max/uid-max.ics', 'meisterpilze/uid-max.ics']);
    assert.match(geschrieben['max/uid-max.ics'], /SUMMARY:Regal auffüllen/);
    assert.doesNotMatch(geschrieben['max/uid-max.ics'], /Erfunden/);
  });

  it('takes the id alone, which is what the page sends now', async () => {
    leer();
    const a = await anfrage('/api/caldav/push-one', { id: aufgabe('uid-max').id }, MAX);
    assert.equal(a.status, 200, JSON.stringify(a.json));
    assert.ok(geschrieben['max/uid-max.ics']);
    assert.ok(aufgabe('uid-max').caldav_synced, 'the push is recorded on the row');
  });

  it('lets an admin push anyone’s task', async () => {
    leer();
    const a = await anfrage('/api/caldav/push-one', { id: aufgabe('uid-max').id }, ERIKA);
    assert.equal(a.status, 200, JSON.stringify(a.json));
    assert.ok(geschrieben['max/uid-max.ics']);
  });

  it('answers 404 for a task that does not exist, and 400 for a body that is not JSON', async () => {
    assert.equal((await anfrage('/api/caldav/push-one', { id: 99999 }, ERIKA)).status, 404);
    const kaputt = await anfrage('/api/caldav/push-one', '{nicht json', ERIKA);
    assert.equal(kaputt.status, 400);
    assert.doesNotMatch(JSON.stringify(kaputt.json), /JSON at position|Unexpected token/);
  });

  it('refuses max a push of a pickup window, and writes nothing', async () => {
    leer();
    const a = await anfrage(
      '/api/caldav/push-event',
      { event: { id: 'cev-abholung', title: 'Abholung fällt aus', startDate: '2026-12-04', category: 'pickup' } },
      MAX
    );
    assert.equal(a.status, 403, JSON.stringify(a.json));
    assert.deepEqual(Object.keys(geschrieben), []);
  });

  it('writes an ordinary event for max, from the stored row', async () => {
    leer();
    const a = await anfrage(
      '/api/caldav/push-event',
      { event: { id: 'cev-sitzung', title: 'Erfunden', startDate: '2027-01-01' } },
      MAX
    );
    assert.equal(a.status, 200, JSON.stringify(a.json));
    const dateien = Object.keys(geschrieben);
    assert.equal(dateien.length, 1, dateien.join(', '));
    assert.match(geschrieben[dateien[0]], /SUMMARY:Teamsitzung/);
    assert.doesNotMatch(geschrieben[dateien[0]], /Erfunden/);
  });

  it('lets an admin push a pickup window', async () => {
    leer();
    const a = await anfrage('/api/caldav/push-event', { id: 'cev-abholung' }, ERIKA);
    assert.equal(a.status, 200, JSON.stringify(a.json));
    assert.equal(a.json.uid, 'cev-cev-abholung@meisterpilze');
  });

  it('answers 404 for an event that does not exist', async () => {
    leer();
    const a = await anfrage('/api/caldav/push-event', { event: { id: 'cev-gibts-nicht', title: 'x' } }, ERIKA);
    assert.equal(a.status, 404, JSON.stringify(a.json));
    assert.deepEqual(Object.keys(geschrieben), []);
  });
});

describe('CalDAV PUT is judged by the file it replaces as well', () => {
  let DIR, d, put, datei;
  const MAX_CALDAV = { headers: {}, caldavUser: { username: 'max', role: 'user' }, caldavUserSlug: 'max' };
  const ics = (uid, summary) =>
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VTODO',
      'UID:' + uid,
      'SUMMARY:' + summary,
      'END:VTODO',
      'END:VCALENDAR'
    ].join('\r\n') + '\r\n';

  before(() => {
    DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mt_caldav_put_'));
    d = db.openDb(path.join(DIR, 'test.db'));
    const teile = [
      konstante('CALDAV_MAX_ICS_BYTES'),
      konstante('ICS_ITEM_COMPONENTS'),
      hebeKonstante('KNOWN_CATEGORIES', SRC),
      hebeKonstante('CALDAV_PRIO_MAP', SRC),
      ...[
        'unfoldIcs',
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
        'handlePut'
      ].map((n) => hebeFunktion(n, SRC))
    ];
    const handlePut = new Function(
      'db',
      'database',
      'path',
      'fs',
      'DIR',
      `
      const CAL_DIR = DIR;
      const log = () => {};
      const checkCalendarAccess = () => true;
      const ensureCalDir = (name) => {
        const p = path.join(CAL_DIR, name);
        fs.mkdirSync(p, { recursive: true });
        return p;
      };
      const invalidateCtag = () => {};
      const recordChange = () => {};
      const broadcastSSE = () => {};
      const autoPushTaskCaldav = () => {};
      const deleteIcsFile = () => {};
      // Room in the calendar is test/caldav-calendar-room.test.js's subject.
      const caldavRoomFor = () => null;
      const caldavUsage = new Map();
      ${teile.join('\n')}
      return handlePut;`
    )(db, d, path, fs, DIR);
    put = (kalender, name, body) => {
      let status = null;
      handlePut(['calendars', kalender, name], body, MAX_CALDAV, {
        writeHead(code) {
          status = code;
          return this;
        },
        end() {}
      });
      return status;
    };
    datei = (kalender, name) => {
      const p = path.join(DIR, kalender, name);
      return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
    };

    db.insertTask(d, {
      text: 'Autoklav prüfen',
      assignee: 'erika',
      created: '2026-11-16T08:00:00Z',
      caldavUid: 'uid-erika'
    });
    db.insertTask(d, {
      text: 'Regal auffüllen',
      assignee: 'max',
      created: '2026-11-16T09:00:00Z',
      caldavUid: 'uid-max'
    });
    fs.mkdirSync(path.join(DIR, 'meisterpilze'), { recursive: true });
    fs.writeFileSync(path.join(DIR, 'meisterpilze', 'uid-erika.ics'), ics('uid-erika', 'Autoklav prüfen'));
    // A file whose name says nothing about whose it is.
    fs.writeFileSync(path.join(DIR, 'meisterpilze', 'beliebig.ics'), ics('uid-erika', 'Autoklav prüfen'));
    fs.mkdirSync(path.join(DIR, 'max'), { recursive: true });
    fs.writeFileSync(path.join(DIR, 'max', 'uid-max.ics'), ics('uid-max', 'Regal auffüllen'));
  });
  after(() => {
    d.close();
    fs.rmSync(DIR, { recursive: true, force: true });
  });

  it("refuses a fresh UID over erika's file", () => {
    assert.equal(put('meisterpilze', 'uid-erika.ics', ics('brand-neu-1', 'Überschrieben')), 403);
    assert.match(datei('meisterpilze', 'uid-erika.ics'), /SUMMARY:Autoklav prüfen/);
  });

  it("refuses it when only the file's content says it is erika's", () => {
    assert.equal(put('meisterpilze', 'beliebig.ics', ics('brand-neu-2', 'Überschrieben')), 403);
    assert.match(datei('meisterpilze', 'beliebig.ics'), /SUMMARY:Autoklav prüfen/);
  });

  it('still lets max update his own file and create a new one', () => {
    assert.equal(put('max', 'uid-max.ics', ics('uid-max', 'Regal auffüllen, oben')), 204);
    assert.match(datei('max', 'uid-max.ics'), /SUMMARY:Regal auffüllen, oben/);
    assert.equal(put('max', 'neu.ics', ics('brand-neu-3', 'Neue Aufgabe')), 201);
    assert.ok(datei('max', 'neu.ics'));
  });
});
