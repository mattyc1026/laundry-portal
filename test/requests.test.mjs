import assert from 'node:assert/strict';
import test from 'node:test';

import { addDays, toKey } from '../src/lib/date.js';
import { buildNotifications, reminderInterval, requestReminders, autoApproveMessages } from '../src/lib/notify.js';
import { resolveDay } from '../src/lib/schedule.js';
import {
  autoApproveRequests,
  book,
  cancelRequest,
  defaultState,
  markReminded,
  normalize,
  removeBooking,
  requestTime,
  respondToRequest,
} from '../src/lib/store.js';
import { diffState, stateFromSnapshot } from '../src/lib/sync-diff.js';

const AM9 = 540;
const PM12 = 720;
const PM3 = 900;
const TODAY = toKey(new Date());

function future(dow, minAhead = 3) {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + minAhead);
  while (d.getDay() !== dow) d.setDate(d.getDate() + 1);
  return toKey(d);
}
const labelsOn = (state, key) => resolveDay(state, key).bookings.map((b) => `${b.groupId}@${b.start}-${b.end}`);

/* Sunday belongs to malakai (malakail) all day by default. */

test('asking for someone else\'s time sends a request and books nothing yet', () => {
  const sunday = future(0);
  const before = defaultState();
  const out = requestTime(before, {
    key: sunday, groupId: 'scott-starla', start: AM9, end: PM12, note: 'Big load', actorId: 'scottc',
  });
  assert.equal(out.result.ok, true);
  assert.match(out.result.message, /Request sent to MALAKAI/);
  assert.equal(out.state.requests.length, 1);
  assert.deepEqual(out.state.requests[0].targets, ['malakai']);
  assert.deepEqual(labelsOn(out.state, sunday), labelsOn(before, sunday), 'the calendar is unchanged');
});

test('asking for free time just books it', () => {
  const monday = future(1);
  const out = requestTime(defaultState(), { key: monday, groupId: 'scott-starla', start: AM9, end: PM12, actorId: 'scottc' });
  assert.equal(out.result.ok, true);
  assert.equal(out.state.requests.length, 0);
  assert.deepEqual(labelsOn(out.state, monday), ['scott-starla@540-720']);
});

test('approving gives the requester only the overlapping part', () => {
  const sunday = future(0);
  const asked = requestTime(defaultState(), { key: sunday, groupId: 'scott-starla', start: AM9, end: PM12, actorId: 'scottc' }).state;
  const id = asked.requests[0].id;
  const out = respondToRequest(asked, id, true, 'malakail');
  assert.equal(out.result.ok, true, out.result.message);
  assert.equal(out.state.requests.length, 0);
  assert.deepEqual(labelsOn(out.state, sunday), ['malakai@0-540', 'scott-starla@540-720', 'malakai@720-1440']);
});

test('declining leaves the calendar alone', () => {
  const sunday = future(0);
  const before = defaultState();
  const asked = requestTime(before, { key: sunday, groupId: 'scott-starla', start: AM9, end: PM12, actorId: 'scottc' }).state;
  const out = respondToRequest(asked, asked.requests[0].id, false, 'malakail');
  assert.equal(out.result.ok, true);
  assert.equal(out.state.requests.length, 0);
  assert.deepEqual(labelsOn(out.state, sunday), labelsOn(before, sunday));
});

test('only the people whose time it is can answer', () => {
  const sunday = future(0);
  const asked = requestTime(defaultState(), { key: sunday, groupId: 'scott-starla', start: AM9, end: PM12, actorId: 'scottc' }).state;
  const id = asked.requests[0].id;
  assert.equal(respondToRequest(asked, id, true, 'starlac').result.ok, false, 'the requester\'s own group cannot approve');
  assert.equal(respondToRequest(asked, id, true, 'miker').result.ok, false, 'a bystander cannot approve');
  assert.equal(respondToRequest(asked, id, true, 'matthewc').result.ok, true, 'the admin can');
});

test('a request over two groups needs both to approve', () => {
  const monday = future(1);
  let state = book(defaultState(), { key: monday, groupId: 'malakai', start: AM9, end: PM12, actorId: 'malakail' }).state;
  state = book(state, { key: monday, groupId: 'alyssa-josiah', start: PM12, end: PM3, actorId: 'alyssac' }).state;
  state = requestTime(state, { key: monday, groupId: 'scott-starla', start: AM9, end: PM3, actorId: 'scottc' }).state;
  const id = state.requests[0].id;
  assert.deepEqual([...state.requests[0].targets].sort(), ['alyssa-josiah', 'malakai']);

  const half = respondToRequest(state, id, true, 'malakail');
  assert.match(half.result.message, /Still waiting on ALYSSA \+ JOSIAH/);
  assert.deepEqual(labelsOn(half.state, monday), labelsOn(state, monday), 'nothing moves on a partial approval');

  const done = respondToRequest(half.state, id, true, 'alyssac');
  assert.equal(done.result.ok, true);
  assert.deepEqual(labelsOn(done.state, monday), ['scott-starla@540-900']);
});

