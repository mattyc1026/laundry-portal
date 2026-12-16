import assert from 'node:assert/strict';
import test from 'node:test';

import { addDays, toKey } from '../src/lib/date.js';
import { autoApproveMessages, buildNotifications, reminderInterval, requestReminders } from '../src/lib/notify.js';
import { resolveDay } from '../src/lib/schedule.js';
import {
  autoApproveRequests,
  book,
  cancelRequest,
  defaultState,
  markReminded,
  normalize,
  removeBooking,
  requestRemoval,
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
const slots = (state, key) => resolveDay(state, key).bookings.map((b) => `${b.groupId}@${b.start}-${b.end}`);

/* Sunday belongs to malakai (malakail) all day by default. matthewc is the admin. */
const ask = (state, extra = {}) =>
  requestTime(state, { key: future(0), groupId: 'matthew-michael', start: AM9, end: PM12, actorId: 'matthewc', ...extra });

test('the admin can send a request instead of taking the time', () => {
  const before = defaultState();
  const out = ask(before, { note: 'Big load' });
  assert.equal(out.result.ok, true, out.result.message);
  assert.equal(out.state.requests.length, 1);
  assert.deepEqual(out.state.requests[0].targets, ['malakai']);
  assert.deepEqual(slots(out.state, future(0)), slots(before, future(0)), 'nothing changes yet');
});

test('anyone can send a request for their own group, not for someone else', () => {
  const own = requestTime(defaultState(), { key: future(0), groupId: 'scott-starla', start: AM9, end: PM12, actorId: 'scottc' });
  assert.equal(own.result.ok, true, own.result.message);
  assert.equal(own.state.requests.length, 1);
  const other = requestTime(defaultState(), { key: future(0), groupId: 'alyssa-josiah', start: AM9, end: PM12, actorId: 'scottc' });
  assert.equal(other.result.ok, false);
});

test('a group member can withdraw their group\'s request', () => {
  const asked = requestTime(defaultState(), { key: future(0), groupId: 'scott-starla', start: AM9, end: PM12, actorId: 'scottc' }).state;
  assert.equal(cancelRequest(asked, asked.requests[0].id, 'starlac').result.ok, true);
});

test('the admin can still take time directly', () => {
  const out = book(defaultState(), { key: future(0), groupId: 'matthew-michael', start: AM9, end: PM12, actorId: 'matthewc', mode: 'replace' });
  assert.equal(out.result.ok, true);
  assert.equal(out.state.requests.length, 0);
});

test('approving hands over only the overlapping time', () => {
  const asked = ask(defaultState()).state;
  const out = respondToRequest(asked, asked.requests[0].id, true, 'malakail');
  assert.equal(out.result.ok, true, out.result.message);
  assert.equal(out.state.requests.length, 0);
  assert.deepEqual(slots(out.state, future(0)), ['malakai@0-540', 'matthew-michael@540-720', 'malakai@720-1440']);
});

test('declining leaves the calendar alone', () => {
  const before = defaultState();
  const asked = ask(before).state;
  const out = respondToRequest(asked, asked.requests[0].id, false, 'malakail');
  assert.equal(out.result.ok, true);
  assert.equal(out.state.requests.length, 0);
  assert.deepEqual(slots(out.state, future(0)), slots(before, future(0)));
});

test('the admin cannot approve their own request, and bystanders cannot answer', () => {
  const asked = ask(defaultState()).state;
  const id = asked.requests[0].id;
  assert.equal(respondToRequest(asked, id, true, 'matthewc').result.ok, false);
  assert.equal(respondToRequest(asked, id, true, 'scottc').result.ok, false);
});

test('a request over two groups needs both to approve', () => {
  const monday = future(1);
  let state = book(defaultState(), { key: monday, groupId: 'malakai', start: AM9, end: PM12, actorId: 'malakail' }).state;
  state = book(state, { key: monday, groupId: 'alyssa-josiah', start: PM12, end: PM3, actorId: 'alyssac' }).state;
  state = requestTime(state, { key: monday, groupId: 'matthew-michael', start: AM9, end: PM3, actorId: 'matthewc' }).state;
  const id = state.requests[0].id;
  const half = respondToRequest(state, id, true, 'malakail');
  assert.match(half.result.message, /Still waiting on ALYSSA \+ JOSIAH/);
  assert.deepEqual(slots(half.state, monday), slots(state, monday));
  const done = respondToRequest(half.state, id, true, 'alyssac');
  assert.deepEqual(slots(done.state, monday), ['matthew-michael@540-900']);
});

test('the admin can withdraw a request', () => {
  const asked = ask(defaultState()).state;
  assert.equal(cancelRequest(asked, asked.requests[0].id, 'malakail').result.ok, false);
  const out = cancelRequest(asked, asked.requests[0].id, 'matthewc');
  assert.equal(out.result.ok, true);
  assert.equal(out.state.requests.length, 0);
});

test('a swap request hands over the offered day when approved', () => {
  const sunday = future(0);
  const saturday = future(6); // matthew-michael's day
  const asked = ask(defaultState(), { start: 0, end: 1440, mode: 'swap', swapKey: saturday });
  assert.equal(asked.result.ok, true, asked.result.message);
  const out = respondToRequest(asked.state, asked.state.requests[0].id, true, 'malakail');
  assert.deepEqual(slots(out.state, sunday), ['matthew-michael@0-1440']);
  assert.deepEqual(slots(out.state, saturday), ['malakai@0-1440']);
});

test('an unanswered request is approved automatically when its time arrives', () => {
  const sunday = future(0);
  const asked = ask(defaultState()).state;
  assert.equal(autoApproveRequests(asked, sunday, AM9 - 1).outcomes.length, 0);
  const due = autoApproveRequests(asked, sunday, AM9);
  assert.equal(due.outcomes[0].outcome, 'approved');
  assert.equal(due.state.requests.length, 0);
  assert.ok(slots(due.state, sunday).includes('matthew-michael@540-720'));
  const msgs = autoApproveMessages(asked, due.outcomes);
  assert.ok(msgs.some((m) => m.userId === 'malakail' && /approved automatically/.test(m.body)));
});

test('reminders speed up as the date gets closer', () => {
  assert.equal(reminderInterval(10 * 24 * 60), 48 * 60);
  assert.equal(reminderInterval(5 * 24 * 60), 24 * 60);
  assert.equal(reminderInterval(60 * 60), 6 * 60);
  assert.equal(reminderInterval(30 * 60), 2 * 60);
  assert.equal(reminderInterval(5 * 60), 60);
});

test('reminders only go out between 8 AM and 9 PM, to whoever still has to answer', () => {
  const sunday = future(0);
  const asked = ask(defaultState()).state;
  const id = asked.requests[0].id;
  const stale = markReminded(asked, [id], new Date(Date.now() - 10 * 86400000).toISOString());
  const nowKey = toKey(addDays(new Date(`${sunday}T12:00:00`), -1));
  assert.equal(requestReminders(stale, { nowMs: Date.now(), nowKey, nowMinutes: 22 * 60 }).messages.length, 0);
  const day = requestReminders(stale, { nowMs: Date.now(), nowKey, nowMinutes: 10 * 60 });
  assert.deepEqual(day.messages.map((m) => m.userId), ['malakail']);
});

test('the person asked is notified with the note; approval tells the admin once', () => {
  const before = defaultState();
  const asked = ask(before, { note: 'Big load' }).state;
  const sent = buildNotifications(before, asked, 'matthewc', TODAY);
  assert.deepEqual(sent.map((m) => m.userId), ['malakail']);
  assert.match(sent[0].body, /"Big load"/);

  const done = respondToRequest(asked, asked.requests[0].id, true, 'malakail').state;
  const out = buildNotifications(asked, done, 'malakail', TODAY);
  const matt = out.filter((m) => m.userId === 'matthewc');
  assert.equal(matt.length, 1);
  assert.match(matt[0].body, /approved your request/);
});

test('requests sync through the database and come back intact', () => {
  const before = defaultState();
  const after = ask(before).state;
  const id = after.requests[0].id;
  const updates = diffState(before, after, 'matthewc');
  assert.ok(updates[`requests/${id}`]);
  const snap = { requests: { [id]: JSON.parse(JSON.stringify(updates[`requests/${id}`])) } };
  delete snap.requests[id].approvals;
  assert.equal(normalize(stateFromSnapshot(snap, before, {})).requests.length, 1);
  assert.equal(normalize(stateFromSnapshot({}, after, {})).requests.length, 0);
});

/* ---- Removal requests ---------------------------------------------------- */

test('asking someone to come off a day sends a request and removes them once approved', () => {
  const sunday = future(0);
  const state = defaultState();
  const id = resolveDay(state, sunday).bookings[0].id;
  const asked = requestRemoval(state, { key: sunday, bookingId: id, note: 'Need it', actorId: 'scottc' });
  assert.equal(asked.result.ok, true, asked.result.message);
  assert.equal(asked.state.requests[0].kind, 'remove');
  assert.deepEqual(slots(asked.state, sunday), slots(state, sunday), 'nothing changes yet');

  const sent = buildNotifications(state, asked.state, 'scottc', TODAY);
  assert.deepEqual(sent.map((m) => m.userId), ['malakail']);
  assert.match(sent[0].body, /asking you to come off/);

  const done = respondToRequest(asked.state, asked.state.requests[0].id, true, 'malakail');
  assert.equal(done.result.ok, true, done.result.message);
  assert.deepEqual(slots(done.state, sunday), []);
  const told = buildNotifications(asked.state, done.state, 'malakail', TODAY);
  assert.ok(told.some((m) => m.userId === 'scottc' && /MALAKAI is off/.test(m.body)));
});

test('a removal nobody answers happens automatically when that time arrives', () => {
  const sunday = future(0);
  const state = defaultState();
  const id = resolveDay(state, sunday).bookings[0].id;
  const asked = requestRemoval(state, { key: sunday, bookingId: id, actorId: 'scottc' }).state;
  const due = autoApproveRequests(asked, sunday, 0);
  assert.equal(due.outcomes[0].outcome, 'approved');
  assert.deepEqual(slots(due.state, sunday), []);
});

test('declining a removal keeps them on the day; the admin can still remove directly', () => {
  const sunday = future(0);
  const state = defaultState();
  const id = resolveDay(state, sunday).bookings[0].id;
  const asked = requestRemoval(state, { key: sunday, bookingId: id, actorId: 'scottc' }).state;
  const no = respondToRequest(asked, asked.requests[0].id, false, 'malakail').state;
  assert.deepEqual(slots(no, sunday), slots(state, sunday));
  assert.equal(removeBooking(state, sunday, id, 'matthewc').result.ok, true);
});
