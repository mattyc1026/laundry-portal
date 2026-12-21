/* ==========================================================================
   Store

   One versioned localStorage record. Every state transition is a pure
   function taking state and returning { state, result }, so a rule is
   written once and cannot drift between the calendar, the day sheet and the
   admin view.

   Note on PINs: they are stored as entered. The portal holds a laundry
   schedule and nothing else, which is a deliberate call
   rather than an oversight.
   ========================================================================== */

import { daysBetween, isValidKey, todayKey } from './date.js';
import { applyBooking, conflictsFor, DAY_END, DAY_START, formatSlot, isAllDay } from './time.js';
import { THEMES, DEFAULT_THEME } from './themes.js';
import {
  autoTowels,
  bookingsOf,
  findGroup,
  groupForUser,
  groupLabel,
  isTowelMode,
  newBookingId,
  resolveDay,
  slotDays,
  TOWEL_MODES,
} from './schedule.js';

export const STORAGE_KEY = 'cflp.v3';
export const SESSION_KEY = 'cflp.session.v3';
export const SCHEMA_VERSION = 3;

/** Only this username sees the Admin tab. */
export const ADMIN_USER = 'matthewc';

export const MAX_LOG = 400;

/* ---- Defaults ------------------------------------------------------------ */

export function defaultState() {
  return {
    version: SCHEMA_VERSION,
    users: [
      { id: 'matthewc', firstName: 'Matthew', lastName: 'Cunning', pin: '7420', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'miker', firstName: 'Michael', lastName: 'Reaves', pin: '1473', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'malakail', firstName: 'Malakai', lastName: 'Liverpool', pin: '1111', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'scottc', firstName: 'Scott', lastName: 'Cunning', pin: '5244', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'starlac', firstName: 'Starla', lastName: 'Cunning', pin: '4698', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'alyssac', firstName: 'Alyssa', lastName: 'Cunning', pin: '6842', createdAt: '2026-01-01T00:00:00.000Z' },
    ],
    // How people appear on the calendar. Pairs render as one booking.
    groups: [
      { id: 'malakai', label: 'MALAKAI', members: ['malakail'], color: '#ff375f', towels: 'a', archived: false },
      { id: 'scott-starla', label: 'SCOTT + STARLA', members: ['scottc', 'starlac'], color: '#c8b400', towels: 'a', archived: false },
      { id: 'alyssa-josiah', label: 'ALYSSA + JOSIAH', members: ['alyssac'], color: '#30d158', towels: 'b', archived: false },
      { id: 'matthew-michael', label: 'MATTHEW + MICHAEL', members: ['matthewc', 'miker'], color: '#00b8c4', towels: 'b', archived: false },
    ],
    // Index 0 is Sunday.
    rotation: [
      'malakai',
      null,
      null,
      'scott-starla',
      'alyssa-josiah',
      null,
      'matthew-michael',
    ],
    overrides: {},
    requests: [],
    log: [],
    settings: {
      towelRotation: true,
      householdName: 'Cunning Family',
      theme: 'dark',
      textScale: 1,
      highContrast: false,
      reduceMotion: false,
    },
  };
}

/* ---- Validation ---------------------------------------------------------- */

function sanitizeBooking(raw, groupIds) {
  if (!raw || typeof raw !== 'object') return null;
  if (!groupIds.has(raw.groupId)) return null;
  const start = Number(raw.start);
  const end = Number(raw.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  const s = Math.max(DAY_START, Math.min(DAY_END, Math.round(start)));
  const e = Math.max(DAY_START, Math.min(DAY_END, Math.round(end)));
  if (e - s <= 0) return null;
  return {
    id: String(raw.id || newBookingId()),
    groupId: raw.groupId,
    start: s,
    end: e,
    note: typeof raw.note === 'string' ? raw.note.slice(0, 200) : '',
  };
}

/** Longest note someone can attach to a time request. */
export const REQUEST_NOTE_MAX = 140;

function sanitizeRequest(raw, groupIds, activeIds) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') return null;
  if (!isValidKey(raw.key) || !activeIds.has(raw.groupId)) return null;
  const start = Number(raw.start);
  const end = Number(raw.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end - start <= 0) return null;
  const list = Array.isArray(raw.targets) ? raw.targets : Object.values(raw.targets || {});
  const targets = [...new Set(list.filter((t) => groupIds.has(t) && t !== raw.groupId))];
  if (targets.length === 0) return null;
  const approvals = {};
  Object.entries(raw.approvals && typeof raw.approvals === 'object' ? raw.approvals : {}).forEach(
    ([groupId, yes]) => {
      if (yes === true && targets.includes(groupId)) approvals[groupId] = true;
    }
  );
  const mode = raw.mode === 'swap' && isValidKey(raw.swapKey) ? 'swap' : 'replace';
  return {
    id: raw.id,
    // 'take': the requester wants this time. 'remove': they want the target
    // taken off it.
    kind: raw.kind === 'remove' ? 'remove' : 'take',
    key: raw.key,
    groupId: raw.groupId,
    requesterId: typeof raw.requesterId === 'string' ? raw.requesterId : '',
    start: Math.max(DAY_START, Math.round(start)),
    // A request may run past midnight into the following day.
    end: Math.min(DAY_END * 2, Math.round(end)),
    note: typeof raw.note === 'string' ? raw.note.slice(0, REQUEST_NOTE_MAX) : '',
    mode,
    swapKey: mode === 'swap' ? raw.swapKey : null,
    targets,
    approvals,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
    remindedAt: typeof raw.remindedAt === 'string' ? raw.remindedAt : null,
  };
}

/**
 * Realtime Database hands back a list with gaps as an object keyed by index,
 * and drops empty lists altogether. This turns either shape into an array.
 */
function asList(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    return Object.keys(value)
      .sort((a, b) => Number(a) - Number(b))
      .map((k) => value[k]);
  }
  return [];
}