test('the requester can withdraw, nobody else in their way can', () => {
  const sunday = future(0);
  const asked = requestTime(defaultState(), { key: sunday, groupId: 'scott-starla', start: AM9, end: PM12, actorId: 'scottc' }).state;
  const id = asked.requests[0].id;
  assert.equal(cancelRequest(asked, id, 'malakail').result.ok, false);
  const out = cancelRequest(asked, id, 'starlac');
  assert.equal(out.result.ok, true);
  assert.equal(out.state.requests.length, 0);
});

test('the same time cannot be requested twice while one is waiting', () => {
  const sunday = future(0);
  const asked = requestTime(defaultState(), { key: sunday, groupId: 'scott-starla', start: AM9, end: PM12, actorId: 'scottc' }).state;
  const again = requestTime(asked, { key: sunday, groupId: 'scott-starla', start: AM9, end: PM3, actorId: 'starlac' });
  assert.equal(again.result.ok, false);
});

test('a swap request hands over the offered day when approved', () => {
  const sunday = future(0);
  const saturday = future(6); // matthew-michael's day
  const asked = requestTime(defaultState(), {
    key: sunday, groupId: 'matthew-michael', start: 0, end: 1440, mode: 'swap', swapKey: saturday, actorId: 'miker',
  });
  assert.equal(asked.result.ok, true, asked.result.message);
  const out = respondToRequest(asked.state, asked.state.requests[0].id, true, 'malakail');
  assert.equal(out.result.ok, true, out.result.message);
  assert.deepEqual(labelsOn(out.state, sunday), ['matthew-michael@0-1440']);
  assert.deepEqual(labelsOn(out.state, saturday), ['malakai@0-1440']);
});

test('nobody but the admin can remove someone else\'s time', () => {
  const sunday = future(0);
  const state = defaultState();
  const id = resolveDay(state, sunday).bookings[0].id;
  assert.equal(removeBooking(state, sunday, id, 'scottc').result.ok, false);
  assert.equal(removeBooking(state, sunday, id, 'malakail').result.ok, true);
  assert.equal(removeBooking(state, sunday, id, 'matthewc').result.ok, true);
});

test('the admin still books over anyone without a request', () => {
  const sunday = future(0);
  const out = book(defaultState(), { key: sunday, groupId: 'scott-starla', start: AM9, end: PM12, actorId: 'matthewc', mode: 'replace' });
  assert.equal(out.result.ok, true);
  assert.equal(out.state.requests.length, 0);
});

test('someone who books into the requested time after approval starts is asked too', () => {
  const monday = future(1);
  let state = book(defaultState(), { key: monday, groupId: 'malakai', start: AM9, end: PM12, actorId: 'malakail' }).state;
  state = requestTime(state, { key: monday, groupId: 'scott-starla', start: AM9, end: PM3, actorId: 'scottc' }).state;
  state = book(state, { key: monday, groupId: 'alyssa-josiah', start: PM12, end: PM3, actorId: 'alyssac' }).state;
  const out = respondToRequest(state, state.requests[0].id, true, 'malakail');
  assert.match(out.result.message, /also waiting on ALYSSA \+ JOSIAH/);
  assert.equal(out.state.requests.length, 1);
  assert.ok(out.state.requests[0].targets.includes('alyssa-josiah'));
});

test('an unanswered request is approved automatically when its time arrives', () => {
  const sunday = future(0);
  const asked = requestTime(defaultState(), { key: sunday, groupId: 'scott-starla', start: AM9, end: PM12, actorId: 'scottc' }).state;

  const early = autoApproveRequests(asked, sunday, AM9 - 1);
  assert.equal(early.outcomes.length, 0);
  assert.equal(early.state.requests.length, 1);

  const due = autoApproveRequests(asked, sunday, AM9);
  assert.equal(due.outcomes.length, 1);
  assert.equal(due.outcomes[0].outcome, 'approved');
  assert.equal(due.state.requests.length, 0);
  assert.ok(labelsOn(due.state, sunday).includes('scott-starla@540-720'));
  assert.equal(due.state.log[0].action, 'request-auto');

  const msgs = autoApproveMessages(asked, due.outcomes);
  assert.ok(msgs.some((m) => m.userId === 'malakail' && /approved automatically/.test(m.body)));
  assert.ok(msgs.some((m) => m.userId === 'scottc' && /went through automatically/.test(m.body)));
});

