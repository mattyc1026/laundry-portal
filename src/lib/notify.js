/* ==========================================================================
   Notifications

   Pure functions that decide who should be told what. Nothing here talks to
   Firebase, so the rules can be tested on plain node and reused by the
   server function that sends the evening towel reminders.

   buildNotifications compares the state before and after one change and
   returns one message per affected person. The person who made the change
   is never notified about it.
   ========================================================================== */

import { addDays, DAY_FULL, formatShortDate, toKey } from './date.js';
import { minutesUntil, pendingTargets } from './store.js';
import { activeGroups, resolveDay, slotDays, TOWEL_MODES } from './schedule.js';
import { formatSlot } from './time.js';

/** How far ahead of today a change is compared. */
export const WINDOW_DAYS = 60;

const MAX_LINES = 2;

function firstName(state, userId) {
  const user = state.users.find((u) => u.id === userId);
  return user?.firstName || userId;
}

function slotsOf(day, groupId) {
  return day.bookings
    .filter((b) => b.groupId === groupId)
    .map((b) => ({ start: b.start, end: b.end }))
    .sort((a, b) => a.start - b.start);
}

function describeSlots(slots) {
  return slots.map((s) => formatSlot(s)).join(', ');
}

function sameSlots(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function overlapsAny(slots, others) {
  return slots.some((s) => others.some((o) => s.start < o.end && o.start < s.end));
}

function towelsOn(day, groupId) {
  return day.bookings.some((b) => b.groupId === groupId && b.towels);
}

function dowOf(rotation, groupId) {
  const i = (rotation || []).findIndex((g) => g === groupId);
  return i >= 0 ? i : null;
}

/** Collects lines per person, then turns them into one message each. */
function collector() {
  const byUser = new Map();
  return {
    add(userId, line) {
      if (!byUser.has(userId)) byUser.set(userId, []);
      const lines = byUser.get(userId);
      if (!lines.includes(line)) lines.push(line);
    },
    messages(title) {
      return [...byUser.entries()].map(([userId, lines]) => {
        const shown = lines.slice(0, MAX_LINES);
        const extra = lines.length - shown.length;
        const body = extra > 0 ? `${shown.join(' ')} Plus ${extra} more.` : shown.join(' ');
        return { userId, title, body };
      });
    },
  };
}

/**
 * What to tell whom after `prev` became `next`.
 *
 * Covers someone taking or changing a group's time, the admin changing a
 * recurring day, towel duty or a group, and a blocked day. `today` is a
 * "YYYY-MM-DD" key and only dates from then on are compared.
 */
export function buildNotifications(prev, next, actorId, today) {
  const out = collector();
  const actor = firstName(prev, actorId);

  const prevGroups = new Map(prev.groups.map((g) => [g.id, g]));
  const nextGroups = new Map(next.groups.map((g) => [g.id, g]));
  const recipients = (group) => (group?.members || []).filter((m) => m !== actorId);
  const recipientsOf = (groupId) => recipients(nextGroups.get(groupId) || prevGroups.get(groupId));

  /* ---- Time requests ---------------------------------------------------- */
  // Dates a resolved request changed are reported here, once, rather than
  // again below as "someone took your time".
  const settledByRequest = new Set();
  const groupName = (id) => (nextGroups.get(id) || prevGroups.get(id))?.label || 'someone';
  const prevRequests = new Map((prev.requests || []).map((r) => [r.id, r]));
  const nextRequests = new Map((next.requests || []).map((r) => [r.id, r]));

  const askLine = (r) => {
    if (r.kind === 'remove') {
      let line = `${firstName(next, r.requesterId)} is asking you to come off ${formatShortDate(r.key)} (${formatSlot(r)}).`;
      if (r.note) line += ` "${r.note}"`;
      return line;
    }
    let line = `${firstName(next, r.requesterId)} is asking for your ${formatShortDate(r.key)} time (${formatSlot(r)}).`;
    if (r.mode === 'swap' && r.swapKey) line += ` They'd give you ${formatShortDate(r.swapKey)} in exchange.`;
    if (r.note) line += ` "${r.note}"`;
    return line;
  };

  nextRequests.forEach((r, id) => {
    const before = prevRequests.get(id);
    const newTargets = before ? r.targets.filter((t) => !before.targets.includes(t)) : r.targets;
    newTargets.forEach((t) => recipientsOf(t).forEach((u) => out.add(u, askLine(r))));

    if (before) {
      const newlyApproved = r.targets.filter((t) => r.approvals[t] && !before.approvals[t]);
      const waiting = pendingTargets(r);
      if (newlyApproved.length > 0 && waiting.length > 0) {
        const line = `${actor} approved your ${formatShortDate(r.key)} request. Still waiting on ${waiting.map(groupName).join(' and ')}.`;
        recipientsOf(r.groupId).forEach((u) => out.add(u, line));
      }
    }
  });

  prevRequests.forEach((r, id) => {
    if (nextRequests.has(id)) return;
    const entry = (next.log || []).find((e) => e.requestId === id);
    if (!entry) return;
    const label = formatShortDate(r.key);
    const requester = firstName(next, r.requesterId);
    if (entry.action === 'request-approved') {
      slotDays(r.key, r).forEach((part) => {
        settledByRequest.add(`${part.key}|${r.groupId}`);
        r.targets.forEach((t) => settledByRequest.add(`${part.key}|${t}`));
      });
      if (r.swapKey) {
        settledByRequest.add(`${r.swapKey}|${r.groupId}`);
        r.targets.forEach((t) => settledByRequest.add(`${r.swapKey}|${t}`));
      }
      if (r.kind === 'remove') {
        recipientsOf(r.groupId).forEach((u) =>
          out.add(u, `${actor} approved your request. ${groupName(r.targets[0])} is off ${label}.`)
        );
        r.targets.forEach((t) =>
          recipientsOf(t).forEach((u) => out.add(u, `${actor} approved ${requester}'s request. You're off ${label}.`))
        );
      } else {
        recipientsOf(r.groupId).forEach((u) =>
          out.add(u, `${actor} approved your request. ${label}, ${formatSlot(r)} is yours.`)
        );
        r.targets.forEach((t) =>
          recipientsOf(t).forEach((u) => out.add(u, `${actor} approved ${requester}'s request for your ${label} time.`))
        );
      }
    } else if (entry.action === 'request-declined') {
      recipientsOf(r.groupId).forEach((u) => out.add(u, `${actor} declined your request for ${label}.`));
    } else if (entry.action === 'request-cancelled') {
      pendingTargets(r).forEach((t) =>
        recipientsOf(t).forEach((u) => out.add(u, `${requester} withdrew the request for your ${label} time.`))
      );
    } else if (entry.action === 'request-dropped') {
      recipientsOf(r.groupId).forEach((u) => out.add(u, `Your request for ${label} could no longer go through.`));
    }
  });

  /* ---- Groups: membership, name, color, towel mode, dismantled --------- */
  const everyoneToldTowelsChanged = prev.settings.towelRotation !== next.settings.towelRotation;
  const towelModeChanged = new Set();
  const dayChanged = new Set();

  nextGroups.forEach((group, id) => {
    const before = prevGroups.get(id);
    if (!before) return;
    const wasActive = !before.archived;
    const isActive = !group.archived;

    if (wasActive && !isActive) {
      recipients(before).forEach((u) => out.add(u, `Your group ${before.label} was removed from the calendar.`));
      return;
    }
    if (!isActive) return;

    const joined = group.members.filter((m) => !before.members.includes(m));
    const left = before.members.filter((m) => !group.members.includes(m));
    joined.filter((u) => u !== actorId).forEach((u) => out.add(u, `You are now on the calendar as ${group.label}.`));
    left.filter((u) => u !== actorId).forEach((u) => out.add(u, `You were taken off ${before.label}.`));

    const stayed = group.members.filter((m) => before.members.includes(m) && m !== actorId);
    if (before.label !== group.label) {
      stayed.forEach((u) => out.add(u, `Your group is now called ${group.label}.`));
    }
    if (before.color !== group.color) {
      stayed.forEach((u) => out.add(u, 'Your calendar color was changed.'));
    }
    if (before.towels !== group.towels) {
      towelModeChanged.add(id);
      const label = TOWEL_MODES.find((m) => m.value === group.towels)?.label || group.towels;
      stayed.forEach((u) => out.add(u, `Your towel duty is now set to ${label.toLowerCase()}.`));
    }

    const beforeDow = dowOf(prev.rotation, id);
    const afterDow = dowOf(next.rotation, id);
    if (beforeDow !== afterDow) {
      dayChanged.add(id);
      const line =
        afterDow === null
          ? 'Your group no longer has a recurring day.'
          : `Your recurring day is now ${DAY_FULL[afterDow]}.`;
      group.members.filter((m) => m !== actorId).forEach((u) => out.add(u, line));
    }
  });

  if (everyoneToldTowelsChanged) {
    const line = next.settings.towelRotation ? 'Towel duty was turned on.' : 'Towel duty was turned off.';
    activeGroups(next).forEach((g) => recipients(g).forEach((u) => out.add(u, line)));
  }

  /* ---- Dates: someone's time was taken, changed, removed or added ------ */
  const start = new Date(`${today}T12:00:00`);
  for (let i = 0; i < WINDOW_DAYS; i += 1) {
    const key = toKey(addDays(start, i));
    const before = resolveDay(prev, key, today);
    const after = resolveDay(next, key, today);
    if (!before || !after) continue;
    const label = formatShortDate(key);

    if (!before.blocked && after.blocked) {
      const affected = new Set(before.bookings.map((b) => b.groupId));
      affected.forEach((id) => {
        if (dayChanged.has(id)) return;
        recipients(nextGroups.get(id)).forEach((u) => out.add(u, `${label} was blocked by ${actor}.`));
      });
      continue;
    }
    if (before.blocked && !after.blocked) continue;

    const ids = new Set([...before.bookings, ...after.bookings].map((b) => b.groupId));
    ids.forEach((id) => {
      const group = nextGroups.get(id) || prevGroups.get(id);
      if (!group || group.archived) return;
      if (settledByRequest.has(`${key}|${id}`)) return;
      const people = recipients(group);
      if (people.length === 0) return;

      const was = slotsOf(before, id);
      const now = slotsOf(after, id);

      if (!sameSlots(was, now)) {
        // A recurring day move is reported once, as the day itself.
        if (dayChanged.has(id)) return;
        let line;
        if (now.length === 0) {
          const taker = [...nextGroups.keys()].some(
            (other) => other !== id && overlapsAny(was, slotsOf(after, other))
          );
          line = taker
            ? `${actor} took your ${label} time.`
            : `Your ${label} time was removed by ${actor}.`;
        } else if (was.length === 0) {
          // Someone booking their own group's time doesn't need to tell the
          // rest of the group; only a booking made on their behalf does.
          if (group.members.includes(actorId)) return;
          line = `${actor} booked ${label} for you: ${describeSlots(now)}.`;
        } else {
          const taker = [...nextGroups.keys()].some(
            (other) => other !== id && overlapsAny(was, slotsOf(after, other))
          );
          line = taker
            ? `${actor} took some of your ${label} time. You now have ${describeSlots(now)}.`
            : `${actor} changed your ${label} time to ${describeSlots(now)}.`;
        }
        people.forEach((u) => out.add(u, line));
        return;
      }

      // Same time, but the towel badge flipped for that date.
      if (was.length > 0 && !everyoneToldTowelsChanged && !towelModeChanged.has(id) && !dayChanged.has(id)) {
        const hadTowels = towelsOn(before, id);
        const hasNow = towelsOn(after, id);
        if (hadTowels !== hasNow) {
          people.forEach((u) =>
            out.add(u, `Towels are now ${hasNow ? 'on' : 'off'} for you on ${label}.`)
          );
        }
      }
    });
  }

  return out.messages('Laundry schedule');
}

/**
 * Evening reminder for every group that has towel duty on `tomorrow`.
 * `today` is passed in so the server can supply its own time zone's date.
 */
export function towelReminders(state, today, tomorrow) {
  const day = resolveDay(state, tomorrow, today);
  if (!day || day.blocked) return [];
  const label = formatShortDate(tomorrow);
  const seen = new Set();
  const out = [];
  day.bookings.forEach((b) => {
    if (!b.towels || seen.has(b.groupId)) return;
    seen.add(b.groupId);
    const group = state.groups.find((g) => g.id === b.groupId);
    if (!group || group.archived) return;
    group.members.forEach((userId) => {
      out.push({
        userId,
        title: 'Towel duty tomorrow',
        body: `Your group has towels on ${label}.`,
      });
    });
  });
  return out;
}

/* ---- Request reminders ---------------------------------------------------
   A request nobody has answered keeps reminding the people who still have
   to answer it, more often as its date gets closer, and only between 8 AM
   and 9 PM. Once its time arrives it is approved automatically.
   ------------------------------------------------------------------------- */

const QUIET_BEFORE = 8 * 60;
const QUIET_AFTER = 21 * 60;

/** How long to wait between reminders, by how far away the request is. */
export function reminderInterval(minutesAway) {
  if (minutesAway <= 24 * 60) return 60;
  if (minutesAway <= 48 * 60) return 120;
  if (minutesAway <= 72 * 60) return 6 * 60;
  if (minutesAway <= 7 * 24 * 60) return 24 * 60;
  return 48 * 60;
}

/**
 * Which pending requests are due a reminder now, and what to send.
 * `nowKey` and `nowMinutes` are the household's local date and time.
 */
export function requestReminders(state, { nowMs, nowKey, nowMinutes }) {
  const messages = [];
  const reminded = [];
  if (nowMinutes < QUIET_BEFORE || nowMinutes > QUIET_AFTER) return { messages, reminded };

  (state.requests || []).forEach((r) => {
    const away = minutesUntil(r, nowKey, nowMinutes);
    if (away <= 0) return;
    const last = Date.parse(r.remindedAt || r.createdAt) || 0;
    // A few minutes of slack so a check that runs slightly early still counts.
    if (nowMs - last < (reminderInterval(away) - 5) * 60000) return;

    const people = pendingTargets(r).flatMap((t) => state.groups.find((g) => g.id === t)?.members || []);
    if (people.length === 0) return;
    const body =
      `${firstName(state, r.requesterId)} is still waiting on your answer for ` +
      `${formatShortDate(r.key)}, ${formatSlot(r)}. It's approved automatically if it isn't answered by then.`;
    people.forEach((userId) => messages.push({ userId, title: 'Request waiting', body }));
    reminded.push(r.id);
  });
  return { messages, reminded };
}

/** What to tell people about requests that were approved or dropped automatically. */
export function autoApproveMessages(state, outcomes) {
  const messages = [];
  outcomes.forEach(({ request: r, outcome }) => {
    const label = formatShortDate(r.key);
    const members = (id) => state.groups.find((g) => g.id === id)?.members || [];
    if (outcome === 'approved') {
      members(r.groupId).forEach((userId) =>
        messages.push({ userId, title: 'Laundry schedule', body: `Your request for ${label} went through automatically.` })
      );
      r.targets.forEach((t) =>
        members(t).forEach((userId) =>
          messages.push({
            userId,
            title: 'Laundry schedule',
            body: `${firstName(state, r.requesterId)}'s request for your ${label} time was approved automatically because it wasn't answered.`,
          })
        )
      );
    } else {
      members(r.groupId).forEach((userId) =>
        messages.push({ userId, title: 'Laundry schedule', body: `Your request for ${label} could no longer go through.` })
      );
    }
  });
  return messages;
}
