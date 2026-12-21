/* ==========================================================================
   Notification delivery

   deliverQueued    Sends each item the app drops in the push queue to the
                    devices of the person it is for, then deletes the item.
   towelReminders   Every evening, tells the groups that have towel duty
                    tomorrow, then clears changes to dates long past so the
                    app does not keep downloading them.
   requestsTick     Every 15 minutes, approves any time request whose start
                    has arrived unanswered, and reminds whoever still has to
                    answer the rest.

   Messages carry only data. The app's service worker shows them, which
   keeps one notification per message on every device.
   ========================================================================== */

import { onValueCreated } from 'firebase-functions/v2/database';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { initializeApp } from 'firebase-admin/app';
import { getDatabase } from 'firebase-admin/database';
import { getMessaging } from 'firebase-admin/messaging';

import { autoApproveRequests, defaultState, markReminded, normalize } from './shared/store.js';
import { diffState, isEmptyDiff, stateFromSnapshot } from './shared/sync-diff.js';
import { autoApproveMessages, requestReminders, towelReminders } from './shared/notify.js';
import { staleDateKeys } from './shared/schedule.js';

const ROOT = 'portal/v3';
const TIME_ZONE = 'America/Los_Angeles';

initializeApp();

const DEAD_TOKEN_ERRORS = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

async function sendToUser(userId, { title, body }) {
  const db = getDatabase();
  const snap = await db.ref(`${ROOT}/push/tokens/${userId}`).get();
  const entries = Object.entries(snap.val() || {});
  if (entries.length === 0) return 0;

  const tokens = entries.map(([, v]) => v.token).filter(Boolean);
  const response = await getMessaging().sendEachForMulticast({
    tokens,
    data: { title: String(title), body: String(body), url: './' },
    webpush: { headers: { TTL: '86400', Urgency: 'high' } },
  });

  // Forget devices that no longer exist so the list never grows stale.
  const removals = [];
  response.responses.forEach((r, i) => {
    if (!r.success && DEAD_TOKEN_ERRORS.has(r.error?.code)) {
      const key = entries.find(([, v]) => v.token === tokens[i])?.[0];
      if (key) removals.push(db.ref(`${ROOT}/push/tokens/${userId}/${key}`).remove());
    }
  });
  await Promise.all(removals);
  return response.successCount;
}

export const deliverQueued = onValueCreated(`/${ROOT}/push/queue/{id}`, async (event) => {
  const item = event.data.val();
  try {
    if (item && item.userId && item.body) {
      await sendToUser(item.userId, { title: item.title || 'Laundry schedule', body: item.body });
    }
  } finally {
    await event.data.ref.remove();
  }
});

/** "YYYY-MM-DD" for a moment, in the household's time zone. */
function dateKeyIn(date) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

export const towelRemindersEvening = onSchedule(
  { schedule: '0 18 * * *', timeZone: TIME_ZONE },
  async () => {
    const db = getDatabase();
    const raw = (await db.ref(ROOT).get()).val() || {};
    const state = normalize(stateFromSnapshot(raw, defaultState(), {}));

    const now = new Date();
    const today = dateKeyIn(now);
    const tomorrow = dateKeyIn(new Date(now.getTime() + 24 * 60 * 60 * 1000));

    const reminders = towelReminders(state, today, tomorrow);
    await Promise.all(reminders.map((r) => sendToUser(r.userId, r)));

    const old = staleDateKeys(raw.overrides, today);
    if (old.length > 0) {
      await db.ref(`${ROOT}/overrides`).update(Object.fromEntries(old.map((key) => [key, null])));
    }
  }
);

/** Minutes past midnight for a moment, in the household's time zone. */
function minutesIn(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === 'hour').value);
  const minute = Number(parts.find((p) => p.type === 'minute').value);
  return hour * 60 + minute;
}

export const requestsTick = onSchedule(
  { schedule: '*/15 * * * *', timeZone: TIME_ZONE },
  async () => {
    const db = getDatabase();
    const snap = await db.ref(ROOT).get();
    const prev = normalize(stateFromSnapshot(snap.val() || {}, defaultState(), {}));
    if (prev.requests.length === 0) return;

    const now = new Date();
    const nowKey = dateKeyIn(now);
    const nowMinutes = minutesIn(now);

    const { state: afterAuto, outcomes } = autoApproveRequests(prev, nowKey, nowMinutes);
    const { messages, reminded } = requestReminders(afterAuto, { nowMs: now.getTime(), nowKey, nowMinutes });
    const next = markReminded(afterAuto, reminded, now.toISOString());

    const updates = diffState(prev, next, null);
    if (!isEmptyDiff(updates)) await db.ref(ROOT).update(updates);

    const all = [...autoApproveMessages(prev, outcomes), ...messages];
    await Promise.all(all.map((m) => sendToUser(m.userId, m)));
  }
);