/** Recurring weekday slots by index, whatever shape the database returned. */
function rotationSlots(value) {
  const slots = Array.from({ length: 7 }, () => null);
  if (Array.isArray(value)) {
    value.forEach((v, i) => {
      if (i < 7) slots[i] = v;
    });
  } else if (value && typeof value === 'object') {
    Object.entries(value).forEach(([k, v]) => {
      const i = Number(k);
      if (Number.isInteger(i) && i >= 0 && i < 7) slots[i] = v;
    });
  }
  return slots;
}

/**
 * What the old automatic towel rotation did for a group, so data saved before
 * towels became a per group setting keeps behaving exactly the same. Groups
 * shared the duty in blocks of two, alternating week to week.
 */
function legacyTowelMode(index, count) {
  if (count <= 0) return 'off';
  const perWeek = Math.max(1, Math.ceil(count / 2));
  const blocks = Math.ceil(count / perWeek);
  if (blocks <= 1) return 'weekly';
  return Math.floor(index / perWeek) === 0 ? 'a' : 'b';
}

export function normalize(raw) {
  const base = defaultState();
  if (!raw || typeof raw !== 'object') return base;

  const users = (Array.isArray(raw.users) ? raw.users : base.users)
    .map((u) => {
      if (!u || typeof u.id !== 'string' || !u.id.trim()) return null;
      return {
        id: u.id.trim().toLowerCase(),
        firstName: typeof u.firstName === 'string' ? u.firstName : '',
        lastName: typeof u.lastName === 'string' ? u.lastName : '',
        pin: typeof u.pin === 'string' ? u.pin : '',
        createdAt: u.createdAt || null,
      };
    })
    .filter(Boolean);

  // The admin account must always exist or nobody can reach the admin tab.
  if (!users.some((u) => u.id === ADMIN_USER)) {
    users.push(base.users.find((u) => u.id === ADMIN_USER));
  }

  const userIds = new Set(users.map((u) => u.id));
  const groups = asList(raw.groups && (Array.isArray(raw.groups) || typeof raw.groups === 'object') ? raw.groups : base.groups)
    .map((g, i) => {
      if (!g || typeof g.id !== 'string' || !g.label) return null;
      return {
        id: g.id,
        label: String(g.label).slice(0, 40),
        members: asList(g.members).filter((m) => userIds.has(m)),
        color: typeof g.color === 'string' ? g.color : base.groups[i % base.groups.length].color,
        towels: isTowelMode(g.towels) ? g.towels : null,
        archived: g.archived === true,
      };
    })
    .filter(Boolean);

  // Data saved before towels were a per group setting has no value yet. Fill
  // it in from what the old automatic rotation would have done.
  const inUse = groups.filter((g) => !g.archived);
  groups.forEach((g) => {
    if (g.towels !== null) return;
    g.towels = g.archived ? 'off' : legacyTowelMode(inUse.indexOf(g), inUse.length);
  });

  // An archived group holds no recurring day, no members and no towel duty,
  // but stays so its one off bookings keep their name and colour.
  groups.forEach((g) => {
    if (g.archived) {
      g.members = [];
      g.towels = 'off';
    }
  });

  const groupIds = new Set(groups.map((g) => g.id));
  const activeIds = new Set(inUse.map((g) => g.id));

  const rotation = rotationSlots(raw.rotation === undefined || raw.rotation === null ? base.rotation : raw.rotation).map(
    (v) => (typeof v === 'string' && activeIds.has(v) ? v : null)
  );

  const overrides = {};
  Object.entries(raw.overrides && typeof raw.overrides === 'object' ? raw.overrides : {}).forEach(
    ([key, value]) => {
      if (!isValidKey(key) || !value || typeof value !== 'object') return;
      const entry = {};
      if (Array.isArray(value.bookings)) {
        entry.bookings = value.bookings.map((b) => sanitizeBooking(b, groupIds)).filter(Boolean);
      }
      if (value.blocked === true) entry.blocked = true;
      if (value.cleared === true) entry.cleared = true;
      if (value.towels && typeof value.towels === 'object') {
        const towels = {};
        Object.entries(value.towels).forEach(([groupId, on]) => {
          if (groupIds.has(groupId) && typeof on === 'boolean') towels[groupId] = on;
        });
        if (Object.keys(towels).length > 0) entry.towels = towels;
      }
      if (Object.keys(entry).length > 0) overrides[key] = entry;
    }
  );

  const rawRequests = Array.isArray(raw.requests)
    ? raw.requests
    : Object.values(raw.requests && typeof raw.requests === 'object' ? raw.requests : {});
  const requests = rawRequests
    .map((r) => sanitizeRequest(r, groupIds, activeIds))
    .filter(Boolean)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  const log = (Array.isArray(raw.log) ? raw.log : [])
    .filter((e) => e && typeof e === 'object' && e.action)
    .slice(0, MAX_LOG)
    .map((e) => ({
      id: String(e.id || Math.random()),
      at: e.at || new Date().toISOString(),
      actorId: typeof e.actorId === 'string' ? e.actorId : 'unknown',
      action: String(e.action).slice(0, 40),
      detail: typeof e.detail === 'string' ? e.detail.slice(0, 240) : '',
      ...(typeof e.requestId === 'string' ? { requestId: e.requestId } : {}),
    }));

  const s = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
  const scale = Number(s.textScale);

  return {
    version: SCHEMA_VERSION,
    users,
    groups,
    rotation,
    overrides,
    requests,
    log,
    settings: {
      towelRotation: s.towelRotation !== false,
      householdName:
        typeof s.householdName === 'string' && s.householdName.trim()
          ? s.householdName.trim().slice(0, 40)
          : base.settings.householdName,
      // A theme that has since been retired falls back to the default.
      theme: typeof s.theme === 'string' && THEMES[s.theme] ? s.theme : DEFAULT_THEME,
      textScale: Number.isFinite(scale) && scale >= 0.85 && scale <= 1.5 ? scale : 1,
      highContrast: s.highContrast === true,
      reduceMotion: s.reduceMotion === true,
    },
  };
}

