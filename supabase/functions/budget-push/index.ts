// Daybook — budget reminders as phone notifications (Supabase Edge Function, Deno).
// Written as plain JavaScript (valid TypeScript) so tools/push_test.py can also load it in a browser.
//
// From the app, with the signed-in user's session (Authorization: Bearer <access token>, apikey: <publishable key>):
//   POST { action: "subscribe", subscription: { endpoint, keys: { p256dh, auth } }, device?, tz? }  → { ok }
//   POST { action: "unsubscribe", endpoint }                                                       → { ok }
//   POST { action: "test", endpoint }                                          → { sent } (to this device only)
// From pg_cron every 15 minutes (supabase/push.sql), header  x-cron-secret: <CRON_SECRET>:
//   POST { action: "run" }  → checks every user with a subscribed device and sends what's due:
//     · a morning note at settings.budget.push.morning: what's left today and this month
//     · an evening check at settings.budget.push.evening: how today went
//     · an alert when a daily / weekly / monthly limit reaches 80% and again when it's over (not 23:00–07:00)
//   Each is sent at most once (push_log), within 3 hours of its time, one notification per run.
//
// Secrets (Supabase → Edge Functions → Secrets):
//   VAPID_PRIVATE_KEY  required — private half of the key pair whose public half is in js/core/sync-config.js
//   CRON_SECRET        required — the same value as in the cron job of supabase/push.sql
//   ALLOWED_EMAILS     optional — comma-separated; when set, only these accounts may turn notifications on
// Supabase provides SUPABASE_URL and the service key (SUPABASE_SECRET_KEYS / SUPABASE_SERVICE_ROLE_KEY) itself.
// Deploy with JWT verification switched OFF: the function checks the session (or the cron secret) itself.
// The budget arithmetic repeats js/core/budget.js (budgetStatus, warnPeriods): keep them in step.

const VAPID_PUBLIC_KEY = "BLrbmTquKnvmALqt7yJaPyJ8mzIOhCUlolCDtWtJwk9cwVZcCeqMukX-224euRqFlse2VWUFxpl0IJ24CiYnY8M";
const VAPID_SUBJECT = "https://day-book.dev";
const PUSH_HOSTS = [".googleapis.com", ".mozilla.com", ".push.apple.com", ".notify.windows.com", ".mozaws.net"];
const MAX_DEVICES = 10;
const WINDOW_MIN = 180; // a morning / evening note may go out up to 3 h after its time
const QUIET_FROM = 23 * 60; // no alerts 23:00–07:00 (they wait until morning)
const QUIET_TO = 7 * 60;
const DEFAULT_TZ = "Asia/Kolkata";
const DEFAULT_PUSH = { morning: "09:00", evening: "21:00", alerts: true, tz: null };
const WARN_AT = 0.8;
const RANK = { none: 0, ok: 1, near: 2, over: 3 };

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const env = (k) => (globalThis.Deno && globalThis.Deno.env.get(k)) || "";
const enc = new TextEncoder();

// ------------------------------------------------------------------------------------------- bytes

