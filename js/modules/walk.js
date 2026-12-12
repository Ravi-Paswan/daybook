// js/modules/walk.js — Walk mode: a live step counter that reads the phone's accelerometer (DeviceMotion).
//
// Browsers only deliver motion events while the page is visible, so steps are counted while Daybook is open on
// screen. The sheet keeps the screen awake (Wake Lock API) and pauses its clock when the page is hidden.
// Finishing saves a 'walk' workout (with `steps`) for today and adds the steps to today's `days.steps`.
// The unfinished session is mirrored to localStorage so a reload or a killed tab never loses it.
//
// Step detection (createStepDetector, pure and testable):
//   magnitude of acceleration incl. gravity → low-pass (τ 50 ms) → minus a slow baseline (τ 0.8 s)
//   → peak detection with an adaptive threshold (max(min, ½ × decaying average peak height))
//   → at least 250 ms between steps → a run only counts once 4 steps arrive in a steady rhythm
//     (longest gap ≤ 2.2 × shortest), so a shake, a bump or picking the phone up isn't counted.
//   A gap of more than 2 s ends the run; the next run has to confirm itself again.

import { db } from '../core/db.js';
import { getSettings } from '../core/settings.js';
import { todayKey, nowTime, addDays } from '../core/dates.js';
import { fmtNumber, fmtDistance } from '../core/format.js';
import { h, icon, openSheet, field, input, segmented, toast, confirmDialog, progressBar } from '../core/ui.js';

const COLOR = '--training';
const SESSION_KEY = 'daybook.walk.session';
const PREFS_KEY = 'daybook.walk.prefs';
const MIN_AMP = { high: 0.45, normal: 0.7, low: 1.1 }; // m/s², smallest bump that can be a step
const MIN_GAP = 250; // ms between steps (≈ 4 steps/s, faster than a sprint cadence)
const MAX_GAP = 2000; // ms; longer = the walk stopped
const CONFIRM = 4; // steps in rhythm before a run counts

// ──────────────────────────────────────────────────────────────────────────── detector

export function createStepDetector({ onStep, sensitivity = 'normal' } = {}) {
  let minAmp = MIN_AMP[sensitivity] || MIN_AMP.normal;
  let s = 0, b = 0, lastT = null;
  let inPeak = false, peakVal = 0, peakT = 0;
  let avgAmp = 0;
  let lastStepT = -Infinity;
  let pending = [];
  let walking = false;
  let count = 0;

  function candidate(t, amp) {
    const gap = t - lastStepT;
    if (gap < MIN_GAP) return;
    avgAmp = avgAmp ? avgAmp * 0.8 + Math.min(amp, avgAmp * 3) * 0.2 : amp;
    if (gap > MAX_GAP) {
      walking = false;
      pending = [];
    }
    lastStepT = t;
    if (walking) {
      count++;
      onStep && onStep(count, 1);
      return;
    }
    pending.push(t);
    while (pending.length >= CONFIRM) {
      const gaps = pending.slice(1).map((v, i) => v - pending[i]);
      if (Math.max(...gaps) <= 2.2 * Math.min(...gaps)) {
        walking = true;
        count += pending.length;
        const n = pending.length;
        pending = [];
        onStep && onStep(count, n);
        break;
      }
      pending.shift();
    }
  }

  return {
    push(x, y, z, t) {
      const m = Math.hypot(x, y, z);
      if (!Number.isFinite(m) || !Number.isFinite(t)) return;
      if (lastT === null) {
        s = b = m;
        lastT = t;
        return;
      }
      const dt = (t - lastT) / 1000;
      if (dt <= 0) return;
      lastT = t;
      if (dt > 0.5) {
        // sensor gap (page was hidden, tab throttled): restart the filters, end the run
        s = b = m;
        inPeak = false;
        pending = [];
        walking = false;
        return;
      }
      s += (m - s) * (dt / (0.05 + dt));
      b += (s - b) * (dt / (0.8 + dt));
      avgAmp *= Math.exp(-dt / 4);
      const d = s - b;
      const thr = Math.max(minAmp, avgAmp * 0.5);
      if (!inPeak) {
        if (d > thr) {
          inPeak = true;
          peakVal = d;
          peakT = t;
        }
      } else {
        if (d > peakVal) {
          peakVal = d;
          peakT = t;
        }
        if (d < 0) {
          inPeak = false;
          candidate(peakT, peakVal);
        }
      }
    },
    setSensitivity(v) {
      minAmp = MIN_AMP[v] || MIN_AMP.normal;
    },
    reset() {
      lastT = null;
      inPeak = false;
      pending = [];
      walking = false;
      avgAmp = 0;
      lastStepT = -Infinity;
    },
    get count() {
      return count;
    },
    set count(v) {
      count = v;
    },
  };
}