/* ---- Persistence --------------------------------------------------------- */

export function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return normalize(JSON.parse(raw));
  } catch {
    // Corrupt record. A clean install beats a blank screen.
  }
  return defaultState();
}

export function saveState(state) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

export function loadSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function saveSession(userId) {
  try {
    if (userId) localStorage.setItem(SESSION_KEY, JSON.stringify({ userId }));
    else localStorage.removeItem(SESSION_KEY);
  } catch {
    // Private browsing. They sign in again next visit.
  }
}

/* ---- Helpers ------------------------------------------------------------- */

function ok(state, message, type = 'success') {
  return { state, result: { ok: true, message, type } };
}
function fail(state, message) {
  return { state, result: { ok: false, message, type: 'error' } };
}

/** Appends to the activity history the admin tab reads. */
function logged(state, actorId, action, detail, extra = {}) {
  const entry = {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    at: new Date().toISOString(),
    actorId,
    action,
    detail,
    ...extra,
  };
  return { ...state, log: [entry, ...state.log].slice(0, MAX_LOG) };
}

function setBookings(state, key, bookings) {
  const overrides = { ...state.overrides };
  const prev = overrides[key] || {};
  if (bookings.length === 0) {
    overrides[key] = { ...prev, bookings: [], cleared: true };
  } else {
    overrides[key] = { ...prev, bookings, cleared: false };
  }
  delete overrides[key].blocked;
  return { ...state, overrides };
}

export function userLabel(state, userId) {
  const user = state.users.find((u) => u.id === userId);
  if (!user) return userId;
  return [user.firstName, user.lastName].filter(Boolean).join(' ') || user.id;
}

/* ---- Booking ------------------------------------------------------------- */

export function isAdminId(actorId) {
  return actorId === ADMIN_USER;
}

/**
 * Places a booking, resolving any conflict.
 *
 * `mode` decides what happens to whoever is already there:
 *   'free'    nothing was in the way
 *   'replace' the incoming group takes the time, splitting or trimming the
 *             existing booking as needed
 *   'swap'    same as replace, and the displaced group is given the
 *             incoming group's chosen day in exchange
 *
 * An end past midnight carries on into the following day.
 *
 * Only the admin can displace someone this way; everyone else sends a
 * request (see requestTime).
 */
export function book(state, booking) {
  return placeBooking(state, booking, isAdminId(booking.actorId));
}

/**
 * Does the work for book. `force` lets the booking displace whoever is
 * there: true for the admin, and for a request that has been approved, no
 * matter who sent it.
 */
function placeBooking(state, { key, groupId, start, end, actorId, mode = 'free', swapWith = null }, force) {
  if (!isValidKey(key)) return fail(state, 'That date is not valid.');
  if (!findGroup(state, groupId)) return fail(state, 'That user no longer exists.');
  if (end - start <= 0) return fail(state, 'The end time has to be after the start time.');

  const label = groupLabel(state, groupId);
  const displaced = [];
  let didSplit = false;
  let next = state;

  for (const part of slotDays(key, { start, end })) {
    const day = resolveDay(state, part.key);
    if (!day) return fail(state, 'That date is not valid.');
    if (day.blocked) {
      return fail(state, part.key === key ? 'That day is blocked. Unblock it first.' : 'The next day is blocked.');
    }
    if (day.isPast && !force) return fail(state, 'That day has already passed.');

    const current = bookingsOf(state, part.key);
    const incoming = { id: newBookingId(), groupId, start: part.start, end: part.end, note: '' };
    const clashes = conflictsFor(current, incoming);
    if (!force && clashes.some((c) => c.groupId !== groupId)) {
      return fail(state, 'That time is taken. Send them a request instead.');
    }
    if (!force && clashes.length > 0) {
      return fail(state, 'You already have overlapping time then.');
    }

    const applied = applyBooking(current, incoming);
    next = setBookings(next, part.key, applied.bookings);
    displaced.push(...applied.displaced.filter((d) => d.booking.groupId !== groupId));
    didSplit = didSplit || applied.didSplit;
  }

  const slotLabel = formatSlot({ start, end });
  const displacedLabels = [...new Set(displaced.map((d) => groupLabel(state, d.booking.groupId)))];

  if (mode === 'swap') {
    if (!swapWith || !isValidKey(swapWith.key)) {
      return fail(state, 'Pick one of your days to give in exchange.');
    }
    const otherGroupId = displaced[0]?.booking.groupId;
    if (!otherGroupId) return fail(state, 'There is nobody to swap with on that day.');

    const swapDay = resolveDay(next, swapWith.key);
    if (!swapDay || (swapDay.isPast && !force) || swapDay.blocked) {
      return fail(state, 'That day is not available to give away.');
    }
    const swapCurrent = bookingsOf(next, swapWith.key);
    const mine = swapCurrent.filter((b) => b.groupId === groupId);
    if (mine.length === 0) return fail(state, `${label} does not have a booking on the day offered.`);

    // Everything they hold on the offered day changes hands.
    const handed = mine.reduce(
      (list, b) => applyBooking(list, { ...b, id: newBookingId(), groupId: otherGroupId }).bookings,
      swapCurrent.filter((b) => b.groupId !== groupId)
    );
    next = setBookings(next, swapWith.key, handed);
    next = logged(
      next,
      actorId,
      'swap',
      `${label} took ${slotLabel} on ${key} from ${displacedLabels.join(', ')} and gave them ${swapWith.key}`
    );
    return ok(next, `Swapped. ${displacedLabels.join(', ')} now has ${swapWith.key}.`);
  }

  if (displacedLabels.length > 0) {
    next = logged(
      next,
      actorId,
      'replace',
      `${label} took ${slotLabel} on ${key} from ${displacedLabels.join(', ')}${didSplit ? ' (their time was split around it)' : ''}`
    );
    return ok(
      next,
      didSplit
        ? `Booked. ${displacedLabels.join(', ')} keeps the time either side.`
        : `Booked. ${displacedLabels.join(', ')} was removed from that time.`
    );
  }

  next = logged(next, actorId, 'book', `${label} booked ${slotLabel} on ${key}`);
  return ok(next, isAdminId(actorId) ? `${label} booked.` : 'Booked.');
}

