#!/usr/bin/env python3
"""Meal editor AI-estimate test against tools/mock_supabase.py (canned estimate, no real AI call).

    python tools/ai_test.py
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from serve import serve_in_thread  # noqa: E402
from smoke import _launch, wait_ready, goto_route  # noqa: E402
import mock_supabase  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

APP_PORT, MOCK_PORT = 8321, 54339
OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "out")
fails = []


def check(name, cond, detail=""):
    print(("  ok   " if cond else "  FAIL ") + name + (f"  ({detail})" if detail and not cond else ""))
    if not cond:
        fails.append(name)


def main():
    srv = serve_in_thread(APP_PORT)
    mock = mock_supabase.start(MOCK_PORT)
    errors = []
    try:
        with sync_playwright() as pw:
            b = _launch(pw)
            ctx = b.new_context(service_workers="block", viewport={"width": 420, "height": 900}, is_mobile=True, has_touch=True)
            p = ctx.new_page()
            p.on("pageerror", lambda e: errors.append(f"PAGE ERROR {e}"))
            p.on("console", lambda m: m.type == "error" and "WebSocket" not in m.text and not m.text.startswith("Failed to load")
                 and errors.append(f"console.error {m.text}"))
            p.goto(f"http://127.0.0.1:{APP_PORT}/index.html")
            wait_ready(p)
            p.evaluate(f"() => localStorage.setItem('daybookdev.syncUrl', 'http://127.0.0.1:{MOCK_PORT}')")
            p.reload()
            wait_ready(p)
            p.evaluate("async () => { await window.daybook.updateSettings({ onboarded: true, name: 'Ravi' }); }")

            print("1. Signed out: button explains sign-in, no auto call")
            goto_route(p, "#/food")
            p.evaluate("() => { window.daybook.getModule('food').openEditor(); }")
            p.wait_for_selector("[data-testid=food-portion]")
            p.fill(".food-sheet input[list]", "Dal rice")
            p.wait_for_timeout(1800)
            check("no auto call while signed out", len(mock_supabase.STATE.ai_calls) == 0)
            p.click("[data-testid=food-ai]")
            p.wait_for_timeout(300)
            check("sign-in hint shown", "Sign in" in p.inner_text(".food-ai-status"))
            p.keyboard.press("Escape")
            p.wait_for_timeout(300)
            if p.locator("text=Discard").count():
                p.locator("button:has-text('Discard')").last.click()
                p.wait_for_timeout(300)

            print("2. Signed in: typing a meal + portion auto-fills everything")
            p.evaluate("async () => { await window.daybook.sync.signUp('me@test.dev', 'secret123'); await window.daybook.sync.syncNow(); }")
            p.evaluate("() => { window.daybook.getModule('food').openEditor(); }")
            p.wait_for_selector("[data-testid=food-portion]")
            p.fill(".food-sheet input[list]", "Dal with 2 roti")
            p.fill("[data-testid=food-portion]", "2 rotis + 1 bowl dal")
            p.wait_for_function("document.querySelector('.food-ai-status')?.textContent.includes('AI estimate')", timeout=8000)
            vals = p.evaluate("() => [...document.querySelectorAll('.food-macro-grid input')].map(i => i.value)")
            check("calories/protein/carbs/fat/sugar filled", vals == ["455", "18", "62", "14", "9"], vals)
            check("one call after typing settles (debounced)", len(mock_supabase.STATE.ai_calls) == 1, len(mock_supabase.STATE.ai_calls))
            sent = mock_supabase.STATE.ai_calls[-1]
            check("title + portion sent", sent.get("title") == "Dal with 2 roti" and sent.get("portion") == "2 rotis + 1 bowl dal", sent)
            check("quality chosen", p.evaluate("() => !!document.querySelector('.food-quality-chips [aria-pressed=true], .food-quality-chips [aria-checked=true], .food-quality-chips .is-selected')"))
            p.screenshot(path=os.path.join(os.path.dirname(__file__), "..", "out", "food-ai.png"))

            print("3. Your own numbers are never overwritten automatically")
            p.fill(".food-macro-grid input >> nth=0", "500")
            p.fill("[data-testid=food-portion]", "3 rotis + 1 bowl dal")
            p.wait_for_timeout(1900)
            check("no auto call after manual edit", len(mock_supabase.STATE.ai_calls) == 1, len(mock_supabase.STATE.ai_calls))
            check("manual calories kept", p.input_value(".food-macro-grid input >> nth=0") == "500")
            p.click("[data-testid=food-ai]")
            p.wait_for_function("document.querySelectorAll('.food-macro-grid input')[0].value === '455'", timeout=8000)
            check("explicit button re-estimates everything", True)

            print("4. Save stores portion + AI note; sync uploads it")
            p.locator(".food-sheet button:has-text('Save'), .sheet button:has-text('Save')").last.click()
            p.wait_for_timeout(500)
            rec = p.evaluate("async () => (await window.daybook.db.all('food')).at(-1)")
            check("record saved with numbers", rec and rec["calories"] == 455 and rec["protein"] == 18, rec)
            check("portion + ai info saved", rec and rec.get("portion") == "3 rotis + 1 bowl dal" and rec.get("ai", {}).get("confidence") == "medium", rec)
            p.evaluate("async () => { await window.daybook.sync.syncNow(); }")
            up = [v for (u, s, k), v in mock_supabase.STATE.rows.items() if s == "food"]
            check("meal synced to cloud", any(v["data"].get("portion") == "3 rotis + 1 bowl dal" for v in up))

            print("5. Setting off → no auto estimate")
            p.evaluate("async () => { await window.daybook.updateSettings({ aiAutoEstimate: false }); }")
            n = len(mock_supabase.STATE.ai_calls)
            p.evaluate("() => { window.daybook.getModule('food').openEditor(); }")
            p.wait_for_selector("[data-testid=food-portion]")
            p.fill(".food-sheet input[list]", "Paneer wrap")
            p.wait_for_timeout(1900)
            check("auto estimate respects the setting", len(mock_supabase.STATE.ai_calls) == n)
            p.keyboard.press("Escape")
            p.wait_for_timeout(300)
            if p.locator("button:has-text('Discard')").count():
                p.locator("button:has-text('Discard')").last.click()
                p.wait_for_timeout(300)

            print("6. Photo only: snap a meal → AI fills name, portion, numbers")
            p.evaluate("async () => { await window.daybook.updateSettings({ aiAutoEstimate: true }); }")
            goto_route(p, "#/food")
            check("Snap meal button on the Food page", p.locator("[data-testid=food-snap]").count() == 1)
            n = len(mock_supabase.STATE.ai_calls)
            # a real image file through the same picker the button opens
            png = os.path.join(OUT_DIR, "meal-test.png")
            p.screenshot(path=png, clip={"x": 0, "y": 0, "width": 300, "height": 220})
            with p.expect_file_chooser() as fc:
                p.click("[data-testid=food-snap]")
            fc.value.set_files(png)
            p.wait_for_selector(".food-sheet [data-testid=food-portion]")
            p.wait_for_function("document.querySelector('.food-ai-status')?.textContent.includes('AI estimate')", timeout=8000)
            check("one AI call with the photo", len(mock_supabase.STATE.ai_calls) == n + 1 and bool((mock_supabase.STATE.ai_calls[-1] or {}).get("image", {}).get("data")))
            check("title empty in the request", (mock_supabase.STATE.ai_calls[-1] or {}).get("title") == "")
            check("meal name filled by AI", p.input_value(".food-sheet input[list]") == "Dal rice with roti", p.input_value(".food-sheet input[list]"))
            check("portion filled by AI", "rotis" in p.input_value("[data-testid=food-portion]"))
            vals = p.evaluate("() => [...document.querySelectorAll('.food-macro-grid input')].map(i => i.value)")
            check("numbers filled", vals == ["455", "18", "62", "14", "9"], vals)
            p.wait_for_timeout(1600)
            check("no second call after filling", len(mock_supabase.STATE.ai_calls) == n + 1, len(mock_supabase.STATE.ai_calls))
            p.screenshot(path=os.path.join(OUT_DIR, "food-snap.png"))
            p.locator(".food-sheet button:has-text('Save'), .sheet button:has-text('Save')").last.click()
            p.wait_for_timeout(500)
            rec = p.evaluate("async () => (await window.daybook.db.all('food')).at(-1)")
            check("photo meal saved with everything", rec and rec["title"] == "Dal rice with roti" and rec["calories"] == 455 and rec.get("sugar") == 9 and bool(rec.get("photoId")), rec)
            ctx.close()
            b.close()
    finally:
        srv.shutdown()
        mock.shutdown()
    for e in errors:
        print("  " + e)
    print(f"\n{len(fails)} failed checks, {len(errors)} page errors")
    sys.exit(1 if fails or errors else 0)


if __name__ == "__main__":
    main()