const b64u = {
  enc(bytes) {
    const b = new Uint8Array(bytes);
    let s = "";
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },
  dec(str) {
    const s = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(s + "=".repeat((4 - (s.length % 4)) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  },
};

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
}

function safeEqual(a, b) {
  const x = enc.encode(String(a));
  const y = enc.encode(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

// ---------------------------------------------------------------------------------------- web push

let vapidCache = { d: "", key: null };
function vapidSigningKey() {
  const d = env("VAPID_PRIVATE_KEY").trim();
  if (vapidCache.d !== d || !vapidCache.key) {
    const pub = b64u.dec(VAPID_PUBLIC_KEY);
    const jwk = { kty: "EC", crv: "P-256", d, x: b64u.enc(pub.slice(1, 33)), y: b64u.enc(pub.slice(33, 65)), ext: true };
    vapidCache = { d, key: crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]) };
  }
  return vapidCache.key;
}

/** VAPID (RFC 8292) Authorization header for one push endpoint. */
export async function vapidHeader(endpoint, nowSec = Math.floor(Date.now() / 1000)) {
  const aud = new URL(endpoint).origin;
  const head = b64u.enc(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u.enc(enc.encode(JSON.stringify({ aud, exp: nowSec + 12 * 3600, sub: VAPID_SUBJECT })));
  const unsigned = `${head}.${claims}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, await vapidSigningKey(), enc.encode(unsigned));
  return `vapid t=${unsigned}.${b64u.enc(sig)}, k=${VAPID_PUBLIC_KEY}`;
}

async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}

/** Encrypt a push message for one subscription (RFC 8291, aes128gcm, one record). → request body bytes */
export async function encryptPayload(text, p256dh, auth) {
  const uaPub = b64u.dec(p256dh);
  const authSecret = b64u.dec(auth);
  if (uaPub.length !== 65 || uaPub[0] !== 4 || authSecret.length < 16) throw new Error("bad subscription keys");
  const local = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", local.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, local.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(enc.encode("WebPush: info\x00"), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\x00"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\x00"), 12);
  const plain = concat(enc.encode(text), new Uint8Array([2])); // 0x02 = last (and only) record
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, plain));
  const header = new Uint8Array(16 + 4 + 1 + 65);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = 65;
  header.set(asPub, 21);
  return concat(header, ct);
}

/** Send one message ({ title, body, tag, url }) to one stored subscription. → { ok, status, gone } */
export async function sendPush(sub, message, { ttl = 6 * 3600, urgency = "normal" } = {}) {
  const body = await encryptPayload(JSON.stringify(message).slice(0, 3000), sub.p256dh, sub.auth);
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      Authorization: await vapidHeader(sub.endpoint),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: String(ttl),
      Urgency: urgency,
    },
    body,
  });
  await res.arrayBuffer().catch(() => null);
  return { ok: res.ok, status: res.status, gone: res.status === 404 || res.status === 410 };
}

/** Only real push services (plus hosts named in PUSH_ALLOW_HOSTS, for tests) may be stored as endpoints. */
export function endpointOk(endpoint) {
  let u;
  try {
    u = new URL(String(endpoint));
  } catch (_) {
    return false;
  }
  if (String(endpoint).length > 1000) return false;
  const extra = env("PUSH_ALLOW_HOSTS").split(",").map((s) => s.trim()).filter(Boolean);
  if (extra.includes(u.host)) return true;
  if (u.protocol !== "https:") return false;
  return PUSH_HOSTS.some((s) => u.hostname.endsWith(s) || u.hostname === s.slice(1));
}

// ------------------------------------------------------------------------------------------ database

function serviceKey() {
  const own = env("SERVICE_KEY");
  if (own) return own;
  const many = env("SUPABASE_SECRET_KEYS");
  if (many) {
    try {
      const o = JSON.parse(many);
      const k = o.default || Object.values(o)[0];
      if (k) return String(k);
    } catch (_) { /* not JSON: fall through */ }
  }
  return env("SUPABASE_SERVICE_ROLE_KEY");
}

async function rest(path, params, { method = "GET", body, prefer } = {}) {
  const key = serviceKey();
  const headers = { apikey: key, "Content-Type": "application/json" };
  if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`; // legacy JWT keys; new sb_secret_ keys go in apikey only
  if (prefer) headers.Prefer = prefer;
  const qs = params ? `?${new URLSearchParams(params)}` : "";
  const res = await fetch(`${env("SUPABASE_URL")}/rest/v1/${path}${qs}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`database ${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

async function loadSettings(uid) {
  const rows = await rest("records", [["select", "data,deleted"], ["user_id", `eq.${uid}`], ["store", "eq.meta"], ["key", "eq.settings"]]);
  const row = rows && rows[0];
  if (!row || row.deleted || !row.data || typeof row.data.value !== "object" || !row.data.value) return null;
  return row.data.value;
}

async function loadExpenses(uid, from, to) {
  const rows = await rest("records", [
    ["select", "data"], ["user_id", `eq.${uid}`], ["store", "eq.expenses"], ["deleted", "eq.false"],
    ["data->>date", `gte.${from}`], ["data->>date", `lte.${to}`],
  ]);
  return (rows || []).map((r) => r.data).filter(Boolean);
}

async function userStatus(uid, settings, date) {
  const r = ranges(date, settings);
  const rows = await loadExpenses(uid, r.ws < r.ms ? r.ws : r.ms, r.we > r.me ? r.we : r.me);
  return budgetStatus(settings, rows, date);
}

// ------------------------------------------------------------------------------------------- dates

const DAY_MS = 86400000;
const keyMs = (k) => Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10));
const msKey = (ms) => new Date(ms).toISOString().slice(0, 10);
const addDays = (k, n) => msKey(keyMs(k) + n * DAY_MS);
const diffDays = (a, b) => Math.round((keyMs(b) - keyMs(a)) / DAY_MS);

function ranges(date, settings) {
  const n = Number(settings && settings.weekStart);
  const wsDay = Number.isInteger(n) && n >= 0 && n <= 6 ? n : 1;
  const wd = new Date(keyMs(date)).getUTCDay();
  const ws = addDays(date, -((wd - wsDay + 7) % 7));
  const ms = `${date.slice(0, 7)}-01`;
  const y = +date.slice(0, 4);
  const m = +date.slice(5, 7);
  const me = msKey(Date.UTC(y, m, 0));
  return { ws, we: addDays(ws, 6), ms, me };
}

export function validTz(tz) {
  if (!tz || typeof tz !== "string" || tz.length > 64) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch (_) {
    return null;
  }
}

/** Local date and minutes after midnight in a time zone. */
export function localNow(tz, now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: validTz(tz) || DEFAULT_TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now);
  const get = (t) => (parts.find((p) => p.type === t) || {}).value || "00";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, minutes: (+get("hour") % 24) * 60 + +get("minute") };
}

const toMin = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ""));
  return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : null;
};