export function removeBooking(state, key, bookingId, actorId) {
  const current = bookingsOf(state, key);
  const target = current.find((b) => b.id === bookingId);
  if (!target) return fail(state, 'That booking is gone.');
  // Removing someone else goes through a request; only the admin can choose
  // to remove them outright.
  const own = groupForUser(state, actorId)?.id === target.groupId;
  if (!isAdminId(actorId) && !own) {
    return fail(state, 'Send them a request instead.');
  }
  return dropBooking(state, key, bookingId, actorId);
}

function dropBooking(state, key, bookingId, actorId) {
  const current = bookingsOf(state, key);
  const target = current.find((b) => b.id === bookingId);
  if (!target) return fail(state, 'That booking is gone.');
  const next = setBookings(state, key, current.filter((b) => b.id !== bookingId));
  return ok(
    logged(next, actorId, 'remove', `${groupLabel(state, target.groupId)} removed from ${key}`),
    'Removed.'
  );
}

export function editBooking(state, key, bookingId, patch, actorId) {
  const current = bookingsOf(state, key);
  const target = current.find((b) => b.id === bookingId);
  if (!target) return fail(state, 'That booking is gone.');
  const updated = { ...target, ...patch };
  if (!findGroup(state, updated.groupId)) return fail(state, 'That user no longer exists.');
  if (updated.end - updated.start <= 0) {
    return fail(state, 'The end time has to be after the start time.');
  }
  // An end past midnight carries on into the following day.
  const [first, rest] = slotDays(key, updated);
  const { bookings } = applyBooking(
    current.filter((b) => b.id !== bookingId),
    { ...updated, end: first.end }
  );
  let next = setBookings(state, key, bookings);
  if (rest) {
    if (resolveDay(state, rest.key)?.blocked) return fail(state, 'The next day is blocked.');
    const carried = applyBooking(bookingsOf(state, rest.key), {
      id: newBookingId(),
      groupId: updated.groupId,
      start: rest.start,
      end: rest.end,
      note: '',
    });
    next = setBookings(next, rest.key, carried.bookings);
  }
  const changes = [];
  if (updated.groupId !== target.groupId) {
    changes.push(`moved from ${groupLabel(state, target.groupId)} to ${groupLabel(state, updated.groupId)}`);
  }
  if (updated.start !== target.start || updated.end !== target.end) {
    changes.push(`time changed to ${formatSlot(updated)}`);
  }
  const detail = changes.length
    ? `${groupLabel(state, updated.groupId)} on ${key}: ${changes.join(', ')}`
    : `${groupLabel(state, updated.groupId)} on ${key} saved without changes`;
  return ok(logged(next, actorId, 'edit', detail), 'Updated.');
}

/* ---- Requests ------------------------------------------------------------
   Time someone already has is asked for, not taken; only the admin can
   choose to take it outright instead. Every group whose time it overlaps
   has to approve; any one of them declining ends it. A request nobody answers is approved automatically
   once its start time arrives.
   ---------------------------------------------------------------------- */

/** Everything a slot runs into, on both days when it crosses midnight. */
export function slotConflicts(state, key, slot) {
  return slotDays(key, slot).flatMap((part) =>
    conflictsFor(bookingsOf(state, part.key), { ...slot, start: part.start, end: part.end })
  );
}

function clashGroups(state, key, groupId, start, end) {
  const clashes = slotConflicts(state, key, { start, end, groupId });
  return [...new Set(clashes.map((c) => c.groupId).filter((id) => id !== groupId))];
}

function withoutRequest(state, id) {
  return { ...state, requests: state.requests.filter((r) => r.id !== id) };
}

function withRequest(state, request) {
  const others = state.requests.filter((r) => r.id !== request.id);
  return { ...state, requests: [...others, request] };
}

/** Target groups that still have to answer. */
export function pendingTargets(request) {
  return request.targets.filter((t) => !request.approvals[t]);
}

/** Whether this person may approve or decline the request right now. */
export function canAnswerRequest(state, request, userId) {
  if (request.requesterId === userId) return false;
  if (isAdminId(userId)) return true;
  const mine = groupForUser(state, userId)?.id;
  return Boolean(mine) && pendingTargets(request).includes(mine);
}

/** Whether this person may withdraw the request. */
export function canWithdrawRequest(state, request, userId) {
  return (
    isAdminId(userId) || request.requesterId === userId || groupForUser(state, userId)?.id === request.groupId
  );
}

/**
 * Asks for time someone else has. If nobody is actually in the way it just
 * books, so the same button works either way.
 */
