import assert from 'node:assert/strict';
import test from 'node:test';

import { addDays, toKey } from '../src/lib/date.js';
import { buildNotifications } from '../src/lib/notify.js';
import { resolveDay, slotDays, staleDateKeys } from '../src/lib/schedule.js';
import {
  autoApproveRequests,
  book,
  defaultState,
  editBooking,
  normalize,
  requestTime,
  respondToRequest,
  setBlocked,
} from '../src/lib/store.js';
import { endChoices, formatMinutes, formatSlot, startChoices, withStart } from '../src/lib/time.js';

const PM10 = 1320;
const MIDNIGHT = 1440;
const AM1_NEXT = 1500;

function future(dow, minAhead = 3) {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + minAhead);
  while (d.getDay() !== dow) d.setDate(d.getDate() + 1);
  return toKey(d);
}
const after = (key, n = 1) => toKey(addDays(new Date(`${key}T12:00:00`), n));
const slots = (state, key) => resolveDay(state, key).bookings.map((b) => `${b.groupId}@${b.start}-${b.end}`);

/* ---- The picker ---------------------------------------------------------- */

test('noon and midnight are named', () => {
  assert.equal(formatMinutes(0), 'Midnight');
  assert.equal(formatMinutes(720), 'Noon');
  assert.equal(formatMinutes(735), '12:15 PM');
  assert.equal(formatMinutes(15), '12:15 AM');
  assert.equal(formatSlot({ start: PM10, end: MIDNIGHT }), '10:00 PM - Midnight');
  assert.equal(formatSlot({ start: PM10, end: AM1_NEXT }), '10:00 PM - 1:00 AM next day');
  assert.equal(formatSlot({ start: 0, end: MIDNIGHT }), 'All day');
});

test('times come in quarter hours, and midnight can be picked as an end', () => {
  const starts = startChoices(540);
  assert.equal(starts.length, 96);
  assert.ok(starts.every((m) => m % 15 === 0));
  for (const start of starts) {
    const ends = endChoices(start, start + 15);
    assert.equal(ends[0], start + 15);
    assert.ok(ends.includes(MIDNIGHT), `midnight offered after ${start}`);
    assert.ok(ends.every((m) => m % 15 === 0 && m > start && m - start <= MIDNIGHT));
  }
});

test('an older booking off the quarter hour keeps its own time in the list', () => {
  assert.ok(startChoices(547).includes(547));
  assert.ok(endChoices(540, 727).includes(727));
});

test('moving the start always leaves an end that is on offer', () => {
  for (const start of startChoices(0)) {
    const next = withStart({ start: 540, end: 720 }, start);
    assert.ok(endChoices(next.start, next.end).includes(next.end), `start ${start}`);
    assert.ok(next.end <= MIDNIGHT, 'never slips into the next day by itself');
  }
});

/* ---- Midnight ------------------------------------------------------------ */

test('10 PM to midnight stays on its own day', () => {
  const monday = future(1);
  assert.equal(slotDays(monday, { start: PM10, end: MIDNIGHT }).length, 1);
  const out = book(defaultState(), { key: monday, groupId: 'scott-starla', start: PM10, end: MIDNIGHT, actorId: 'scottc' });
  assert.equal(out.result.ok, true);
  assert.deepEqual(slots(out.state, monday), ['scott-starla@1320-1440']);
  assert.deepEqual(slots(out.state, after(monday)), []);
});

test('10 PM to 1 AM puts the last hour on the following day', () => {
  const monday = future(1);
  const out = book(defaultState(), { key: monday, groupId: 'scott-starla', start: PM10, end: AM1_NEXT, actorId: 'scottc' });
  assert.equal(out.result.ok, true);
  assert.deepEqual(slots(out.state, monday), ['scott-starla@1320-1440']);
  assert.deepEqual(slots(out.state, after(monday)), ['scott-starla@0-60']);
});