// ──────────────────────────────────────────────────────────────────────────── helpers

/** True on devices that are likely to have a motion sensor (phones / tablets). */
export function motionLikely() {
  return typeof window !== 'undefined' && 'DeviceMotionEvent' in window && !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
}

const readJSON = (k, fb) => {
  try {
    const v = JSON.parse(localStorage.getItem(k));
    return v && typeof v === 'object' ? v : fb;
  } catch {
    return fb;
  }
};
const writeJSON = (k, v) => {
  try {
    if (v === null) localStorage.removeItem(k);
    else localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* storage full / private mode: the walk still works, it just isn't mirrored */
  }
};

export function unfinishedWalk() {
  const s = readJSON(SESSION_KEY, null);
  return s && s.steps > 0 ? s : null;
}

function prefs() {
  const p = readJSON(PREFS_KEY, {});
  return { stride: Number(p.stride) > 20 && Number(p.stride) < 200 ? Number(p.stride) : 75, sensitivity: MIN_AMP[p.sensitivity] ? p.sensitivity : 'normal' };
}

const distUnit = () => (getSettings().units && getSettings().units.distance) || 'km';
const weightUnit = () => (getSettings().units && getSettings().units.weight) || 'kg';

function distanceFor(steps, strideCm) {
  const km = (steps * strideCm) / 100000;
  const v = distUnit() === 'mi' ? km / 1.609344 : km;
  return Math.round(v * 100) / 100;
}

async function latestWeightKg() {
  const today = todayKey();
  const days = await db.getDays(addDays(today, -120), today);
  const keys = Object.keys(days).sort();
  for (let i = keys.length - 1; i >= 0; i--) {
    const w = days[keys[i]] && days[keys[i]].weight;
    if (typeof w === 'number' && w > 0) return weightUnit() === 'lb' ? w * 0.45359237 : w;
  }
  return null;
}

// ≈ 0.5 kcal per kg of body weight per 1,000 steps (≈ 35 kcal / 1,000 steps at 70 kg)
const kcalFor = (steps, kg) => Math.round(steps * (kg || 70) * 0.0005);

