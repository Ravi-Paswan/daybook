// Budget limits and reminders.
// - Limits live in settings.targets (0 = off): dailySpend, weeklySpend and monthlySpend count everyday
//   spending — what's left to spend after fixed costs, subscriptions and savings. monthlyBudget is the monthly
//   total, fixed costs included (the Expenses "Spent this month" tile).
// - An expense category can be marked kind:'fixed' (rent, bills, subscriptions, a commute pass…). Fixed costs
//   count toward the monthly total only, so a bill paid today never "breaks" today's limit.
// - monthlySpend falls back to the sum of the everyday category budgets when it isn't set.
// - budgetStatus(date) → how the day, week and month that contain `date` stand against those limits.
// - supabase/functions/budget-push/index.ts repeats this arithmetic for phone notifications: keep them in step.
// - budgetNote(status) → the one-line reminder shown after saving an expense.
// - parseBudgetTable(text) reads a budget pasted from a spreadsheet (tab- or comma-separated, with or
//   without a header row); planBudget() turns it into expense categories + the three limits.
// Must NOT import metrics.js (metrics.js imports fixedCategoryIds from here).

import { db } from './db.js';
import { getSettings } from './settings.js';
import { todayKey, startOfWeek, addDays, startOfMonth, endOfMonth, diffDays } from './dates.js';
import { fmtMoney } from './format.js';

/** A limit counts as "nearly used up" from this share on. */
export const WARN_AT = 0.8;

const RANK = { none: 0, ok: 1, near: 2, over: 3 };
const n0 = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const pos = (v) => (n0(v) > 0 ? n0(v) : 0);
const round2 = (v) => Math.round(v * 100) / 100;

// ------------------------------------------------------------------------------------------ limits

/** → { day, week, month, total } limits (0 = not set). day/week/month count everyday spending. */
export function budgetLimits(s = getSettings()) {
  const t = (s && s.targets) || {};
  const month = pos(t.monthlySpend) || categoryTotals(s && s.expenseCategories).everyday;
  return { day: pos(t.dailySpend), week: pos(t.weeklySpend), month, total: pos(t.monthlyBudget) };
}

export function hasBudget(s = getSettings()) {
  const l = budgetLimits(s);
  return l.day > 0 || l.week > 0 || l.month > 0 || l.total > 0;
}

/** Reminders show when a limit is set and the user hasn't turned them off. */
export function remindersOn(s = getSettings()) {
  return hasBudget(s) && !(s && s.budget && s.budget.reminders === false);
}

/** Ids of expense categories marked as fixed costs. */
export function fixedCategoryIds(s = getSettings()) {
  const list = s && Array.isArray(s.expenseCategories) ? s.expenseCategories : [];
  return new Set(list.filter((c) => c && c.kind === 'fixed').map((c) => c.id));
}

/** 'none' (no limit) | 'ok' | 'near' (≥ WARN_AT of the limit) | 'over'. */
export function levelOf(spent, limit) {
  if (!(limit > 0)) return 'none';
  if (spent > limit + 1e-9) return 'over';
  if (spent >= limit * WARN_AT - 1e-9) return 'near';
  return 'ok';
}

export function worseLevel(a, b) {
  return (RANK[b] || 0) > (RANK[a] || 0) ? b : a;
}

// ------------------------------------------------------------------------------------------ status

/**
 * Where the day, week and month containing `date` stand.
 * → null when no limit is set, else
 *   { date, hasFixed, level, worst,
 *     day:   { key:'day',   limit, spent, left, frac, level, daysLeft, fixed },             // everyday spending
 *     week:  { key:'week',  limit, spent, left, frac, level, daysLeft, from, to },          // everyday spending
 *     month: { key:'month', limit, spent, left, frac, level, daysLeft, from, to },          // everyday spending
 *     total: { key:'total', limit, spent, left, frac, level, daysLeft, from, to, everyday, fixed }, // everything
 *     fixed: { planned, paid }, savings }
 * `rows` may be passed to skip the database read (must cover the week and month around `date`).
 */