test('running into someone after midnight needs a request, and approval fills both days', () => {
  const saturday = future(6); // matthew-michael's own day; Sunday is malakai's
  const sunday = after(saturday);
  const slot = { key: saturday, groupId: 'matthew-michael', start: PM10, end: AM1_NEXT, actorId: 'miker' };
  const cleared = normalize({ ...defaultState(), overrides: { [saturday]: { cleared: true, bookings: [] } } });

  const direct = book(cleared, slot);
  assert.equal(direct.result.ok, false);
  assert.match(direct.result.message, /request/i);
  assert.deepEqual(slots(direct.state, saturday), [], 'nothing is half booked');

  const asked = requestTime(cleared, slot);
  assert.equal(asked.result.ok, true, asked.result.message);
  assert.deepEqual(asked.state.requests[0].targets, ['malakai']);
  const saved = normalize(JSON.parse(JSON.stringify(asked.state)));
  assert.equal(saved.requests[0].end, AM1_NEXT, 'the end survives saving');

  const done = respondToRequest(saved, saved.requests[0].id, true, 'malakail');
  assert.equal(done.result.ok, true, done.result.message);
  assert.deepEqual(slots(done.state, saturday), ['matthew-michael@1320-1440']);
  assert.deepEqual(slots(done.state, sunday), ['matthew-michael@0-60', 'malakai@60-1440']);

  const told = buildNotifications(saved, done.state, 'malakail', toKey(new Date()));
  assert.equal(told.filter((m) => m.userId === 'miker').length, 1);
  assert.doesNotMatch(told.find((m) => m.userId === 'miker').body, /booked/);
});

test('a blocked following day stops a slot that runs into it', () => {
  const monday = future(1);
  const state = setBlocked(defaultState(), after(monday), true, 'matthewc').state;
  const out = book(state, { key: monday, groupId: 'scott-starla', start: PM10, end: AM1_NEXT, actorId: 'scottc' });
  assert.equal(out.result.ok, false);
  assert.deepEqual(slots(out.state, monday), []);
});

test('the admin can edit a booking past midnight', () => {
  const monday = future(1);
  const state = book(defaultState(), { key: monday, groupId: 'scott-starla', start: PM10, end: MIDNIGHT, actorId: 'scottc' }).state;
  const id = resolveDay(state, monday).bookings[0].id;
  const out = editBooking(state, monday, id, { groupId: 'scott-starla', start: PM10, end: AM1_NEXT }, 'matthewc');
  assert.deepEqual(slots(out.state, monday), ['scott-starla@1320-1440']);
  assert.deepEqual(slots(out.state, after(monday)), ['scott-starla@0-60']);
});

/* ---- Requests from everyone, not just the admin --------------------------- */

for (const [who, group] of [['scottc', 'scott-starla'], ['alyssac', 'alyssa-josiah'], ['miker', 'matthew-michael'], ['matthewc', 'matthew-michael']]) {
  test(`a request from ${who} goes through once approved, by hand or automatically`, () => {
    const sunday = future(0);
    const asked = requestTime(defaultState(), { key: sunday, groupId: group, start: 540, end: 720, actorId: who }).state;
    const byHand = respondToRequest(asked, asked.requests[0].id, true, 'malakail');
    assert.equal(byHand.result.ok, true, byHand.result.message);
    assert.ok(slots(byHand.state, sunday).includes(`${group}@540-720`));
    const auto = autoApproveRequests(asked, sunday, 540);
    assert.equal(auto.outcomes[0].outcome, 'approved');
    assert.ok(slots(auto.state, sunday).includes(`${group}@540-720`));
  });
}

test('a swap from a non-admin goes through once approved', () => {
  const sunday = future(0);
  const wednesday = future(3); // scott-starla's day
  const asked = requestTime(defaultState(), { key: sunday, groupId: 'scott-starla', start: 0, end: MIDNIGHT, mode: 'swap', swapKey: wednesday, actorId: 'scottc' });
  assert.equal(asked.result.ok, true, asked.result.message);
  const out = respondToRequest(asked.state, asked.state.requests[0].id, true, 'malakail');
  assert.equal(out.result.ok, true, out.result.message);
  assert.deepEqual(slots(out.state, sunday), ['scott-starla@0-1440']);
  assert.deepEqual(slots(out.state, wednesday), ['malakai@0-1440']);
});

test('a time slot cannot be swapped, only requested', () => {
  const out = requestTime(defaultState(), { key: future(0), groupId: 'scott-starla', start: 540, end: 720, mode: 'swap', swapKey: future(3), actorId: 'scottc' });
  assert.equal(out.result.ok, false);
});

/* ---- Clearing old dates --------------------------------------------------- */

test('only dates more than 60 days back are cleared', () => {
  const keys = { '2026-10-01': {}, '2026-10-21': {}, '2026-10-22': {}, '2026-12-25': {}, junk: {} };
  assert.deepEqual(staleDateKeys(keys, '2026-12-21'), ['2026-10-01', '2026-10-21']);
});