const clock = (ms) => {
  const t = Math.floor(ms / 1000);
  const hh = Math.floor(t / 3600);
  const mm = Math.floor((t % 3600) / 60);
  const ss = t % 60;
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${mm}:${String(ss).padStart(2, '0')}`;
};

// ──────────────────────────────────────────────────────────────────────────── sheet

let openApi = null;

export function openWalk() {
  if (openApi) return openApi;
  const p = prefs();
  const restored = unfinishedWalk();
  const today = todayKey();

  let status = 'ready'; // ready | running | paused | nosensor | denied
  let steps = restored && restored.date === today ? restored.steps : 0;
  let activeMs = restored && restored.date === today ? restored.activeMs || 0 : 0;
  let startedTime = (restored && restored.date === today && restored.time) || null;
  let startedAt = (restored && restored.date === today && restored.startedAt) || null;
  let runSince = 0; // performance.now() when the clock last started
  let sawSensor = false;
  let sensorTimer = 0;
  let tickTimer = 0;
  let wakeLock = null;
  let hiddenAt = 0;
  let saved = false;
  let baseSteps = 0;
  let weightKg = null;
  if (restored && restored.date !== today) writeJSON(SESSION_KEY, null);

  const detector = createStepDetector({
    sensitivity: p.sensitivity,
    onStep: (count) => {
      steps = count;
      paint();
      persist();
    },
  });
  detector.count = steps;

  // ---- view
  const statusEl = h('div.walk-status', { 'aria-live': 'polite' });
  const stepsEl = h('div.walk-steps.num');
  const timeEl = h('span.num');
  const distEl = h('span.num');
  const cadEl = h('span.num');
  const kcalEl = h('span.num');
  const goalBar = progressBar(0, { accent: COLOR, height: 8, label: 'Today’s steps toward your goal' });
  const goalText = h('p.walk-goal-text.num');
  const note = h('p.walk-note', { hidden: true });
  const stat = (label, valEl) => h('div.walk-stat', valEl, h('span.walk-stat-l', label));

  const strideIn = input({ type: 'number', inputmode: 'numeric', min: '30', max: '150', step: '1', value: String(p.stride) });
  const sens = segmented(
    [
      { value: 'low', label: 'Low' },
      { value: 'normal', label: 'Normal' },
      { value: 'high', label: 'High' },
    ],
    p.sensitivity,
    (v) => {
      p.sensitivity = v;
      detector.setSensitivity(v);
      writeJSON(PREFS_KEY, p);
    },
    { size: 'sm', block: true, ariaLabel: 'Step sensitivity' }
  );
  strideIn.addEventListener('input', () => {
    const v = Number(strideIn.value);
    if (v >= 30 && v <= 150) {
      p.stride = Math.round(v);
      writeJSON(PREFS_KEY, p);
      paint();
    }
  });

  const content = h(
    'div.walk',
    statusEl,
    h('div.walk-hero', stepsEl, h('span.walk-steps-l', 'steps')),
    h('div.walk-stats', stat('time', timeEl), stat(distUnit(), distEl), stat('steps/min', cadEl), stat('kcal est.', kcalEl)),
    h('div.walk-goal', goalBar, goalText),
    note,
    h(
      'details.walk-settings',
      h('summary', icon('sliders', { size: 16 }), 'Stride & sensitivity'),
      h(
        'div.walk-settings-body',
        field('Stride length', h('div.input-affix', strideIn, h('span.affix', 'cm')), { hint: 'About 40% of your height. Used for distance.' }),
        field('Sensitivity', sens, { hint: 'Missing steps? Try High. Counting extra? Try Low.' })
      )
    ),
    h('p.walk-tip', icon('info', { size: 14 }), 'Keep the phone in your pocket or in your hand. Steps are only counted while Daybook stays open on screen — the screen is kept awake for you.')
  );

  function elapsed() {
    return activeMs + (status === 'running' && runSince ? performance.now() - runSince : 0);
  }

  function paint() {
    const ms = elapsed();
    stepsEl.textContent = fmtNumber(steps);
    timeEl.textContent = clock(ms);
    distEl.textContent = fmtNumber(distanceFor(steps, p.stride), { decimals: 2 });
    const mins = ms / 60000;
    cadEl.textContent = mins >= 0.25 && steps ? fmtNumber(Math.round(steps / mins)) : '—';
    kcalEl.textContent = fmtNumber(kcalFor(steps, weightKg));
    const target = Number(getSettings().targets && getSettings().targets.steps) || 0;
    const total = baseSteps + steps;
    goalBar.hidden = !target;
    goalBar.update(target ? Math.min(1, total / target) : 0);
    goalText.textContent = target
      ? total >= target
        ? `${fmtNumber(total)} today · goal of ${fmtNumber(target)} reached`
        : `${fmtNumber(total)} of ${fmtNumber(target)} today · ${fmtNumber(target - total)} to go`
      : `${fmtNumber(total)} steps today`;
    const S = {
      ready: [steps ? 'Paused — tap Resume' : 'Ready when you are', ''],
      running: [sawSensor ? 'Counting your steps' : 'Waiting for the motion sensor…', 'is-live'],
      paused: ['Paused', ''],
      nosensor: ['No motion sensor found', 'is-warn'],
      denied: ['Motion access was blocked', 'is-warn'],
    }[status];
    statusEl.className = `walk-status ${S[1]}`;
    statusEl.replaceChildren(h('span.walk-dot'), h('span', S[0]));
    content.classList.toggle('is-running', status === 'running');
  }

  function persist() {
    if (saved) return;
    if (!steps) return writeJSON(SESSION_KEY, null);
    writeJSON(SESSION_KEY, { date: today, time: startedTime, startedAt, steps, activeMs: elapsed() });
  }

  function showNote(text, warn = false) {
    note.textContent = text;
    note.hidden = !text;
    note.classList.toggle('is-warn', warn);
  }

  function onMotion(e) {
    const a = e.accelerationIncludingGravity;
    if (!a || a.x === null || a.y === null || a.z === null) return;
    if (!sawSensor) {
      sawSensor = true;
      clearTimeout(sensorTimer);
      paint();
    }
    if (status === 'running') detector.push(a.x, a.y, a.z, e.timeStamp || performance.now());
  }

  async function lockScreen() {
    try {
      if ('wakeLock' in navigator && document.visibilityState === 'visible') {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => (wakeLock = null));
      }
    } catch {
      /* not supported or refused (battery saver): counting still works while the screen is on */
    }
  }
  function unlockScreen() {
    if (wakeLock) wakeLock.release().catch(() => {});
    wakeLock = null;
  }

  function onVisibility() {
    if (status !== 'running') return;
    if (document.visibilityState === 'hidden') {
      activeMs = elapsed();
      runSince = 0;
      hiddenAt = Date.now();
      detector.reset();
      persist();
    } else {
      runSince = performance.now();
      lockScreen();
      if (hiddenAt && Date.now() - hiddenAt > 3000) showNote('Counting paused while Daybook was in the background or the screen was off. Keep it open on screen to count every step.', true);
      hiddenAt = 0;
    }
  }

  async function start() {
    if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
      try {
        const r = await DeviceMotionEvent.requestPermission();
        if (r !== 'granted') {
          status = 'denied';
          showNote('Daybook needs motion access to count steps. Close Safari or the app completely, open Daybook again and tap Allow when asked.', true);
          setActions();
          paint();
          return;
        }
      } catch {
        /* older iOS without the prompt: just listen */
      }
    }
    if (!startedTime) {
      startedTime = nowTime();
      startedAt = Date.now();
    }
    status = 'running';
    runSince = performance.now();
    detector.reset();
    detector.count = steps;
    showNote('');
    window.addEventListener('devicemotion', onMotion);
    clearTimeout(sensorTimer);
    if (!sawSensor)
      sensorTimer = setTimeout(() => {
        if (sawSensor || status !== 'running') return;
        stopListening();
        status = 'nosensor';
        showNote('This device isn’t sending motion data. Walk mode needs a phone with an accelerometer, opened over https.', true);
        setActions();
        paint();
      }, 2500);
    lockScreen();
    clearInterval(tickTimer);
    tickTimer = setInterval(paint, 1000);
    setActions();
    paint();
  }

  function stopListening() {
    window.removeEventListener('devicemotion', onMotion);
    clearTimeout(sensorTimer);
    clearInterval(tickTimer);
    unlockScreen();
  }

  function pause() {
    activeMs = elapsed();
    runSince = 0;
    status = 'paused';
    stopListening();
    persist();
    setActions();
    paint();
  }

  async function finish() {
    if (status === 'running') pause();
    if (!steps) {
      toast('No steps counted yet.', { type: 'info' });
      return false;
    }
    const minutes = Math.max(1, Math.round(activeMs / 60000));
    const record = {
      date: today,
      time: startedTime || nowTime(),
      type: 'walk',
      title: 'Walk',
      duration: minutes,
      intensity: null,
      calories: kcalFor(steps, weightKg),
      distance: distanceFor(steps, p.stride),
      steps,
      exercises: [],
      feeling: null,
      notes: '',
    };
    await db.put('workouts', record);
    const day = await db.getDay(today);
    const prev = typeof day.steps === 'number' ? day.steps : 0;
    await db.patchDay(today, { steps: prev + steps });
    saved = true;
    writeJSON(SESSION_KEY, null);
    toast(`Walk saved · ${fmtNumber(steps)} steps · ${fmtDistance(record.distance)}`, { type: 'success' });
    return true;
  }

  function setActions() {
    const acts = [];
    if (status === 'running') {
      acts.push({ label: 'Pause', icon: 'pause', variant: 'secondary', onClick: () => (pause(), false) });
      acts.push({ label: 'Finish', icon: 'check', variant: 'primary', onClick: finish });
    } else if (status === 'nosensor' || status === 'denied') {
      if (steps) acts.push({ label: 'Save walk', icon: 'check', variant: 'primary', onClick: finish });
      acts.push({ label: 'Close', variant: 'secondary' });
    } else {
      acts.push({ label: steps ? 'Resume' : 'Start walk', icon: 'play', variant: steps ? 'secondary' : 'primary', onClick: () => (start(), false) });
      if (steps) acts.push({ label: 'Finish', icon: 'check', variant: 'primary', onClick: finish });
    }
    api.setActions(acts);
  }

  const api = openSheet({
    title: 'Walk',
    subtitle: 'Live step counter',
    icon: 'footprints',
    accent: COLOR,
    className: 'walk-sheet',
    content,
    actions: [],
    guard: async () => {
      if (saved || !steps) return true;
      const wasRunning = status === 'running';
      if (wasRunning) pause();
      const ok = await confirmDialog({
        title: 'Discard this walk?',
        message: `${fmtNumber(steps)} steps aren’t saved yet. Tap Finish to save them.`,
        confirmLabel: 'Discard',
        cancelLabel: 'Keep it',
      });
      if (ok) writeJSON(SESSION_KEY, null);
      else if (wasRunning) start();
      return ok;
    },
    onClose: () => {
      stopListening();
      document.removeEventListener('visibilitychange', onVisibility);
      openApi = null;
    },
  });
  openApi = api;
  document.addEventListener('visibilitychange', onVisibility);
  setActions();
  if (steps) showNote(`Restored your unfinished walk from ${restored.time ? `${restored.time}` : 'earlier'}. Resume, or tap Finish to save it.`);
  paint();
  Promise.all([db.getDay(today), latestWeightKg()]).then(([day, kg]) => {
    baseSteps = typeof day.steps === 'number' ? day.steps : 0;
    weightKg = kg;
    paint();
  });
  return api;
}