// ------------------------------------------------------------------------------------------ budget

const n0 = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const pos = (v) => (n0(v) > 0 ? n0(v) : 0);
const round2 = (v) => Math.round(v * 100) / 100;

function categoryTotals(categories) {
  let fixed = 0, everyday = 0;
  for (const c of Array.isArray(categories) ? categories : []) {
    if (!c) continue;
    if (c.kind === "fixed") fixed += pos(c.budget);
    else everyday += pos(c.budget);
  }
  return { fixed: round2(fixed), everyday: round2(everyday) };
}

function limits(s) {
  const t = (s && s.targets) || {};
  const month = pos(t.monthlySpend) || categoryTotals(s && s.expenseCategories).everyday;
  return { day: pos(t.dailySpend), week: pos(t.weeklySpend), month, total: pos(t.monthlyBudget) };
}

export function remindersOn(s) {
  const l = limits(s);
  return (l.day > 0 || l.week > 0 || l.month > 0 || l.total > 0) && !(s && s.budget && s.budget.reminders === false);
}

function levelOf(spent, limit) {
  if (!(limit > 0)) return "none";
  if (spent > limit + 1e-9) return "over";
  if (spent >= limit * WARN_AT - 1e-9) return "near";
  return "ok";
}

/** Same as budgetStatus() in js/core/budget.js, without the database read. */
export function budgetStatus(settings, rows, date) {
  const lim = limits(settings);
  if (!(lim.day || lim.week || lim.month || lim.total)) return null;
  const { ws, we, ms, me } = ranges(date, settings);
  const fixedIds = new Set((Array.isArray(settings.expenseCategories) ? settings.expenseCategories : []).filter((c) => c && c.kind === "fixed").map((c) => c.id));
  let dayE = 0, weekE = 0, monthE = 0, monthF = 0;
  for (const r of rows || []) {
    if (!r || r.type === "income" || typeof r.date !== "string") continue;
    const a = n0(r.amount);
    const fixed = fixedIds.has(r.category);
    const d = r.date;
    if (d === date && !fixed) dayE += a;
    if (!fixed && d >= ws && d <= we) weekE += a;
    if (d >= ms && d <= me) {
      if (fixed) monthF += a;
      else monthE += a;
    }
  }
  const period = (key, limit, spent, last, extra) => ({
    key, limit, spent: round2(spent), left: round2(limit - spent), level: levelOf(spent, limit),
    daysLeft: Math.max(1, diffDays(date, last) + 1), ...extra,
  });
  const day = period("day", lim.day, dayE, date, {});
  const week = period("week", lim.week, weekE, we, { from: ws, to: we });
  const month = period("month", lim.month, monthE, me, { from: ms, to: me });
  const total = period("total", lim.total, monthE + monthF, me, { from: ms, to: me });
  return { date, day, week, month, total };
}