export function requestTime(state, { key, groupId, start, end, note = '', mode = 'replace', swapKey = null, actorId }) {
  const admin = isAdminId(actorId);
  if (!isValidKey(key)) return fail(state, 'That date is not valid.');
  const day = resolveDay(state, key);
  if (!day) return fail(state, 'That date is not valid.');
  if (day.blocked) return fail(state, 'That day is blocked.');
  if (day.isPast && !admin) return fail(state, 'That day has already passed.');
  const group = findGroup(state, groupId);
  if (!group || group.archived) return fail(state, 'That user no longer exists.');
  if (!admin && groupForUser(state, actorId)?.id !== groupId) {
    return fail(state, 'You can only ask for time for yourself.');
  }
  if (end - start <= 0) return fail(state, 'The end time has to be after the start time.');

  if (slotDays(key, { start, end }).some((part) => resolveDay(state, part.key)?.blocked)) {
    return fail(state, 'The next day is blocked.');
  }
  if (slotConflicts(state, key, { start, end, groupId }).some((c) => c.groupId === groupId)) {
    return fail(state, 'You already have overlapping time then.');
  }

  const targets = clashGroups(state, key, groupId, start, end);
  if (targets.length === 0) {
    return book(state, { key, groupId, start, end, actorId });
  }

  // Only whole days are swapped, one for one with a single owner.
  if (mode === 'swap') {
    if (!isAllDay({ start, end }) || targets.length > 1) {
      return fail(state, 'Only a whole day held by one user can be swapped.');
    }
    if (!isValidKey(swapKey) || swapKey === key) {
      return fail(state, 'Pick one of your days to give in exchange.');
    }
    const offered = resolveDay(state, swapKey);
    if (!offered || offered.blocked || offered.isPast || !offered.bookings.some((b) => b.groupId === groupId)) {
      return fail(state, 'That day is not yours to give.');
    }
  }

  const duplicate = state.requests.some(
    (r) => r.kind !== 'remove' && r.key === key && r.groupId === groupId && r.start < end && start < r.end
  );
  if (duplicate) return fail(state, 'You already have a request waiting for that time.');

  const now = new Date().toISOString();
  const request = {
    id: newBookingId('r'),
    key,
    groupId,
    requesterId: actorId,
    start,
    end,
    note: String(note || '').trim().slice(0, REQUEST_NOTE_MAX),
    mode: mode === 'swap' ? 'swap' : 'replace',
    swapKey: mode === 'swap' ? swapKey : null,
    targets,
    approvals: {},
    createdAt: now,
    // The request itself counts as the first notification.
    remindedAt: now,
  };

  const labels = targets.map((t) => groupLabel(state, t)).join(' and ');
  const next = logged(
    withRequest(state, request),
    actorId,
    'request',
    `${group.label} asked ${labels} for ${formatSlot(request)} on ${key}`,
    { requestId: request.id }
  );
  return ok(next, `Request sent to ${labels}.`);
}

/** Asks the owner of a booking to come off it. */
export function requestRemoval(state, { key, bookingId, note = '', actorId }) {
  const admin = isAdminId(actorId);
  if (!isValidKey(key)) return fail(state, 'That date is not valid.');
  const day = resolveDay(state, key);
  if (!day || day.blocked) return fail(state, 'That day is blocked.');
  if (day.isPast && !admin) return fail(state, 'That day has already passed.');
  const booking = bookingsOf(state, key).find((b) => b.id === bookingId);
  if (!booking) return fail(state, 'That booking is gone.');
  const mine = groupForUser(state, actorId)?.id;
  if (!mine) return fail(state, 'Your account is not on the calendar yet.');
  if (booking.groupId === mine) return removeBooking(state, key, bookingId, actorId);

  const duplicate = state.requests.some(
    (r) => r.kind === 'remove' && r.key === key && r.targets.includes(booking.groupId) && r.start === booking.start
  );
  if (duplicate) return fail(state, 'A request to remove them is already waiting.');

  const now = new Date().toISOString();
  const request = {
    id: newBookingId('r'),
    kind: 'remove',
    key,
    groupId: mine,
    requesterId: actorId,
    start: booking.start,
    end: booking.end,
    note: String(note || '').trim().slice(0, REQUEST_NOTE_MAX),
    mode: 'replace',
    swapKey: null,
    targets: [booking.groupId],
    approvals: {},
    createdAt: now,
    remindedAt: now,
  };
  const label = groupLabel(state, booking.groupId);
  const next = logged(
    withRequest(state, request),
    actorId,
    'request',
    `${groupLabel(state, mine)} asked ${label} to come off ${formatSlot(request)} on ${key}`,
    { requestId: request.id }
  );
  return ok(next, `Request sent to ${label}.`);
}

/**
 * Carries out a request every target has said yes to. If someone new has
 * since booked part of that time, they are asked too instead of being
 * overruled, unless `approveAll` is set (the request's time has arrived).
 */
function carryOut(state, request, actorId, action, approveAll = false) {
  const requester = groupLabel(state, request.groupId);
  const day = resolveDay(state, request.key);
  const owner = findGroup(state, request.groupId);

  if (!day || day.blocked || !owner || owner.archived) {
    const next = logged(
      withoutRequest(state, request.id),
      actorId,
      'request-dropped',
      `${requester}'s request for ${request.key} could not go through`,
      { requestId: request.id }
    );
    return ok(next, 'That request could no longer go through.', 'info');
  }

  if (request.kind === 'remove') {
    const target = request.targets[0];
    const booking = bookingsOf(state, request.key).find(
      (b) => b.groupId === target && b.start === request.start && b.end === request.end
    );
    if (!booking) {
      const next = logged(withoutRequest(state, request.id), actorId, 'request-dropped',
        `${requester}'s request for ${request.key} could not go through`, { requestId: request.id });
      return ok(next, 'That request could no longer go through.', 'info');
    }
    const removed = dropBooking(withoutRequest(state, request.id), request.key, booking.id, request.requesterId || actorId);
    const detail =
      action === 'request-auto'
        ? `${groupLabel(state, target)} came off ${request.key} automatically for ${requester}`
        : `${groupLabel(state, target)} came off ${request.key} for ${requester}`;
    const next = logged(removed.state, actorId, action, detail, { requestId: request.id });
    return ok(next, `Approved. ${groupLabel(state, target)} is off that time.`);
  }

  const inTheWay = clashGroups(state, request.key, request.groupId, request.start, request.end);
  const unasked = inTheWay.filter((t) => !request.approvals[t] && !request.targets.includes(t));
  if (!approveAll && unasked.length > 0) {
    const grown = { ...request, targets: [...request.targets, ...unasked] };
    const labels = unasked.map((t) => groupLabel(state, t)).join(' and ');
    const next = logged(withRequest(state, grown), actorId, 'request-extend', `${requester}'s request now also needs ${labels}`, {
      requestId: request.id,
    });
    return ok(next, `Approved. Now also waiting on ${labels}.`);
  }

  const mode = inTheWay.length === 0 ? 'free' : request.mode;
  // Forced: the people in the way have agreed, so it goes through whoever
  // sent it.
  const placed = placeBooking(
    withoutRequest(state, request.id),
    {
      key: request.key,
      groupId: request.groupId,
      start: request.start,
      end: request.end,
      actorId: request.requesterId || actorId,
      mode,
      swapWith: mode === 'swap' ? { key: request.swapKey } : null,
    },
    true
  );
  if (!placed.result.ok) {
    if (!approveAll) return placed;
    const next = logged(
      withoutRequest(state, request.id),
      actorId,
      'request-dropped',
      `${requester}'s request for ${request.key} could not go through`,
      { requestId: request.id }
    );
    return ok(next, 'That request could no longer go through.', 'info');
  }

  const detail =
    action === 'request-auto'
      ? `${requester}'s request for ${formatSlot(request)} on ${request.key} was approved automatically`
      : `${requester}'s request for ${formatSlot(request)} on ${request.key} was approved`;
  const next = logged(placed.state, actorId, action, detail, { requestId: request.id });
  return ok(next, `Approved. ${requester} has that time now.`);
}