export async function budgetStatus(date = todayKey(), { settings = getSettings(), rows } = {}) {
  const lim = budgetLimits(settings);
  if (!(lim.day || lim.week || lim.month || lim.total)) return null;
  const ws = startOfWeek(date, settings && settings.weekStart);
  const we = addDays(ws, 6);
  const ms = startOfMonth(date);
  const me = endOfMonth(date);
  const list = Array.isArray(rows) ? rows : await db.byRange('expenses', ws < ms ? ws : ms, we > me ? we : me);
  const fixedIds = fixedCategoryIds(settings);

  let dayE = 0, dayF = 0, weekE = 0, monthE = 0, monthF = 0;
  for (const r of list) {
    if (!r || r.type === 'income') continue;
    const a = n0(r.amount);
    const fixed = fixedIds.has(r.category);
    const d = r.date;
    if (d === date) {
      if (fixed) dayF += a;
      else dayE += a;
    }
    if (!fixed && d >= ws && d <= we) weekE += a;
    if (d >= ms && d <= me) {
      if (fixed) monthF += a;
      else monthE += a;
    }
  }

  const period = (key, limit, spent, last, extra) => ({
    key,
    limit,
    spent: round2(spent),
    left: round2(limit - spent),
    frac: limit > 0 ? spent / limit : 0,
    level: levelOf(spent, limit),
    daysLeft: Math.max(1, (diffDays(date, last) ?? 0) + 1),
    ...extra,
  });
  const day = period('day', lim.day, dayE, date, { fixed: round2(dayF) });
  const week = period('week', lim.week, weekE, we, { from: ws, to: we });
  const month = period('month', lim.month, monthE, me, { from: ms, to: me });
  const total = period('total', lim.total, monthE + monthF, me, { from: ms, to: me, everyday: round2(monthE), fixed: round2(monthF) });
  let worst = null;
  for (const p of warnPeriods({ day, week, month, total })) if (p.level !== 'none' && (!worst || RANK[p.level] > RANK[worst.level])) worst = p;
  const fixedPlan = categoryTotals(settings && settings.expenseCategories).fixed;
  return {
    date, day, week, month, total, worst, level: worst ? worst.level : 'none', hasFixed: fixedIds.size > 0,
    fixed: { planned: fixedPlan, paid: round2(monthF), from: ms, to: me },
    savings: pos(settings && settings.budget && settings.budget.savings),
  };
}

/**
 * The periods that may warn. The monthly total (fixed costs included) only warns when there's no everyday monthly
 * limit: fixed costs paid early in the month would make it look nearly used up long before it is.
 */
export function warnPeriods(st) {
  return st.month.limit > 0 ? [st.day, st.week, st.month] : [st.day, st.week, st.month, st.total];
}

// ------------------------------------------------------------------------------------------ words

const WHEN = { day: 'today', week: 'this week', month: 'this month', total: 'in this month’s total budget' };
const LIMIT_NAME = { day: 'today’s limit', week: 'this week’s limit', month: 'this month’s limit', total: 'this month’s total budget' };
const money = (v) => fmtMoney(Math.abs(v), { decimals: 0 });

/** Is period p still running on `today`? (Only those get reminders.) */
function isLive(st, p, today) {
  if (!(p.limit > 0)) return false;
  if (p.key === 'day') return st.date === today;
  return p.from <= today && today <= p.to;
}

/**
 * The reminder after saving an expense. fixed → the expense was a fixed cost (only the month matters).
 * → { level, text } or null when no running period has a limit.
 */
export function budgetNote(st, { fixed = false, today = todayKey() } = {}) {
  if (!st) return null;
  if (fixed) {
    // A fixed cost never touches the everyday limits: say how the fixed costs and the monthly total stand.
    const t = st.total;
    const live = isLive(st, t, today) || isLive(st, { ...st.fixed, key: 'fixed', limit: 1 }, today);
    if (!live) return null;
    if (!(st.month.limit > 0) && t.limit > 0 && (t.level === 'over' || t.level === 'near')) return levelText(t, '');
    if (st.fixed.planned > 0) return { level: 'ok', text: `Fixed costs: ${money(st.fixed.paid)} of ${money(st.fixed.planned)} paid this month.` };
    return t.limit > 0 ? { level: 'ok', text: `${money(t.left)} left ${WHEN.total}.` } : null;
  }
  const periods = warnPeriods(st).filter((p) => isLive(st, p, today));
  if (!periods.length) return null;
  let worst = periods[0];
  for (const p of periods) if (RANK[p.level] > RANK[worst.level]) worst = p;
  // After a day warning, say what's still left this month (or this week) so one bad day doesn't feel final.
  const notOver = (k) => periods.find((p) => p.key === k && p.level !== 'over');
  const after = worst.key === 'day' ? notOver('month') || notOver('week') : null;
  const hint = after ? ` ${money(after.left)} left ${WHEN[after.key]}.` : '';
  if (worst.level === 'over' || worst.level === 'near') return levelText(worst, hint);
  const pick = ['day', 'month', 'week', 'total'].map((k) => periods.find((p) => p.key === k)).filter(Boolean).slice(0, 2);
  const parts = pick.map((p, i) => (i === 0 ? `${money(p.left)} left ${WHEN[p.key]}` : `${money(p.left)} ${WHEN[p.key]}`));
  return { level: 'ok', text: `${parts.join(' · ')}.` };
}

