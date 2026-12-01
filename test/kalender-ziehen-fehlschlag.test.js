// Dragging a Charge, a task or an event to another day in the calendar: when
// the save fails, the old day comes back and a message says so. Invented data.

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const APP = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');

/** Lift a top-level function out of app.js and give it its own scope. */
function lift(name, inject) {
  const m = APP.match(new RegExp('function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}', 'm'));
  assert.ok(m, name + ' is gone — if it was renamed, this test needs to follow it');
  const args = Object.keys(inject);
  return new Function(...args, m[0] + '\nreturn ' + name + ';')(...args.map((k) => inject[k]));
}

function setup(result) {
  const env = {
    batches: [{ batchId: 'C-1', due: '2026-12-10T12:00:00.000Z', days: 10, created: '2026-11-30T12:00:00.000Z' }],
    manualTasks: [{ id: 5, created: 'T-5', dueDate: '2026-12-10', caldavSynced: 'x', caldavUid: 'u-5' }],
    calendarEvents: [{ id: 'E-1', startDate: '2026-12-10', endDate: '2026-12-11', caldavSynced: 'y' }],
    toasts: [],
    pushed: []
  };
  const inject = {
    batches: env.batches,
    manualTasks: env.manualTasks,
    calendarEvents: env.calendarEvents,
    MS_PER_DAY: 864e5,
    caldav: { enabled: true },
    apiPatch: () => Promise.resolve(result),
    renderCalendar: () => {},
    pushBatchCaldav: (b) => env.pushed.push(b.batchId),
    pushTaskCaldav: (tk) => env.pushed.push(tk.id),
    pushEventCaldav: (ev) => env.pushed.push(ev.id),
    confirmBookedWindow: (_id, _o, go) => go(),
    calMovedEndDay: () => '2026-12-13',
    toast: (msg, kind) => env.toasts.push(kind + ':' + msg),
    t: (k) => k
  };
  inject.calDropFailed = lift('calDropFailed', inject);
  env.drop = lift('handleCalendarDrop', inject);
  return env;
}

const settle = () => new Promise((r) => setImmediate(r));

describe('calendar drag when the save fails', () => {
  it('a Charge goes back to its old due date', async () => {
    const env = setup({ error: 'offline' });
    env.drop('batch-due', 'C-1', '2026-12-12');
    await settle();
    assert.equal(env.batches[0].due, '2026-12-10T12:00:00.000Z');
    assert.equal(env.batches[0].days, 10);
    assert.deepEqual(env.toasts, ['err:calendar.moveFailed']);
    assert.deepEqual(env.pushed, []);
  });

  it('a task goes back to its old day', async () => {
    const env = setup({ error: 'offline' });
    env.drop('task-due', 'T-5', '2026-12-12');
    await settle();
    assert.equal(env.manualTasks[0].dueDate, '2026-12-10');
    assert.equal(env.manualTasks[0].caldavSynced, 'x');
    assert.deepEqual(env.toasts, ['err:calendar.moveFailed']);
    assert.deepEqual(env.pushed, []);
  });

  it('an event goes back to its old days', async () => {
    const env = setup({ error: 'offline' });
    env.drop('custom', 'E-1', '2026-12-12');
    await settle();
    assert.equal(env.calendarEvents[0].startDate, '2026-12-10');
    assert.equal(env.calendarEvents[0].endDate, '2026-12-11');
    assert.deepEqual(env.toasts, ['err:calendar.moveFailed']);
  });

  it('a successful save keeps the new day and pushes', async () => {
    const env = setup({ ok: true });
    env.drop('task-due', 'T-5', '2026-12-12');
    await settle();
    assert.equal(env.manualTasks[0].dueDate, '2026-12-12');
    assert.deepEqual(env.toasts, []);
    assert.deepEqual(env.pushed, [5]);
  });

  for (const lang of ['de', 'en', 'pt']) {
    it(lang + ' has the message', () => {
      assert.match(
        fs.readFileSync(path.join(__dirname, '..', 'lang', lang + '.js'), 'utf8'),
        /'calendar\.moveFailed':/
      );
    });
  }
});
