#!/usr/bin/env python3
"""Walk mode tests: step detector on synthetic accelerometer signals + the Walk sheet end to end.

    <venv python> tools/walk_test.py
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from smoke import app_session, goto_route  # noqa: E402

FAILS = []


def check(ok, label):
    print(("  ok   " if ok else "  FAIL ") + label)
    if not ok:
        FAILS.append(label)


SIGNALS = r"""
async () => {
  const { createStepDetector } = await import(new URL('js/modules/walk.js', location.href).href);
  // seeded PRNG so runs are repeatable
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-9)) * Math.cos(2 * Math.PI * rnd());
  // walking-like waveform: main bump per step + a smaller second bump, jittered cadence, noise; split over axes
  function run({ secs, hz = 60, segments, noise = 0.25, sens = 'normal' }) {
    const d = createStepDetector({ sensitivity: sens });
    let t = 0, phase = 0, truth = 0, lastWhole = 0;
    const dt = 1000 / hz;
    for (const seg of segments) {
      const end = t + seg.secs * 1000;
      let f = seg.f || 0;
      while (t < end) {
        if (seg.f) {
          f = seg.f * (1 + 0.04 * gauss() * 0.3);
          phase += (2 * Math.PI * f * dt) / 1000;
          const whole = Math.floor(phase / (2 * Math.PI));
          if (whole > lastWhole) { truth += whole - lastWhole; lastWhole = whole; }
        }
        let a = 0;
        if (seg.f) a = seg.amp * (Math.max(0, Math.sin(phase)) * 1.6 - 0.5) + seg.amp * 0.35 * Math.sin(2 * phase + 0.7);
        if (seg.spikes && rnd() < seg.spikes / hz) a += (rnd() * 2 - 1) * seg.spikeAmp;
        const m = 9.81 + a + gauss() * noise;
        // tilt the vector a little so all three axes move
        d.push(m * 0.2 + gauss() * 0.02, m * 0.3, m * 0.93, t);
        t += dt * (1 + 0.15 * (rnd() - 0.5)); // uneven event timing like real phones
      }
      lastWhole = Math.floor(phase / (2 * Math.PI));
    }
    return { counted: d.count, truth };
  }
  return {
    hand: run({ segments: [{ secs: 60, f: 1.8, amp: 1.6 }] }),
    pocket: run({ segments: [{ secs: 60, f: 1.9, amp: 4.5 }] }),
    slow: run({ segments: [{ secs: 60, f: 1.3, amp: 1.3 }] }),
    run: run({ segments: [{ secs: 60, f: 2.8, amp: 9 }] }),
    stopgo: run({ segments: [{ secs: 15, f: 1.8, amp: 2 }, { secs: 6 }, { secs: 15, f: 1.8, amp: 2 }] }),
    idle: run({ segments: [{ secs: 60 }], noise: 0.2 }),
    fidget: run({ segments: [{ secs: 60, spikes: 0.5, spikeAmp: 6 }], noise: 0.25 }),
    handToPocketAndBack: run({ segments: [{ secs: 20, f: 1.8, amp: 5 }, { secs: 20, f: 1.8, amp: 1.4 }] }),
    slow30: run({ segments: [{ secs: 30, f: 1.3, amp: 1.3 }], hz: 30 }),
  };
}
"""

MOTION = r"""
async ({ secs, f, amp }) => {
  const t0 = performance.now();
  await new Promise((done) => {
    const id = setInterval(() => {
      const t = (performance.now() - t0) / 1000;
      if (t > secs) { clearInterval(id); return done(); }
      const p = 2 * Math.PI * f * t;
      const m = 9.81 + amp * (Math.max(0, Math.sin(p)) * 1.6 - 0.5) + (Math.random() - 0.5) * 0.3;
      window.dispatchEvent(new DeviceMotionEvent('devicemotion', { accelerationIncludingGravity: { x: 0.5, y: m * 0.4, z: m * 0.9 }, interval: 16 }));
    }, 16);
  });
}
"""


def main():
    print("1. step detector on synthetic signals")
    with app_session(port=8331, onboarded=True) as s:
        r = s.page.evaluate(SIGNALS)
        for name, v in r.items():
            print(f"     {name:22s} counted {v['counted']:4d}   true {v['truth']:4d}")
        for name in ("hand", "pocket", "slow", "run", "stopgo", "handToPocketAndBack", "slow30"):
            c, t = r[name]["counted"], r[name]["truth"]
            check(abs(c - t) <= max(3, 0.05 * t), f"{name}: within 5% of true steps ({c} vs {t})")
        check(r["idle"]["counted"] == 0, "idle phone counts no steps")
        check(r["fidget"]["counted"] <= 3, f"random bumps barely count ({r['fidget']['counted']})")

    print("2. Walk sheet end to end (phone viewport)")
    with app_session(port=8332, mobile=True, sample=True) as s:
        page = s.page
        today = page.evaluate("() => new Date().toLocaleDateString('en-CA')")
        before = page.evaluate("async (d) => (await window.daybook.db.getDay(d)).steps || 0", today)
        walks_before = page.evaluate("async (d) => (await window.daybook.db.byDate('workouts', d)).length", today)
        goto_route(page, "#/training")
        btn = page.locator("button.tr-walk-btn")
        check(btn.count() == 1, "Walk mode button shows on a touch device")
        btn.click()
        page.wait_for_selector(".walk-sheet .walk-steps")
        check(page.locator(".walk-sheet .walk-steps").inner_text().strip() == "0", "sheet opens at 0 steps")
        page.locator(".walk-sheet").get_by_role("button", name="Start walk", exact=True).click()
        page.evaluate(MOTION, {"secs": 8, "f": 1.8, "amp": 2.5})
        n = int(page.locator(".walk-sheet .walk-steps").inner_text().replace(",", ""))
        check(11 <= n <= 16, f"~14 steps counted from 8 s of motion events ({n})")
        check("Counting" in page.locator(".walk-sheet .walk-status").inner_text(), "status says counting")
        saved = page.evaluate("() => JSON.parse(localStorage.getItem('daybook.walk.session') || 'null')")
        check(bool(saved) and saved["steps"] == n, "unfinished walk mirrored to localStorage")
        page.locator(".walk-sheet").get_by_role("button", name="Pause", exact=True).click()
        page.evaluate(MOTION, {"secs": 2, "f": 1.8, "amp": 2.5})
        n2 = int(page.locator(".walk-sheet .walk-steps").inner_text().replace(",", ""))
        check(n2 == n, "no steps counted while paused")
        page.screenshot(path="out/walk-sheet.png")
        page.locator(".walk-sheet").get_by_role("button", name="Finish", exact=True).click()
        page.wait_for_timeout(600)
        check(page.locator(".walk-sheet").count() == 0, "sheet closes on Finish")
        after = page.evaluate("async (d) => (await window.daybook.db.getDay(d)).steps || 0", today)
        check(after == before + n, f"day steps went {before} -> {after} (+{n})")
        ws = page.evaluate("async (d) => (await window.daybook.db.byDate('workouts', d))", today)
        walk = [w for w in ws if w.get("steps")]
        check(len(ws) == walks_before + 1 and walk and walk[-1]["type"] == "walk" and walk[-1]["steps"] == n, "walk workout saved with steps")
        check(walk and walk[-1]["distance"] > 0 and walk[-1]["duration"] >= 1, "walk has distance and duration")
        check(page.evaluate("() => localStorage.getItem('daybook.walk.session')") is None, "session cleared after save")
        page.wait_for_timeout(400)
        check(page.locator(".tr-workout", has_text="steps").count() >= 1, "walk shows with its steps in the day list")
        page.screenshot(path="out/walk-saved.png", full_page=False)

        # restore after reload
        page.evaluate("(d) => localStorage.setItem('daybook.walk.session', JSON.stringify({ date: d, time: '07:10', startedAt: Date.now(), steps: 321, activeMs: 200000 }))", today)
        page.reload()
        page.wait_for_function("window.__daybookReady === true")
        goto_route(page, "#/training")
        check(page.locator(".toast", has_text="Unfinished walk").count() == 1, "reload offers the unfinished walk")
        page.locator(".toast button", has_text="Open").click()
        page.wait_for_selector(".walk-sheet .walk-steps")
        check(page.locator(".walk-sheet .walk-steps").inner_text().strip() == "321", "unfinished walk restored")
        page.locator(".walk-sheet .sheet-close").click()
        page.wait_for_selector(".sheet-confirm")
        page.locator(".sheet-confirm").get_by_role("button", name="Discard").click()
        page.wait_for_timeout(400)
        check(page.evaluate("() => localStorage.getItem('daybook.walk.session')") is None, "discard clears it")

        # Today quick action
        goto_route(page, "#/today")
        check(page.get_by_role("button", name="Walk").count() >= 1, "Walk quick action on Today (touch)")
        errs = s.errors()
        check(not errs, "no console/page errors" + ("" if not errs else f": {errs[:3]}"))

    print("3. desktop: no walk button")
    with app_session(port=8333, sample=True) as s:
        goto_route(s.page, "#/training")
        check(s.page.locator("button.tr-walk-btn").count() == 0, "Walk mode hidden without a touch screen")

    print("\nPASS" if not FAILS else f"\nFAILED: {len(FAILS)}")
    sys.exit(1 if FAILS else 0)


if __name__ == "__main__":
    main()