export function respondToRequest(state, requestId, approve, actorId) {
  const request = state.requests.find((r) => r.id === requestId);
  if (!request) return fail(state, 'That request is no longer waiting.');
  if (!canAnswerRequest(state, request, actorId)) return fail(state, 'This request is not yours to answer.');

  const admin = isAdminId(actorId);
  const mine = groupForUser(state, actorId)?.id;
  const answeringFor = admin && !pendingTargets(request).includes(mine) ? pendingTargets(request) : [mine];
  const requester = groupLabel(state, request.groupId);

  if (!approve) {
    const next = logged(
      withoutRequest(state, request.id),
      actorId,
      'request-declined',
      `${requester}'s request for ${formatSlot(request)} on ${request.key} was declined`,
      { requestId: request.id }
    );
    return ok(next, 'Declined.');
  }

  const approvals = { ...request.approvals };
  answeringFor.forEach((t) => {
    approvals[t] = true;
  });
  const updated = { ...request, approvals };
  const left = pendingTargets(updated);
  if (left.length > 0) {
    const labels = left.map((t) => groupLabel(state, t)).join(' and ');
    const next = logged(withRequest(state, updated), actorId, 'request-approve', `${requester}'s request approved by ${answeringFor.map((t) => groupLabel(state, t)).join(' and ')}`, {
      requestId: request.id,
    });
    return ok(next, `Approved. Still waiting on ${labels}.`);
  }
  return carryOut(state, updated, actorId, 'request-approved');
}

export function cancelRequest(state, requestId, actorId) {
  const request = state.requests.find((r) => r.id === requestId);
  if (!request) return fail(state, 'That request is no longer waiting.');
  if (!canWithdrawRequest(state, request, actorId)) return fail(state, 'That request is not yours.');
  const next = logged(
    withoutRequest(state, request.id),
    actorId,
    'request-cancelled',
    `${groupLabel(state, request.groupId)} withdrew the request for ${request.key}`,
    { requestId: request.id }
  );
  return ok(next, 'Request withdrawn.');
}

/** Minutes from now until a request's start time. Zero or less means due. */
export function minutesUntil(request, nowKey, nowMinutes) {
  return daysBetween(nowKey, request.key) * 1440 + request.start - nowMinutes;
}

/**
 * Approves every request whose start time has arrived without an answer.
 * `nowKey` and `nowMinutes` are the household's local date and time.
 */
export function autoApproveRequests(state, nowKey, nowMinutes) {
  let next = state;
  const outcomes = [];
  state.requests
    .filter((r) => minutesUntil(r, nowKey, nowMinutes) <= 0)
    .forEach((request) => {
      const live = next.requests.find((r) => r.id === request.id);
      if (!live) return;
      const approvals = {};
      live.targets.forEach((t) => {
        approvals[t] = true;
      });
      const out = carryOut(next, { ...live, approvals }, 'system', 'request-auto', true);
      const action = out.state.log[0]?.action;
      outcomes.push({ request: live, outcome: action === 'request-auto' ? 'approved' : 'dropped' });
      next = out.state;
    });
  return { state: next, outcomes };
}

/** Records when each of these requests last sent a reminder. */
export function markReminded(state, ids, at) {
  if (ids.length === 0) return state;
  const set = new Set(ids);
  return {
    ...state,
    requests: state.requests.map((r) => (set.has(r.id) ? { ...r, remindedAt: at } : r)),
  };
}

/**
 * Admin only. Switches the towel badge on or off for one group on one date.
 * Choosing what the rotation would have said anyway drops the override, so
 * the date quietly follows the rotation again.
 */
export function setTowels(state, key, groupId, on, actorId) {
  if (!isAdminId(actorId)) return fail(state, 'You don\'t have access to do that.');
  if (!isValidKey(key)) return fail(state, 'That date is not valid.');
  if (!findGroup(state, groupId)) return fail(state, 'That user no longer exists.');

  const overrides = { ...state.overrides };
  const prev = { ...(overrides[key] || {}) };
  const towels = { ...(prev.towels || {}) };
  if (Boolean(on) === autoTowels(state, key, groupId)) delete towels[groupId];
  else towels[groupId] = Boolean(on);

  if (Object.keys(towels).length > 0) prev.towels = towels;
  else delete prev.towels;

  if (Object.keys(prev).length > 0) overrides[key] = prev;
  else delete overrides[key];

  const label = groupLabel(state, groupId);
  const next = logged(
    { ...state, overrides },
    actorId,
    on ? 'towels-on' : 'towels-off',
    `${label} towels ${on ? 'on' : 'off'} for ${key}`
  );
  return ok(next, on ? `Towels on for ${label}.` : `Towels off for ${label}.`);
}

