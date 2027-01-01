#!/usr/bin/env python3
"""Budget reminders end to end: import a budget from a link and by pasting, the reminder after each expense,
the Today card and banner, the Expenses tiles, the Fixed cost switch and turning reminders off.

    <venv python> tools/budget_test.py
"""
import base64
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from smoke import app_session, goto_route  # noqa: E402

OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "out")
FAILS = []

# A made-up budget, as a spreadsheet copies it (tabs, shown values, summary rows above the table).
SHEET = "\n".join([
    "Monthly budget",
    "Salary\t₹50,000",
    "",
    "Item\tPlanned\tSpent\tLeft\tType\tNote",
    "Rent\t₹8,000\t\t₹8,000\tFixed\t",
    "Phone\t₹1,000\t\t₹1,000\tFixed\t",
    "Eating out\t₹3,000\t\t₹3,000\tEveryday\t",
    "Shopping\t₹0\t\t₹0\tEveryday\t",
    "Anything else\t₹650\t\t₹650\tEveryday\t",
    "Savings transfer\t₹20,000\t\t₹20,000\tSavings\t",
])
CODE = base64.urlsafe_b64encode(SHEET.encode("utf-8")).decode("ascii").rstrip("=")


def check(ok, label):
    print(("  ok   " if ok else "  FAIL ") + label)
    if not ok:
        FAILS.append(label)


def last_toast(page):
    page.wait_for_selector(".toast", timeout=5000)
    el = page.locator(".toast").last
    return el.inner_text().strip(), el.get_attribute("class") or ""


def clear_toasts(page):
    page.evaluate("() => document.querySelectorAll('.toast').forEach((t) => t.remove())")