test('reminders speed up as the date gets closer', () => {
  assert.equal(reminderInterval(10 * 24 * 60), 48 * 60, 'over a week: every other day');
  assert.equal(reminderInterval(5 * 24 * 60), 24 * 60, 'within a week: daily');
  assert.equal(reminderInterval(60 * 60), 6 * 60, '2 days out: every 6 hours');
  assert.equal(reminderInterval(30 * 60), 2 * 60, '1 day out: every 2 hours');
  assert.equal(reminderInterval(5 * 60), 60, 'within 24 hours: hourly');
});

test('reminders only go out between 8 AM and 9 PM, to whoever still has to answer', () => {
  const sunday = future(0);
  const asked = requestTime(defaultState(), { key: sunday, groupId: 'scott-starla', start: AM9, end: PM12, actorId: 'scottc' }).state;
  const req = asked.requests[0];
  // Pretend the last reminder was long ago.
  const stale = markReminded(asked, [req.id], new Date(Date.now() - 10 * 86400000).toISOString());
  const nowKey = toKey(addDays(new Date(`${sunday}T12:00:00`), -1));

  const night = requestReminders(stale, { nowMs: Date.now(), nowKey, nowMinutes: 22 * 60 });
  assert.equal(night.messages.length, 0);

  const day = requestReminders(stale, { nowMs: Date.now(), nowKey, nowMinutes: 10 * 60 });
  assert.deepEqual(day.messages.map((m) => m.userId), ['malakail']);
  assert.deepEqual(day.reminded, [req.id]);

  const justSent = markReminded(stale, [req.id], new Date().toISOString());
  assert.equal(requestReminders(justSent, { nowMs: Date.now(), nowKey, nowMinutes: 10 * 60 }).messages.length, 0);
});

test('the people asked are notified, with the note, and the requester is not', () => {
  const sunday = future(0);
  const before = defaultState();
  const after = requestTime(before, { key: sunday, groupId: 'scott-starla', start: AM9, end: PM12, note: 'Big load', actorId: 'scottc' }).state;
  const out = buildNotifications(before, after, 'scottc', TODAY);
  assert.deepEqual(out.map((m) => m.userId), ['malakail']);
  assert.match(out[0].body, /Scott is asking for your .* time/);
  assert.match(out[0].body, /"Big load"/);
});

test('approval tells the requester, and is not also reported as "took your time"', () => {
  const sunday = future(0);
  const asked = requestTime(defaultState(), { key: sunday, groupId: 'scott-starla', start: AM9, end: PM12, actorId: 'scottc' }).state;
  const done = respondToRequest(asked, asked.requests[0].id, true, 'malakail').state;
  const out = buildNotifications(asked, done, 'malakail', TODAY);
  const scott = out.filter((m) => m.userId === 'scottc');
  assert.equal(scott.length, 1);
  assert.match(scott[0].body, /Malakai approved your request/);
  assert.equal(out.filter((m) => m.userId === 'malakail').length, 0);
});

test('declining tells the requester', () => {
  const sunday = future(0);
  const asked = requestTime(defaultState(), { key: sunday, groupId: 'scott-starla', start: AM9, end: PM12, actorId: 'scottc' }).state;
  const done = respondToRequest(asked, asked.requests[0].id, false, 'malakail').state;
  const out = buildNotifications(asked, done, 'malakail', TODAY);
  assert.ok(out.some((m) => m.userId === 'scottc' && /declined/.test(m.body)));
  assert.ok(out.some((m) => m.userId === 'starlac' && /declined/.test(m.body)));
});

test('requests sync through the database and come back intact', () => {
  const sunday = future(0);
  const before = defaultState();
  const after = requestTime(before, { key: sunday, groupId: 'scott-starla', start: AM9, end: PM12, note: 'x', actorId: 'scottc' }).state;
  const updates = diffState(before, after, 'scottc');
  const id = after.requests[0].id;
  assert.ok(updates[`requests/${id}`]);

  const snapshot = { requests: { [id]: JSON.parse(JSON.stringify(updates[`requests/${id}`])) } };
  // An empty approvals object is dropped by the database; that must be fine.
  delete snapshot.requests[id].approvals;
  const back = normalize(stateFromSnapshot(snapshot, before, {}));
  assert.equal(back.requests.length, 1);
  assert.deepEqual(back.requests[0].targets, ['malakai']);

  const cleared = normalize(stateFromSnapshot({}, after, {}));
  assert.equal(cleared.requests.length, 0, 'a request gone from the database is gone locally too');
});