/** The monthly total only warns when there's no everyday monthly limit (as in js/core/budget.js). */
const warnPeriods = (st) => (st.month.limit > 0 ? [st.day, st.week, st.month] : [st.day, st.week, st.month, st.total]);

// ------------------------------------------------------------------------------------------- words

const WHEN = { day: "today", week: "this week", month: "this month", total: "in this month’s budget" };
const LIMIT_NAME = { day: "today’s limit", week: "this week’s limit", month: "this month’s limit", total: "this month’s budget" };

function moneyFmt(currency) {
  const code = /^[A-Z]{3}$/.test(String(currency || "")) ? currency : "USD";
  let f;
  try {
    f = new Intl.NumberFormat(code === "INR" ? "en-IN" : "en-US", { style: "currency", currency: code, currencyDisplay: "narrowSymbol", minimumFractionDigits: 0, maximumFractionDigits: 0 });
  } catch (_) {
    f = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
  }
  return (v) => f.format(Math.abs(Math.round(v)));
}

/** The month figure: the everyday limit, or the total when no everyday limit is set. */
const monthOf = (st) => (st.month.limit > 0 ? st.month : st.total.limit > 0 ? st.total : null);

function monthLine(st, money, { perDay = false } = {}) {
  const m = monthOf(st);
  if (!m) return "";
  if (m.left < 0) return `${money(m.left)} over ${LIMIT_NAME[m.key]}`;
  const each = perDay && m.left > 0 && m.daysLeft > 1 ? ` (about ${money(m.left / m.daysLeft)} a day)` : "";
  return `${money(m.left)} left this month${each}`;
}

export function morningMessage(st, money) {
  const m = monthOf(st);
  if (m && m.left < 0) {
    return { title: "Over this month’s budget", body: `You’re ${money(m.left)} over ${LIMIT_NAME[m.key]}. Try to spend only on essentials today.` };
  }
  const parts = [];
  const d = st.day;
  if (d.limit > 0) parts.push(d.left > 0.005 ? `${money(d.left)} to spend today` : d.left < 0 ? `${money(d.left)} over today’s limit already` : "today’s limit is used up");
  const ml = monthLine(st, money, { perDay: true });
  if (ml) parts.push(ml);
  if (!parts.length && st.week.limit > 0) parts.push(`${money(st.week.left)} left this week`);
  const text = parts.join(" · ");
  return { title: "Today’s budget", body: text.charAt(0).toUpperCase() + text.slice(1) + "." };
}

export function eveningMessage(st, money) {
  const d = st.day;
  let first;
  if (d.spent <= 0.005) first = "Nothing spent today. Forgot to log something?";
  else if (d.limit > 0 && d.left < 0) first = `You spent ${money(d.spent)} today, ${money(d.left)} over your limit.`;
  else if (d.limit > 0) first = `You spent ${money(d.spent)} of ${money(d.limit)} today.`;
  else first = `You spent ${money(d.spent)} today.`;
  const ml = monthLine(st, money);
  return { title: d.limit > 0 && d.left < 0 ? "Over today’s limit" : "How today went", body: ml ? `${first} ${ml.charAt(0).toUpperCase() + ml.slice(1)}.` : first };
}

