/* ==========================================================================
   Push notifications, device side

   Turning notifications on asks the device for permission, registers the
   service worker, gets this device's token from Firebase Cloud Messaging and
   files it under the signed-in person. A server function reads those tokens
   to deliver messages. Nothing here runs unless the person flips the switch.
   ========================================================================== */

import { deleteToken, getMessaging, getToken, isSupported, onMessage } from 'firebase/messaging';
import { ref, remove, serverTimestamp, set } from 'firebase/database';
import { database, firebaseApp, ROOT } from './firebase.js';

const FLAG_KEY = 'cflp.push.v1';
const SW_URL = `${import.meta.env?.BASE_URL || '/'}firebase-messaging-sw.js`;
const SW_SCOPE = import.meta.env?.BASE_URL || '/';
// Optional. Without one, Firebase's default web push key is used.
const VAPID_KEY = import.meta.env?.VITE_FB_VAPID_KEY || undefined;

function readFlag() {
  try {
    return JSON.parse(localStorage.getItem(FLAG_KEY) || 'null');
  } catch {
    return null;
  }
}
function writeFlag(value) {
  try {
    if (value) localStorage.setItem(FLAG_KEY, JSON.stringify(value));
    else localStorage.removeItem(FLAG_KEY);
  } catch {
    // Storage can be unavailable in private windows; the switch still works
    // for this session.
  }
}

/** Realtime Database keys cannot hold a few characters tokens could carry. */
function tokenKey(token) {
  return token.replace(/[.#$/[\]]/g, '_');
}

function tokenPath(userId, token) {
  return `${ROOT}/push/tokens/${userId}/${tokenKey(token)}`;
}

/** True when this browser can receive pushes at all. */
export async function pushSupported() {
  try {
    if (!('serviceWorker' in navigator) || !('Notification' in window) || !('PushManager' in window)) {
      return false;
    }
    return await isSupported();
  } catch {
    return false;
  }
}

/** What the switch should show: whether this device is on for this person. */
export function pushStatus(userId) {
  if (typeof Notification === 'undefined') return { permission: 'denied', enabled: false };
  const flag = readFlag();
  return {
    permission: Notification.permission,
    enabled: Boolean(flag && flag.userId === userId && Notification.permission === 'granted'),
  };
}

async function registerWorker() {
  const registration = await navigator.serviceWorker.register(SW_URL, { scope: SW_SCOPE });
  await navigator.serviceWorker.ready;
  return registration;
}

async function currentToken(registration) {
  const app = firebaseApp();
  if (!app) throw new Error('Firebase is not available.');
  return getToken(getMessaging(app), { serviceWorkerRegistration: registration, vapidKey: VAPID_KEY });
}

export async function enablePush(userId) {
  if (!(await pushSupported())) return { ok: false, reason: 'unsupported' };
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return { ok: false, reason: 'denied' };
  try {
    const db = database();
    if (!db) return { ok: false, reason: 'offline' };
    const token = await currentToken(await registerWorker());
    if (!token) return { ok: false, reason: 'no-token' };
    await set(ref(db, tokenPath(userId, token)), { token, at: serverTimestamp() });
    writeFlag({ userId, token });
    return { ok: true };
  } catch (error) {
    console.error('Could not turn on notifications', error);
    return { ok: false, reason: 'failed' };
  }
}

export async function disablePush(userId) {
  const flag = readFlag();
  writeFlag(null);
  try {
    const db = database();
    if (db && flag?.token) await remove(ref(db, tokenPath(flag.userId || userId, flag.token)));
    const app = firebaseApp();
    if (app) await deleteToken(getMessaging(app));
  } catch (error) {
    console.error('Could not fully turn off notifications', error);
  }
  return { ok: true };
}

/**
 * Keeps this device's token current for whoever is signed in. If someone else
 * signs in on this device, the previous person's token is released rather
 * than quietly switched on for the new one.
 */
export async function syncPushToken(userId) {
  const flag = readFlag();
  if (!flag) return;
  const db = database();
  if (!db) return;
  try {
    if (flag.userId !== userId || Notification.permission !== 'granted') {
      await remove(ref(db, tokenPath(flag.userId, flag.token)));
      writeFlag(null);
      return;
    }
    const registration = await navigator.serviceWorker.getRegistration(SW_SCOPE);
    if (!registration) return;
    const token = await currentToken(registration);
    if (token && token !== flag.token) {
      await remove(ref(db, tokenPath(userId, flag.token)));
      await set(ref(db, tokenPath(userId, token)), { token, at: serverTimestamp() });
      writeFlag({ userId, token });
    }
  } catch (error) {
    console.error('Could not refresh the notification token', error);
  }
}

/** While the app is open the system shows nothing, so hand it to the page. */
export function listenForeground(handler) {
  try {
    const app = firebaseApp();
    if (!app) return () => {};
    return onMessage(getMessaging(app), (payload) => handler(payload.data || {}));
  } catch {
    return () => {};
  }
}