function levelText(p, hint) {
  if (p.level === 'over') return { level: 'over', text: `${money(p.left)} over ${LIMIT_NAME[p.key]}.${hint}` };
  const text = p.left <= 0.005 ? `That’s all of ${LIMIT_NAME[p.key]}.` : `Only ${money(p.left)} left ${WHEN[p.key]}.`;
  return { level: 'near', text: text + hint };
}

/** Headline for a status card: → { level, text }. */
export function budgetHeadline(st, { today = todayKey() } = {}) {
  if (!st) return null;
  const isToday = st.date === today;
  const w = st.worst;
  if (!w) return null;
  const name = isToday ? LIMIT_NAME[w.key] : { day: 'that day’s limit', week: 'that week’s limit', month: 'that month’s limit', total: 'that month’s total budget' }[w.key];
  if (w.level === 'over') return { level: 'over', text: `${money(w.left)} over ${name}` };
  if (w.level === 'near') {
    if (w.left <= 0.005) return { level: 'near', text: `You’ve used all of ${name}` };
    return { level: 'near', text: isToday ? `Careful: only ${money(w.left)} left ${WHEN[w.key]}` : `Close to ${name}` };
  }
  return { level: 'ok', text: isToday ? 'You’re within budget' : 'Within budget' };
}

// ------------------------------------------------------------------------------------------ import

const NAME_HEAD = /^(item|items|category|categories|name|expense|what)$/i;
const AMOUNT_HEAD = /^(planned|plan|budget|budgeted|amount|limit|monthly|per month|a month)$/i;
const KIND_HEAD = /^(type|kind|group|class)$/i;
const KIND_WORD = /^(fixed|everyday|variable|flexible|savings?)$/i;
const OTHER_NAME = /^(anything else|other|others|misc|miscellaneous)$/i;