def add_expense(page, amount, category):
    clear_toasts(page)
    page.evaluate("async () => { const m = window.daybook.getModule('expenses'); m.openEditor(null, { type: 'expense' }); }")
    page.wait_for_selector(".expenses-form input.input-lg")
    page.fill(".expenses-form input.input-lg", str(amount))
    page.locator(".expenses-form .chip", has_text=category).first.click()
    page.locator(".expenses-sheet").get_by_role("button", name="Save", exact=True).click()
    page.wait_for_selector(".expenses-form", state="detached")
    return last_toast(page)


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    print("1. import from a link, reminders while logging, Today and Expenses")
    with app_session(port=8351, onboarded=True, eval_js="await window.daybook.updateSettings({ currency: 'INR' });") as s:
        page = s.page
        today = page.evaluate("() => new Date().toLocaleDateString('en-CA')")
        goto_route(page, f"#/settings/budget?import={CODE}")
        page.wait_for_selector(".settings-budget-sheet .settings-budget-rows li", timeout=8000)
        sheet = page.locator(".settings-budget-sheet")
        rows = sheet.locator(".settings-budget-rows li")
        check(rows.count() == 5, f"preview lists the 5 spending rows ({rows.count()})")
        prev = sheet.locator(".settings-budget-preview").inner_text()
        check("₹12,650" in prev and "₹120" in prev and "₹842" in prev, "preview shows monthly ₹12,650, daily ₹120, weekly ₹842")
        check("₹20,000" in prev and "not counted" in prev, "savings shown as a goal, not spending")
        check("Removed, never used" in prev, "unused default categories will be removed")
        check("Salary" not in sheet.locator(".settings-budget-rows").inner_text(), "summary rows above the header are ignored")
        page.screenshot(path=os.path.join(OUT_DIR, "budget-import.png"))
        sheet.get_by_role("button", name="Use this budget", exact=True).click()
        page.wait_for_selector(".settings-budget-sheet", state="detached")
        st = page.evaluate("() => window.daybook.getSettings()")
        t = st["targets"]
        check((t["dailySpend"], t["weeklySpend"], t["monthlyBudget"]) == (120, 842, 12650), f"limits saved {t['dailySpend'], t['weeklySpend'], t['monthlyBudget']}")
        cats = {c["name"]: c for c in st["expenseCategories"]}
        check(cats.get("Rent", {}).get("kind") == "fixed" and cats.get("Phone", {}).get("kind") == "fixed", "Rent and Phone are fixed costs")
        check(cats.get("Eating out", {}).get("budget") == 3000, "Eating out has its ₹3,000 budget")
        check(st["expenseCategories"][-1]["id"] == "other" and st["expenseCategories"][-1]["name"] == "Anything else", "'Anything else' became the fallback category")
        check(len(st["expenseCategories"]) == 5, f"unused categories tidied away ({len(st['expenseCategories'])})")
        check(st["budget"]["savings"] == 20000 and st["budget"]["importedAt"], "savings goal + import time saved")
        check("import=" not in page.evaluate("() => location.hash"), "the import code is removed from the address")
        sec = page.locator("#settings-budget")
        check(sec.locator("input[data-fk='b-dailySpend']").input_value().replace(",", "") == "120", "Budget section shows the daily limit")
        check("Rent, Phone" in sec.inner_text(), "Budget section lists the fixed costs")

        # Reminders while logging.
        goto_route(page, "#/expenses")
        text, cls = add_expense(page, 100, "Eating out")
        check("toast-warning" in cls and "Only ₹20 left today" in text, f"near the daily limit → warning: {text!r}")
        text, cls = add_expense(page, 50, "Anything else")
        check("toast-warning" in cls and "₹30 over today’s limit" in text, f"over the daily limit: {text!r}")
        text, cls = add_expense(page, 8000, "Rent")
        check("toast-success" in cls and "left this month" in text and "today" not in text, f"a fixed cost only talks about the month: {text!r}")
        page.wait_for_timeout(300)
        day = page.locator(".expenses-tile-day")
        check(day.count() == 1 and "is-over" in (day.get_attribute("class") or ""), "Today tile is red (over)")
        check("₹150" in day.inner_text() and "₹8,000 fixed not counted" in day.inner_text(), f"Today tile counts everyday spending only: {day.inner_text()!r}")
        wk = page.locator(".expenses-tile-week")
        check(wk.count() == 1 and "of ₹842" in wk.inner_text(), "This week tile shows the weekly limit")
        spent = page.locator(".expenses-tile-spent").inner_text()
        check("₹8,150" in spent and "left of ₹12,650" in spent, "Spent this month counts everything against the monthly budget")
        check(page.locator(".expenses-cat .expenses-fixed").count() >= 1, "fixed categories are tagged Fixed")
        page.screenshot(path=os.path.join(OUT_DIR, "budget-expenses.png"), full_page=True)

        # Today: card + banner.
        goto_route(page, "#/today")
        page.wait_for_selector(".today-budget", timeout=5000)
        card = page.locator(".today-budget")
        check("is-over" in (card.get_attribute("class") or ""), "Today's Budget card is red")
        check(card.locator(".today-budget-row").count() == 3, "card shows today, this week and this month")
        check("over today’s limit" in card.inner_text(), "card headline says over today's limit")
        check("leave out fixed costs" in card.inner_text(), "card explains fixed costs")
        banner = page.locator(".today-budget-banner")
        check(banner.count() == 1 and "₹30 over today’s limit" in banner.inner_text(), "warning banner at the top of Today")
        goal = page.evaluate("async () => (await window.daybook.db.all('goals')).find((g) => g.id === 'goal-spend') || null")
        page.screenshot(path=os.path.join(OUT_DIR, "budget-today.png"), full_page=True)
        banner.get_by_role("button", name="Not now").click()
        check(page.locator(".today-budget-banner").count() == 0, "Not now hides the banner")
        goto_route(page, "#/expenses")
        goto_route(page, "#/today")
        page.wait_for_selector(".today-budget")
        check(page.locator(".today-budget-banner").count() == 0, "…and it stays hidden today while nothing gets worse")

        # Category editor has the Fixed cost switch.
        goto_route(page, "#/settings/expenses")
        page.locator("#settings-expenses [data-fk='edit-phone']").click()
        sw = page.locator("[data-testid='cat-fixed']")
        check(sw.count() == 1 and sw.is_checked(), "Phone's editor shows Fixed cost switched on")
        page.locator(".settings-sheet").get_by_role("button", name="Cancel").click()

        # Reminders off → no card, no note.
        goto_route(page, "#/settings/budget")
        page.locator("#settings-budget .settings-budget-remind .switch-track").click()
        page.wait_for_timeout(300)
        check(page.evaluate("() => window.daybook.getSettings().budget.reminders") is False, "reminders switched off")
        text, cls = add_expense(page, 10, "Shopping")
        check("left" not in text and "over" not in text, f"no budget note when reminders are off: {text!r}")
        goto_route(page, "#/today")
        page.wait_for_timeout(500)
        check(page.locator(".today-budget").count() == 0, "no Budget card when reminders are off")
        check(goal is None, "no spending goal was created by the import")
        check(not s.page_errors, f"no page errors {s.page_errors[:2]}")

    print("2. paste a budget on a phone; the spending goal follows the daily limit")
    with app_session(port=8352, mobile=True, onboarded=True, eval_js="await window.daybook.updateSettings({ currency: 'INR', targets: { dailySpend: 500 } }); await window.daybook.db.put('goals', { id: 'goal-spend', title: 'Spend at most ₹500', kind: 'metric', metric: 'spend', comparator: 'lte', target: 500, icon: 'wallet', color: '--expenses', weekdays: null, active: true, order: 0 }); await window.daybook.db.put('expenses', { date: new Date().toLocaleDateString('en-CA'), type: 'expense', amount: 40, category: 'health' });") as s:
        page = s.page
        goto_route(page, "#/settings/budget")
        page.locator("#settings-budget [data-fk='b-import']").click()
        page.wait_for_selector(".settings-budget-sheet textarea")
        page.fill(".settings-budget-sheet textarea", "Rent\t8000\tFixed\nEating out\t3000\nGarbage row")
        page.wait_for_selector(".settings-budget-sheet .settings-budget-rows li")
        prev = page.locator(".settings-budget-preview").inner_text()
        check("Kept, because they have entries: Health" in prev, "a used category is kept")
        check("Skipped, no amount: Garbage row" in prev, "rows without an amount are skipped")
        page.screenshot(path=os.path.join(OUT_DIR, "budget-import-phone.png"))
        page.locator(".settings-budget-sheet").get_by_role("button", name="Use this budget", exact=True).click()
        page.wait_for_selector(".settings-budget-sheet", state="detached")
        st = page.evaluate("() => window.daybook.getSettings()")
        names = [c["name"] for c in st["expenseCategories"]]
        check(names == ["Rent", "Eating out", "Health", "Other"], f"categories after paste {names}")
        check(st["targets"]["dailySpend"] == 99 and st["targets"]["monthlyBudget"] == 11000, f"limits {st['targets']['dailySpend']}, {st['targets']['monthlyBudget']}")
        goal = page.evaluate("async () => await window.daybook.db.get('goals', 'goal-spend')")
        check(goal["metric"] == "budgetSpend" and goal["target"] == 99, f"spending goal follows the daily limit ({goal['metric']}, {goal['target']})")
        goto_route(page, "#/today")
        page.wait_for_selector(".today-budget")
        page.locator(".today-budget").scroll_into_view_if_needed()
        page.screenshot(path=os.path.join(OUT_DIR, "budget-today-phone.png"))
        check(not s.page_errors, f"no page errors {s.page_errors[:2]}")

    print()
    print(f"{len(FAILS)} failed checks" if FAILS else "all checks passed")
    sys.exit(1 if FAILS else 0)


if __name__ == "__main__":
    main()