/** p = the alert to send; q = a second limit at the same level, mentioned in the same message. */
function alertMessage(p, q, st, money) {
  const m = monthOf(st);
  const hint = p.key !== "month" && p.key !== "total" && (!q || (q.key !== "month" && q.key !== "total")) && m && m.left >= 0 ? ` ${money(m.left)} left this month.` : "";
  if (p.level === "over") {
    const also = q ? ` and ${money(q.left)} over ${LIMIT_NAME[q.key]}` : "";
    return { title: `Over ${LIMIT_NAME[p.key]}`, body: `You’re ${money(p.left)} over ${LIMIT_NAME[p.key]}${also}.${hint}` };
  }
  const body = p.left <= 0.005
    ? `That’s all of ${LIMIT_NAME[p.key]}${q ? `, and only ${money(q.left)} left ${WHEN[q.key]}` : ""}.`
    : `Only ${money(p.left)} left ${WHEN[p.key]}${q ? ` and ${money(q.left)} ${WHEN[q.key]}` : ""}.`;
  return { title: "Budget check", body: body + hint };
}

const periodKey = (st, p) => (p.key === "day" ? st.date : p.key === "week" ? p.from : p.from.slice(0, 7));
const alertKey = (st, p, level) => `alert:${p.key}:${periodKey(st, p)}:${level}`;

/** Every push_log key that decide() may look at for this status. */
export function candidateKeys(st) {
  const keys = [`morning:${st.date}`, `evening:${st.date}`];
  for (const p of [st.day, st.week, st.month, st.total]) if (p.limit > 0) keys.push(alertKey(st, p, "near"), alertKey(st, p, "over"));
  return keys;
}

/**
 * What to send now, if anything. local = { date, minutes } in the user's time zone; sent = Set of push_log keys.
 * → { kind, keys, message: { title, body, tag, url } } | null. At most one message: an alert first, then the
 *   morning note, then the evening check.
 */
export function decide(settings, st, local, sent) {
  if (!st || !remindersOn(settings)) return null;
  const push = { ...DEFAULT_PUSH, ...((settings.budget && settings.budget.push) || {}) };
  const money = moneyFmt(settings.currency);
  const wrap = (kind, keys, msg) => ({ kind, keys, message: { ...msg, tag: "daybook-budget", url: "./#/today" } });
  const quiet = local.minutes >= QUIET_FROM || local.minutes < QUIET_TO;
  if (push.alerts !== false && !quiet) {
    const due = warnPeriods(st).filter((p) => (p.level === "near" || p.level === "over") && !sent.has(alertKey(st, p, p.level)));
    if (due.length) {
      // Worst level first; at the same level the shorter period (today before the week before the month).
      const sorted = [...due].sort((a, b) => RANK[b.level] - RANK[a.level]);
      const worst = sorted[0];
      const second = sorted.find((p) => p !== worst && p.level === worst.level) || null;
      // Mark every due alert (and "near" under an "over") as sent, so one expense never sends a string of them.
      const keys = [];
      for (const p of due) {
        keys.push(alertKey(st, p, p.level));
        if (p.level === "over") keys.push(alertKey(st, p, "near"));
      }
      return wrap("alert", [...new Set(keys)], alertMessage(worst, second, st, money));
    }
  }
  const inWindow = (hhmm) => {
    const t = toMin(hhmm);
    return t !== null && local.minutes >= t && local.minutes < t + WINDOW_MIN;
  };
  if (push.morning && inWindow(push.morning) && !sent.has(`morning:${st.date}`)) return wrap("morning", [`morning:${st.date}`], morningMessage(st, money));
  if (push.evening && inWindow(push.evening) && !sent.has(`evening:${st.date}`)) return wrap("evening", [`evening:${st.date}`], eveningMessage(st, money));
  return null;
}

// ---------------------------------------------------------------------------------------- run (cron)