/** Blocking hides the day. Unblocking leaves it open, not back on rotation. */
export function setBlocked(state, key, blocked, actorId) {
  if (!isValidKey(key)) return fail(state, 'That date is not valid.');
  const overrides = { ...state.overrides };
  const prev = overrides[key] || {};
  if (blocked) {
    overrides[key] = { ...prev, blocked: true, bookings: [], cleared: true };
  } else {
    const { blocked: _drop, ...rest } = prev;
    // Stays cleared on purpose: an unblocked day is open for anyone.
    overrides[key] = { ...rest, bookings: [], cleared: true };
  }
  const next = { ...state, overrides };
  return ok(
    logged(next, actorId, blocked ? 'block' : 'unblock', `${key} ${blocked ? 'blocked' : 'unblocked and left open'}`),
    blocked ? 'Day blocked.' : 'Day unblocked and left open.'
  );
}

/** Puts a day back on the recurring rotation. */
export function resetDay(state, key, actorId) {
  const overrides = { ...state.overrides };
  delete overrides[key];
  const next = { ...state, overrides };
  return ok(logged(next, actorId, 'reset', `${key} reset to the recurring schedule`), 'Back on the recurring schedule.');
}

/* ---- Groups (admin only) --------------------------------------------------
   One panel in Admin controls everything about how a group shows up: its
   name, its calendar colour, which weekday it auto books, its towel duty,
   and who its members are. Dismantling a group never touches any booking
   that is already on the calendar, only its recurring weekday going forward.
   ---------------------------------------------------------------------- */

function newGroupId(state) {
  const used = new Set(state.groups.map((g) => g.id));
  let n = state.groups.length + 1;
  let id = `group-${n}`;
  while (used.has(id)) {
    n += 1;
    id = `group-${n}`;
  }
  return id;
}

/**
 * Creates a group out of one or more users who are not already in another
 * active group. Starts with no recurring day and towels off; the admin sets
 * those afterward the same way as for any other group.
 */
export function createGroup(state, { label, members, color }, actorId) {
  if (!isAdminId(actorId)) return fail(state, 'You don\'t have access to do that.');
  const name = (label || '').trim();
  if (!name) return fail(state, 'Give the group a name.');
  const ids = [...new Set((members || []).filter((m) => state.users.some((u) => u.id === m)))];
  if (ids.length === 0) return fail(state, 'Pick at least one person for the group.');
  const taken = ids.filter((m) => groupForUser(state, m));
  if (taken.length > 0) {
    return fail(state, `${taken.map((m) => userLabel(state, m)).join(', ')} ${taken.length > 1 ? 'are' : 'is'} already in a group.`);
  }
  const group = {
    id: newGroupId(state),
    label: name.slice(0, 40),
    members: ids,
    color: color || '#0a84ff',
    towels: 'off',
    archived: false,
  };
  const next = logged({ ...state, groups: [...state.groups, group] }, actorId, 'group-create', `Created group ${group.label}`);
  return ok(next, `${group.label} created.`);
}

/** Renames a group, or changes its calendar colour, or both. */
export function updateGroup(state, groupId, patch, actorId) {
  if (!isAdminId(actorId)) return fail(state, 'You don\'t have access to do that.');
  const group = findGroup(state, groupId);
  if (!group || group.archived) return fail(state, 'That group no longer exists.');
  const label = patch.label !== undefined ? String(patch.label).trim().slice(0, 40) : group.label;
  if (!label) return fail(state, 'A group needs a name.');
  const color = patch.color !== undefined ? patch.color : group.color;
  const groups = state.groups.map((g) => (g.id === groupId ? { ...g, label, color } : g));
  const next = logged({ ...state, groups }, actorId, 'group-edit', `${group.label} updated`);
  return ok(next, 'Saved.');
}

/** Sets a group's towel duty mode: off, weekly, or alternating A/B. */
export function setGroupTowels(state, groupId, towels, actorId) {
  if (!isAdminId(actorId)) return fail(state, 'You don\'t have access to do that.');
  if (!isTowelMode(towels)) return fail(state, 'That is not a valid towel setting.');
  const group = findGroup(state, groupId);
  if (!group || group.archived) return fail(state, 'That group no longer exists.');
  const groups = state.groups.map((g) => (g.id === groupId ? { ...g, towels } : g));
  const label = TOWEL_MODES.find((m) => m.value === towels)?.label || towels;
  const next = logged({ ...state, groups }, actorId, 'group-towels', `${group.label} towel duty set to ${label}`);
  return ok(next, 'Saved.');
}

/**
 * Sets which weekday a group auto books, 0 (Sunday) through 6 (Saturday), or
 * null for no recurring day. If another group already has that day, the two
 * groups trade: the other group takes whatever day (or none) this group had.
 */
export function setGroupDay(state, groupId, dow, actorId) {
  if (!isAdminId(actorId)) return fail(state, 'You don\'t have access to do that.');
  const group = findGroup(state, groupId);
  if (!group || group.archived) return fail(state, 'That group no longer exists.');
  if (dow !== null && (!Number.isInteger(dow) || dow < 0 || dow > 6)) {
    return fail(state, 'That is not a valid day.');
  }

  const rotation = [...state.rotation];
  const previousDow = rotation.findIndex((g) => g === groupId);
  const holder = dow !== null ? rotation[dow] : null;

  if (previousDow >= 0) rotation[previousDow] = null;
  if (dow !== null) rotation[dow] = groupId;
  if (holder && holder !== groupId && previousDow >= 0) rotation[previousDow] = holder;

  const DOW_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const detail =
    dow === null
      ? `${group.label} recurring day removed`
      : holder && holder !== groupId
        ? `${group.label} moved to ${DOW_NAMES[dow]}, swapped with ${groupLabel(state, holder)}`
        : `${group.label} recurring day set to ${DOW_NAMES[dow]}`;

  const next = logged({ ...state, rotation }, actorId, 'group-day', detail);
  return ok(next, 'Saved.');
}

/**
 * Moves a person into a group, taking them out of whatever active group they
 * were in first. Does not touch any booking already on the calendar.
 */
