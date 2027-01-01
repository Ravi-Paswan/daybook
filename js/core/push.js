// Phone notifications for budget reminders (Web Push).
// - The browser subscribes with the public VAPID key (sync-config.js) and hands the subscription to the
//   budget-push Edge Function (supabase/functions/budget-push), which stores it and later sends the morning
//   nudge, the evening check and the near/over alerts. Needs an account: the server reads the budget and the
//   expenses from the synced records.
// - iPhone/iPad: Web Push works only for an app added to the Home Screen (iOS 16.4+).
// - Nothing here runs until the user turns notifications on in Settings → Budget.

import * as sync from './sync.js';
import { VAPID_PUBLIC_KEY } from './sync-config.js';

const FN = 'budget-push';

const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () =>
  (typeof matchMedia === 'function' && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;

/**
 * Can this device get notifications?
 * → { ok, reason }  reason: 'unsupported' | 'ios-install' (iPhone/iPad, not added to the Home Screen) |
 *   'no-key' | 'denied' | 'signed-out' | null
 */
export function pushSupport() {
  const hasApi = typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof window !== 'undefined'
    && 'PushManager' in window && 'Notification' in window;
  if (!hasApi) return { ok: false, reason: isIOS() && !isStandalone() ? 'ios-install' : 'unsupported' };
  if (!VAPID_PUBLIC_KEY) return { ok: false, reason: 'no-key' };
  if (Notification.permission === 'denied') return { ok: false, reason: 'denied' };
  if (!sync.isConfigured() || !sync.isSignedIn()) return { ok: false, reason: 'signed-out' };
  return { ok: true, reason: null };
}

async function registration() {
  // ready never settles when no service worker is registered (e.g. plain http on a LAN address): give up after 5 s.
  return Promise.race([
    navigator.serviceWorker.ready,
    new Promise((_, rej) => setTimeout(() => rej(new Error('The app’s offline worker isn’t running. Reload the page and try again.')), 5000)),
  ]);
}

/** The current subscription on this device, or null. */
export async function getSubscription() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null;
  try {
    const reg = await registration();
    return (await reg.pushManager.getSubscription()) || null;
  } catch (_) {
    return null;
  }
}

function keyBytes(b64url) {
  const s = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** A short, non-identifying name for this device ("Android phone", "iPad", "Windows PC"…). */
export function deviceLabel() {
  const ua = navigator.userAgent || '';
  if (/iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
  if (/Windows/.test(ua)) return 'Windows PC';
  if (/Mac OS X|Macintosh/.test(ua)) return 'Mac';
  if (/Linux/.test(ua)) return 'Linux PC';
  return 'Browser';
}

export function timeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch (_) {
    return null;
  }
}

/** Ask for permission, subscribe this device and register it with the server. → the subscription. */
export async function enablePush() {
  const sup = pushSupport();
  if (!sup.ok) throw new Error(reasonText(sup.reason));
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error(perm === 'denied' ? reasonText('denied') : 'Notifications weren’t allowed.');
  const reg = await registration();
  let sub = await reg.pushManager.getSubscription();
  if (sub) {
    // A subscription made with another key can't be used by our server: replace it.
    const key = sub.options && sub.options.applicationServerKey;
    if (key && btoa(String.fromCharCode(...new Uint8Array(key))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') !== VAPID_PUBLIC_KEY) {
      await sub.unsubscribe().catch(() => {});
      sub = null;
    }
  }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(VAPID_PUBLIC_KEY) });
  try {
    await sync.callFunction(FN, { action: 'subscribe', subscription: sub.toJSON(), device: deviceLabel(), tz: timeZone() });
  } catch (err) {
    await sub.unsubscribe().catch(() => {});
    throw err;
  }
  return sub;
}

/** Stop notifications on this device (server first, so it stops sending even if the browser step fails). */
export async function disablePush() {
  const sub = await getSubscription();
  if (!sub) return;
  try {
    await sync.callFunction(FN, { action: 'unsubscribe', endpoint: sub.endpoint });
  } catch (err) {
    console.warn('[push] server unsubscribe failed', err);
  }
  await sub.unsubscribe().catch(() => {});
}

/** Ask the server to send a test notification to this device right away. → { sent } */
export async function sendTestPush() {
  const sub = await getSubscription();
  if (!sub) throw new Error('Turn on notifications on this device first.');
  return sync.callFunction(FN, { action: 'test', endpoint: sub.endpoint });
}

export function reasonText(reason) {
  switch (reason) {
    case 'ios-install':
      return 'On iPhone and iPad, add Daybook to your Home Screen first (Share → Add to Home Screen), then open it from there.';
    case 'denied':
      return 'Notifications are blocked for Daybook. Allow them in your browser or phone settings, then try again.';
    case 'signed-out':
      return 'Sign in under Account & sync first. Reminders are sent from your synced budget.';
    case 'no-key':
      return 'Notifications aren’t set up for this copy of Daybook.';
    default:
      return 'This browser can’t show notifications from web apps.';
  }
}