function splitRow(line, delim) {
  if (delim === '\t') return line.split('\t');
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** '₹5,000' → 5000 · 'Rs. 300' → 300 · '' / 'Fixed' / negative → null. */
export function parseAmount(cell) {
  let s = String(cell ?? '').trim().replace(/[\u00a0\u202f\s]/g, '');
  if (!s) return null;
  s = s.replace(/^(rs\.?|inr|usd|eur|gbp|₹|\$|€|£|¥)/i, '').replace(/(rs\.?|inr|usd|eur|gbp|₹|\$|€|£|¥)$/i, '');
  s = s.replace(/,/g, '');
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const v = Number(s);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}

function kindOf(cell, name) {
  const k = String(cell ?? '').trim().toLowerCase();
  if (k.startsWith('fixed')) return 'fixed';
  if (k.startsWith('saving')) return 'savings';
  if (k) return 'everyday';
  return /\bsavings?\b/i.test(name) ? 'savings' : 'everyday';
}

const cleanName = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
const normName = (s) => cleanName(s).toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Read a budget table pasted from a spreadsheet.
 * Uses the header row when there is one (Item / Planned / Type, or Category / Budget / Kind…); without one,
 * the first column is the name, the first number is the monthly amount and a Fixed/Everyday/Savings cell is
 * the type. Rows above the header (summaries) are ignored. The same name twice is added up.
 * → { items:[{name, amount, kind:'fixed'|'everyday'|'savings'}], skipped:[name], header:boolean }
 */
export function parseBudgetTable(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n').filter((l) => l.trim());
  const delim = lines.some((l) => l.includes('\t')) ? '\t' : lines.some((l) => l.includes(';')) && !lines.some((l) => /,\s*\D/.test(l)) ? ';' : ',';
  const rows = lines.map((l) => splitRow(l, delim).map((c) => c.trim()));
  const col = { name: 0, amount: -1, kind: -1 };
  let start = 0;
  const hi = rows.findIndex((r) => r.some((c) => NAME_HEAD.test(c)) && r.some((c) => AMOUNT_HEAD.test(c)));
  if (hi >= 0) {
    const r = rows[hi];
    col.name = r.findIndex((c) => NAME_HEAD.test(c));
    col.amount = r.findIndex((c) => AMOUNT_HEAD.test(c));
    col.kind = r.findIndex((c) => KIND_HEAD.test(c));
    start = hi + 1;
  }
  const byName = new Map();
  const items = [];
  const skipped = [];
  for (const r of rows.slice(start)) {
    const name = cleanName(r[col.name]);
    if (!name || NAME_HEAD.test(name)) continue;
    const amount = col.amount >= 0 ? parseAmount(r[col.amount]) : (r.slice(col.name + 1).map(parseAmount).find((v) => v !== null) ?? null);
    if (amount === null) {
      skipped.push(name);
      continue;
    }
    const kindCell = col.kind >= 0 ? r[col.kind] : r.find((c) => KIND_WORD.test(c));
    const kind = kindOf(kindCell, name);
    const key = normName(name);
    const prev = byName.get(key);
    if (prev) {
      prev.amount = Math.round((prev.amount + amount) * 100) / 100;
      continue;
    }
    const it = { name, amount, kind };
    byName.set(key, it);
    items.push(it);
  }
  return { items, skipped, header: hi >= 0 };
}

const PALETTE = [
  '#ef4444', '#f97316', '#f59e0b', '#eab308', '#84cc16', '#22c55e', '#10b981', '#14b8a6', '#06b6d4', '#0ea5e9',
  '#3b82f6', '#6366f1', '#8b5cf6', '#a855f7', '#d946ef', '#ec4899', '#f43f5e',
];

const EMOJI_RULES = [
  [/grocer/, '🛒'],
  [/\b(trip|trips|holiday|vacation|flight)/, '✈️'],
  [/(travel|commute|metro|\bbus\b|train|\bcab|taxi|\bauto\b|rapido|uber|\bola\b|fuel|petrol)/, '🚇'],
  [/\b(trad|stock|invest|crypto|shares?)/, '📈'],
  [/\b(sim|recharge|phone|mobile)\b/, '📱'],
  [/(youtube|netflix|prime|hotstar|stream|\btv\b)/, '📺'],
  [/(spotify|music)/, '🎵'],
  [/(wi-?fi|internet|broadband)/, '📶'],
  [/(credit card|card bill|\bloan|\bemi\b)/, '💳'],
  [/(food|eat|restaurant|dining|snack|coffee|lunch|dinner)/, '🍽️'],
  [/(shop|cloth)/, '🛍️'],
  [/(cash|family|friend|gift)/, '🤝'],
  [/\b(rent|house|home)\b/, '🏠'],
  [/(bill|electric|utilit|water)/, '💡'],
  [/(health|medic|doctor|pharma)/, '💊'],
  [/(gym|fitness|sport)/, '🏋️'],
  [/(book|course|educat|study|class)/, '📚'],
  [/subscri/, '🔁'],
  [/(anything|other|misc)/, '📦'],
];

function emojiFor(name, kind) {
  const n = name.toLowerCase();
  for (const [re, em] of EMOJI_RULES) if (re.test(n)) return em;
  return kind === 'fixed' ? '🧾' : '💸';
}

function slug(name, taken) {
  const base = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'item';
  if (!taken.has(base)) return base;
  for (let i = 2; i < 999; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
  return `${base}-${Date.now().toString(36)}`;
}

/** Limits from monthly totals: day / week / month from everyday spending, the monthly total = fixed + everyday. */
export function limitsFromTotals({ fixed = 0, everyday = 0 } = {}) {
  return {
    dailySpend: everyday > 0 ? Math.round((everyday * 12) / 365) : 0,
    weeklySpend: everyday > 0 ? Math.round((everyday * 12) / 52) : 0,
    monthlySpend: everyday > 0 ? Math.round(everyday) : 0,
    monthlyBudget: fixed + everyday > 0 ? Math.round(fixed + everyday) : 0,
  };
}

/** Monthly totals of the category budgets: → { fixed, everyday, fixedCount, everydayCount }. */
export function categoryTotals(categories) {
  let fixed = 0, everyday = 0, fixedCount = 0, everydayCount = 0;
  for (const c of Array.isArray(categories) ? categories : []) {
    if (!c) continue;
    if (c.kind === 'fixed') {
      fixed += pos(c.budget);
      fixedCount++;
    } else if (pos(c.budget) > 0) {
      everyday += pos(c.budget);
      everydayCount++;
    }
  }
  return { fixed: round2(fixed), everyday: round2(everyday), fixedCount, everydayCount };
}

/**
 * Turn parsed budget items into new expense categories and limits.
 * - A row whose name matches a category (case and "&"/"and" ignored) updates that category (id, emoji and
 *   colour stay, so past entries stay attached). "Anything else" / "Other" updates the fallback "Other".
 * - Other rows become new categories. Savings rows become no category: their total is the savings goal.
 * - tidy → categories that aren't in the table and were never used (`usedIds`) are removed. Used ones stay.
 * → { categories, changes:{added, updated, removed, kept}, totals:{fixed, everyday, savings}, targets, savings }
 */
export function planBudget(parsed, { categories = [], usedIds = new Set(), tidy = true } = {}) {
  const items = (parsed && Array.isArray(parsed.items) ? parsed.items : []).filter((i) => i && i.name);
  const cats = (Array.isArray(categories) ? categories : []).filter(Boolean);
  const totals = { fixed: 0, everyday: 0, savings: 0 };
  for (const it of items) totals[it.kind === 'fixed' ? 'fixed' : it.kind === 'savings' ? 'savings' : 'everyday'] += n0(it.amount);
  for (const k of Object.keys(totals)) totals[k] = round2(totals[k]);

  const byName = new Map(cats.map((c) => [normName(c.name), c]));
  const other = cats.find((c) => c.id === 'other') || null;
  const taken = new Set(cats.map((c) => c.id));
  const usedColors = new Set(cats.map((c) => String(c.color || '').toLowerCase()));
  const claimed = new Set();
  const changes = { added: [], updated: [], removed: [], kept: [] };
  const fromSheet = [];
  let otherNext = null;
  let colorTurn = 0;
  const nextColor = () => {
    const free = PALETTE.find((c) => !usedColors.has(c));
    const c = free || PALETTE[colorTurn++ % PALETTE.length];
    usedColors.add(c);
    return c;
  };

  for (const it of items) {
    if (it.kind === 'savings') continue;
    let c = byName.get(normName(it.name)) || null;
    if (!c && other && OTHER_NAME.test(it.name)) c = other;
    if (c && claimed.has(c.id)) c = null;
    if (c) {
      claimed.add(c.id);
      const next = { ...c, name: it.name, budget: it.amount, kind: it.kind };
      changes.updated.push({ from: c, to: next });
      if (c.id === 'other') otherNext = next;
      else fromSheet.push(next);
    } else {
      const id = slug(it.name, taken);
      taken.add(id);
      const next = { id, name: it.name, emoji: emojiFor(it.name, it.kind), color: nextColor(), budget: it.amount, kind: it.kind };
      changes.added.push(next);
      fromSheet.push(next);
    }
  }

  const keptList = [];
  for (const c of cats) {
    if (claimed.has(c.id)) continue;
    if (c.id === 'other') {
      otherNext = c;
      continue;
    }
    if (!tidy) {
      keptList.push(c);
    } else if (usedIds.has(c.id)) {
      keptList.push(c);
      changes.kept.push(c);
    } else changes.removed.push(c);
  }
  const list = [...fromSheet, ...keptList, ...(otherNext ? [otherNext] : [])];
  return { categories: list, changes, totals, targets: limitsFromTotals(totals), savings: totals.savings };
}

// ------------------------------------------------------------------------------------------ links

/** Text → URL-safe base64 (for #/settings/budget?import=…). */
export function encodeBudgetText(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** URL-safe base64 → text ('' when it isn't valid). */
export function decodeBudgetText(code) {
  try {
    const b64 = String(code ?? '').replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    return new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)));
  } catch {
    return '';
  }
}