export function setUserGroup(state, userId, groupId, actorId) {
  if (!isAdminId(actorId)) return fail(state, 'You don\'t have access to do that.');
  if (!state.users.some((u) => u.id === userId)) return fail(state, 'That user does not exist.');
  const target = groupId ? findGroup(state, groupId) : null;
  if (groupId && (!target || target.archived)) return fail(state, 'That group no longer exists.');

  const groups = state.groups.map((g) => {
    if (g.archived) return g;
    const members = g.members.filter((m) => m !== userId);
    if (g.id === groupId) members.push(userId);
    return { ...g, members };
  });

  const detail = target
    ? `${userLabel(state, userId)} moved to ${target.label}`
    : `${userLabel(state, userId)} removed from their group`;
  const next = logged({ ...state, groups }, actorId, 'group-member', detail);
  return ok(next, 'Saved.');
}

/**
 * Dismantles a group: it stops appearing in pickers, its recurring day opens
 * up, and its members become unassigned. Every booking that already exists,
 * including one off bookings and past history, is left exactly as it was;
 * the group record itself stays (marked archived) so those bookings keep
 * showing its name and colour instead of turning into "Unassigned".
 */
export function dismantleGroup(state, groupId, actorId) {
  if (!isAdminId(actorId)) return fail(state, 'You don\'t have access to do that.');
  const group = findGroup(state, groupId);
  if (!group || group.archived) return fail(state, 'That group no longer exists.');

  const groups = state.groups.map((g) =>
    g.id === groupId ? { ...g, members: [], towels: 'off', archived: true } : g
  );
  const rotation = state.rotation.map((g) => (g === groupId ? null : g));

  const next = logged({ ...state, groups, rotation }, actorId, 'group-dismantle', `${group.label} dismantled`);
  return ok(next, `${group.label} dismantled. Existing bookings are unchanged.`);
}

/* ---- Accounts ------------------------------------------------------------ */

export function signUp(state, { id, firstName, lastName, pin }) {
  const username = (id || '').trim().toLowerCase();
  if (!/^[a-z0-9]{3,20}$/.test(username)) {
    return fail(state, 'Usernames are 3 to 20 letters or numbers.');
  }
  if (!firstName.trim()) return fail(state, 'Enter your first name.');
  if (!/^\d{4}$/.test(pin)) return fail(state, 'Your PIN needs to be 4 digits.');

  const existing = state.users.find((u) => u.id === username);
  if (existing && existing.pin) return fail(state, 'That username is taken.');

  const record = {
    id: username,
    firstName: firstName.trim(),
    lastName: (lastName || '').trim(),
    pin,
    createdAt: new Date().toISOString(),
  };
  const users = existing
    ? state.users.map((u) => (u.id === username ? { ...u, ...record } : u))
    : [...state.users, record];

  const next = logged({ ...state, users }, username, 'signup', `${record.firstName} registered as ${username}`);
  return ok(next, `Welcome, ${record.firstName}.`);
}

export function resetPin(state, userId, pin) {
  if (!/^\d{4}$/.test(pin)) return fail(state, 'Your PIN needs to be 4 digits.');
  const user = state.users.find((u) => u.id === userId);
  if (!user) return fail(state, 'That account does not exist.');
  const next = logged(
    { ...state, users: state.users.map((u) => (u.id === userId ? { ...u, pin } : u)) },
    userId,
    'pin-reset',
    'PIN reset'
  );
  return ok(next, 'PIN updated.');
}

export function recordSignIn(state, userId) {
  return logged(state, userId, 'signin', 'Signed in');
}

/**
 * Admin-only: adds a brand new person with a username and PIN in one step,
 * for someone who isn't going to register themselves. They start with no
 * group, so they don't appear on the calendar until added to one.
 */
export function createUser(state, { id, firstName, lastName, pin }, actorId) {
  if (!isAdminId(actorId)) return fail(state, 'You don\'t have access to do that.');
  const username = (id || '').trim().toLowerCase();
  if (!/^[a-z0-9]{3,20}$/.test(username)) {
    return fail(state, 'Usernames are 3 to 20 letters or numbers.');
  }
  if (!firstName.trim()) return fail(state, 'Enter a first name.');
  if (!/^\d{4}$/.test(pin)) return fail(state, 'The PIN needs to be 4 digits.');
  if (state.users.some((u) => u.id === username)) {
    return fail(state, 'That username is already taken.');
  }

  const record = {
    id: username,
    firstName: firstName.trim(),
    lastName: (lastName || '').trim(),
    pin,
    createdAt: new Date().toISOString(),
  };
  const name = [record.firstName, record.lastName].filter(Boolean).join(' ');
  const next = logged(
    { ...state, users: [...state.users, record] },
    actorId,
    'user-create',
    `Added ${name} (@${username})`
  );
  return ok(next, `${record.firstName} added.`);
}

/**
 * Admin-only: permanently removes a person's account and takes them out of
 * whatever group they were in. The admin's own account can't be removed
 * this way. Bookings and history already on the calendar are unaffected,
 * since neither is stored against a person directly.
 */
export function deleteUser(state, userId, actorId) {
  if (!isAdminId(actorId)) return fail(state, 'You don\'t have access to do that.');
  if (userId === ADMIN_USER) return fail(state, 'The admin account cannot be deleted.');
  const user = state.users.find((u) => u.id === userId);
  if (!user) return fail(state, 'That user does not exist.');

  const name = userLabel(state, userId);
  const users = state.users.filter((u) => u.id !== userId);
  const groups = state.groups.map((g) => ({ ...g, members: g.members.filter((m) => m !== userId) }));

  const next = logged({ ...state, users, groups }, actorId, 'user-delete', `Deleted ${name} (@${userId})`);
  return ok(next, `${name} deleted.`);
}

/* ---- Settings ------------------------------------------------------------ */

export function updateSettings(state, patch) {
  return ok({ ...state, settings: { ...state.settings, ...patch } }, 'Saved.');
}

export function clearLog(state, actorId) {
  return ok(logged({ ...state, log: [] }, actorId, 'clear-log', 'History cleared'), 'History cleared.');
}

export { todayKey };
