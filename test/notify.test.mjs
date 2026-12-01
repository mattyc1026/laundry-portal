import assert from 'node:assert/strict';
import test from 'node:test';

import { addDays, toKey } from '../src/lib/date.js';
import { buildNotifications, towelReminders } from '../src/lib/notify.js';
import { resolveDay } from '../src/lib/schedule.js';
import {
  book,
  defaultState,
  removeBooking,
  setBlocked,
  setGroupDay,
  setGroupTowels,
  setTowels,
  setUserGroup,
  updateGroup,
} from '../src/lib/store.js';

const AM9 = 540;
const PM12 = 720;

const TODAY = toKey(new Date());

/** Next occurrence of a weekday, at least 3 days out. */
function future(dow, minAhead = 3) {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + minAhead);
  while (d.getDay() !== dow) d.setDate(d.getDate() + 1);
  return toKey(d);
}

function notes(prev, next, actor) {
  return buildNotifications(prev, next, actor, TODAY);
}
function forUser(list, id) {
  return list.filter((n) => n.userId === id);
}

test('nothing is sent when nothing changed', () => {
  const state = defaultState();
  assert.deepEqual(notes(state, state, 'matthewc'), []);
});

test('taking another group\'s time tells that group, and not the person who took it', () => {
  const monday = future(1);
  const first = book(defaultState(), { key: monday, groupId: 'malakai', start: AM9, end: PM12, actorId: 'malakail' }).state;
  const taken = book(first, {
    key: monday, groupId: 'scott-starla', start: AM9, end: PM12,
    actorId: 'scottc', mode: 'replace', acknowledged: true,
  });
  assert.equal(taken.result.ok, true);

  const out = notes(first, taken.state, 'scottc');
  assert.equal(forUser(out, 'malakail').length, 1);
  assert.match(forUser(out, 'malakail')[0].body, /Scott took your/);
  assert.equal(forUser(out, 'scottc').length, 0);
  assert.equal(forUser(out, 'starlac').length, 0, 'the taker\'s own group is not told it gained time');
});

test('the admin removing someone\'s booking tells them', () => {
  const monday = future(1);
  const booked = book(defaultState(), { key: monday, groupId: 'malakai', start: AM9, end: PM12, actorId: 'malakail' }).state;
  const id = resolveDay(booked, monday).bookings.find((b) => b.groupId === 'malakai').id;
  const removed = removeBooking(booked, monday, id, 'matthewc').state;

  const out = forUser(notes(booked, removed, 'matthewc'), 'malakail');
  assert.equal(out.length, 1);
  assert.match(out[0].body, /removed by Matthew/);
});

test('changing a group\'s recurring day sends one message, not one per date', () => {
  const prev = defaultState();
  const next = setGroupDay(prev, 'malakai', 1, 'matthewc').state;
  const out = forUser(notes(prev, next, 'matthewc'), 'malakail');
  assert.equal(out.length, 1);
  assert.match(out[0].body, /Your recurring day is now Monday\./);
  assert.doesNotMatch(out[0].body, /Plus/);
});

test('the person who made the change is never told, but their group partner is', () => {
  const monday = future(1);
  const booked = book(defaultState(), { key: monday, groupId: 'matthew-michael', start: AM9, end: PM12, actorId: 'matthewc' }).state;
  const id = resolveDay(booked, monday).bookings.find((b) => b.groupId === 'matthew-michael').id;
  const removed = removeBooking(booked, monday, id, 'matthewc').state;

  const out = notes(booked, removed, 'matthewc');
  assert.equal(forUser(out, 'matthewc').length, 0);
  assert.equal(forUser(out, 'miker').length, 1);
});

test('moving someone into a group tells them', () => {
  const prev = defaultState();
  const next = setUserGroup(prev, 'miker', 'malakai', 'matthewc').state;
  const out = forUser(notes(prev, next, 'matthewc'), 'miker');
  assert.equal(out.length, 1);
  assert.match(out[0].body, /now on the calendar as MALAKAI/);
});

test('renaming a group and recoloring it tell its members', () => {
  const prev = defaultState();
  const next = updateGroup(prev, 'scott-starla', { label: 'S + S', color: '#123456' }, 'matthewc').state;
  const out = notes(prev, next, 'matthewc');
  assert.equal(forUser(out, 'scottc').length, 1);
  assert.match(forUser(out, 'scottc')[0].body, /now called S \+ S/);
  assert.match(forUser(out, 'scottc')[0].body, /color/);
  assert.equal(forUser(out, 'starlac').length, 1);
});

test('blocking a day tells the groups booked on it', () => {
  const sunday = future(0); // malakai's recurring day
  const prev = defaultState();
  const next = setBlocked(prev, sunday, true, 'matthewc').state;
  const out = forUser(notes(prev, next, 'matthewc'), 'malakail');
  assert.equal(out.length, 1);
  assert.match(out[0].body, /blocked by Matthew/);
});

test('switching towels on for one date tells that group', () => {
  const sunday = future(0);
  const prev = defaultState();
  const was = resolveDay(prev, sunday).bookings.find((b) => b.groupId === 'malakai').towels;
  const next = setTowels(prev, sunday, 'malakai', !was, 'matthewc').state;
  const out = forUser(notes(prev, next, 'matthewc'), 'malakail');
  assert.equal(out.length, 1);
  assert.match(out[0].body, new RegExp(`Towels are now ${was ? 'off' : 'on'}`));
});

test('changing a group\'s towel setting sends one summary line', () => {
  const prev = defaultState();
  const next = setGroupTowels(prev, 'malakai', 'weekly', 'matthewc').state;
  const out = forUser(notes(prev, next, 'matthewc'), 'malakail');
  assert.equal(out.length, 1);
  assert.match(out[0].body, /towel duty is now set to every week/);
  assert.doesNotMatch(out[0].body, /Plus/);
});

test('towel reminders go to the groups with towels on tomorrow, and only them', () => {
  const state = setGroupTowels(defaultState(), 'malakai', 'weekly', 'matthewc').state;
  const sunday = future(0);
  const saturday = toKey(addDays(new Date(`${sunday}T12:00:00`), -1));
  const out = towelReminders(state, saturday, sunday);
  assert.deepEqual(out.map((n) => n.userId), ['malakail']);
  assert.match(out[0].body, /towels on/);

  const monday = future(1);
  const sundayBefore = toKey(addDays(new Date(`${monday}T12:00:00`), -1));
  assert.deepEqual(towelReminders(state, sundayBefore, monday), []);
});

test('no towel reminder goes out when towel duty is switched off', () => {
  const base = setGroupTowels(defaultState(), 'malakai', 'weekly', 'matthewc').state;
  const state = { ...base, settings: { ...base.settings, towelRotation: false } };
  const sunday = future(0);
  const saturday = toKey(addDays(new Date(`${sunday}T12:00:00`), -1));
  assert.deepEqual(towelReminders(state, saturday, sunday), []);
});