async function runUser(uid, subs, now) {
  const settings = await loadSettings(uid);
  if (!settings || !remindersOn(settings)) return { skipped: true };
  const tz = validTz(settings.budget && settings.budget.push && settings.budget.push.tz) || validTz((subs.find((s) => validTz(s.tz)) || {}).tz) || DEFAULT_TZ;
  const local = localNow(tz, now);
  const st = await userStatus(uid, settings, local.date);
  if (!st) return { skipped: true };
  const keys = candidateKeys(st);
  const rows = await rest("push_log", [["select", "key"], ["user_id", `eq.${uid}`], ["key", `in.(${keys.map((k) => `"${k}"`).join(",")})`]]);
  const d = decide(settings, st, local, new Set((rows || []).map((r) => r.key)));
  if (!d) return { due: null };
  let ok = 0, gone = 0, failed = 0;
  for (const s of subs) {
    let r;
    try {
      r = await sendPush(s, d.message);
    } catch (err) {
      console.error("[budget-push] send failed", String(err));
      r = { ok: false, gone: false, status: 0 };
    }
    if (r.ok) ok++;
    else if (r.gone) {
      gone++;
      await rest("push_subscriptions", [["user_id", `eq.${uid}`], ["endpoint", `eq.${s.endpoint}`]], { method: "DELETE" }).catch(() => {});
    } else failed++;
  }
  if (ok) {
    await rest("push_log", [["on_conflict", "user_id,key"]], {
      method: "POST", prefer: "resolution=ignore-duplicates,return=minimal", body: d.keys.map((key) => ({ user_id: uid, key })),
    });
  }
  return { due: d.kind, ok, gone, failed };
}

export async function runAll(now = new Date()) {
  const subs = (await rest("push_subscriptions", [["select", "user_id,endpoint,p256dh,auth,tz"], ["order", "created_at.asc"]])) || [];
  const byUser = new Map();
  for (const s of subs) {
    if (!byUser.has(s.user_id)) byUser.set(s.user_id, []);
    byUser.get(s.user_id).push(s);
  }
  const report = { users: byUser.size, sent: 0, gone: 0, failed: 0, errors: 0 };
  for (const [uid, list] of byUser) {
    try {
      const r = await runUser(uid, list, now);
      if (r.due) report.sent += r.ok;
      report.gone += r.gone || 0;
      report.failed += r.failed || 0;
    } catch (err) {
      report.errors++;
      console.error("[budget-push] user run failed", String(err));
    }
  }
  const cutoff = new Date(now.getTime() - 45 * DAY_MS).toISOString();
  await rest("push_log", [["sent_at", `lt.${cutoff}`]], { method: "DELETE" }).catch(() => {});
  return report;
}

// ----------------------------------------------------------------------------------------- app calls

async function whoIs(req) {
  const authHeader = req.headers.get("Authorization") || "";
  const apikey = req.headers.get("apikey") || "";
  if (!authHeader.startsWith("Bearer ")) return { error: "Sign in to turn on notifications.", status: 401 };
  const res = await fetch(`${env("SUPABASE_URL")}/auth/v1/user`, { headers: { Authorization: authHeader, apikey } });
  if (!res.ok) return { error: "Your sign-in expired. Please sign in again.", status: 401 };
  const user = await res.json();
  if (!user || !user.id) return { error: "Your sign-in expired. Please sign in again.", status: 401 };
  const allowed = env("ALLOWED_EMAILS").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (allowed.length && !allowed.includes(String(user.email || "").toLowerCase())) {
    return { error: "Notifications aren't switched on for this account.", status: 403 };
  }
  return { id: user.id };
}

const keyLen = (v) => {
  try {
    return b64u.dec(v).length;
  } catch (_) {
    return 0;
  }
};

async function subscribe(uid, body) {
  const sub = body.subscription || {};
  const endpoint = String(sub.endpoint || "");
  const p256dh = String((sub.keys && sub.keys.p256dh) || "");
  const auth = String((sub.keys && sub.keys.auth) || "");
  if (!endpointOk(endpoint)) return json({ error: "This browser's notification service isn't supported." }, 400);
  if (keyLen(p256dh) !== 65 || keyLen(auth) < 16 || p256dh.length > 200 || auth.length > 100) return json({ error: "Bad subscription." }, 400);
  const mine = (await rest("push_subscriptions", [["select", "endpoint"], ["user_id", `eq.${uid}`]])) || [];
  if (!mine.some((r) => r.endpoint === endpoint) && mine.length >= MAX_DEVICES) {
    return json({ error: `Notifications are on for ${MAX_DEVICES} devices already. Turn them off on one first.` }, 400);
  }
  // The same browser signed in to another account before: that account stops getting this device's notifications.
  await rest("push_subscriptions", [["endpoint", `eq.${endpoint}`], ["user_id", `neq.${uid}`]], { method: "DELETE" });
  await rest("push_subscriptions", [["on_conflict", "user_id,endpoint"]], {
    method: "POST",
    prefer: "resolution=merge-duplicates,return=minimal",
    body: {
      user_id: uid, endpoint, p256dh, auth,
      device: String(body.device || "").slice(0, 40) || null,
      tz: validTz(body.tz),
      updated_at: new Date().toISOString(),
    },
  });
  return json({ ok: true });
}

async function test(uid, body) {
  const endpoint = String(body.endpoint || "");
  const rows = (await rest("push_subscriptions", [["select", "endpoint,p256dh,auth,tz"], ["user_id", `eq.${uid}`], ["endpoint", `eq.${endpoint}`]])) || [];
  const sub = rows[0];
  if (!sub) return json({ error: "This device isn't registered. Turn notifications off and on again." }, 404);
  const settings = await loadSettings(uid);
  let text = "You’ll get budget reminders here once you set a budget.";
  if (settings && remindersOn(settings)) {
    const tz = validTz(settings.budget && settings.budget.push && settings.budget.push.tz) || validTz(sub.tz) || DEFAULT_TZ;
    const st = await userStatus(uid, settings, localNow(tz).date);
    if (st) text = morningMessage(st, moneyFmt(settings.currency)).body;
  }
  const r = await sendPush(sub, { title: "Daybook notifications are on", body: text, tag: "daybook-budget", url: "./#/today" }, { ttl: 600, urgency: "high" });
  if (r.gone) {
    await rest("push_subscriptions", [["user_id", `eq.${uid}`], ["endpoint", `eq.${endpoint}`]], { method: "DELETE" }).catch(() => {});
    return json({ error: "This device's notification subscription expired. Turn notifications off and on again." }, 410);
  }
  if (!r.ok) return json({ error: `The notification service refused the message (${r.status}).` }, 502);
  return json({ sent: true });
}

export async function handle(req) {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  let body;
  try {
    body = await req.json();
  } catch (_) {
    return json({ error: "Bad request" }, 400);
  }
  const action = String((body && body.action) || "");
  try {
    if (action === "run") {
      const secret = env("CRON_SECRET");
      if (!secret || !safeEqual(req.headers.get("x-cron-secret") || "", secret)) return json({ error: "Forbidden" }, 403);
      if (!env("VAPID_PRIVATE_KEY")) return json({ error: "VAPID_PRIVATE_KEY isn't set." }, 500);
      return json(await runAll());
    }
    if (!["subscribe", "unsubscribe", "test"].includes(action)) return json({ error: "Unknown action" }, 400);
    const user = await whoIs(req);
    if (user.error) return json({ error: user.error }, user.status);
    if (!env("VAPID_PRIVATE_KEY")) return json({ error: "Notifications aren't set up on the server yet (VAPID_PRIVATE_KEY)." }, 500);
    if (action === "subscribe") return await subscribe(user.id, body);
    if (action === "unsubscribe") {
      await rest("push_subscriptions", [["user_id", `eq.${user.id}`], ["endpoint", `eq.${String(body.endpoint || "")}`]], { method: "DELETE" });
      return json({ ok: true });
    }
    return await test(user.id, body);
  } catch (err) {
    console.error("[budget-push]", action, String(err));
    return json({ error: "Something went wrong on the server. Please try again." }, 500);
  }
}

if (globalThis.Deno && typeof globalThis.Deno.serve === "function") globalThis.Deno.serve(handle);
