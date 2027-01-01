#!/usr/bin/env python3
"""Phone notifications end to end, without Supabase or a real push service.

1. Loads supabase/functions/budget-push/index.ts in headless Chrome (a tiny Deno stand-in) against a fake
   Supabase (REST tables + auth) and a fake push service, both served by this script.
2. Checks: subscribe / unsubscribe / test and their errors, the cron secret, the VAPID signature (verified with
   `cryptography`), the encrypted messages (decrypted with `http_ece` as a phone would), the morning note,
   alerts, quiet hours, the evening check, sending each once, expired devices removed, old log rows cleaned up.
3. Delivers a push to the app's real service worker (Chrome DevTools) and checks the notification it shows.

    <venv python> tools/push_test.py
Needs: playwright, cryptography, http_ece (pip install cryptography http_ece).
"""
import base64
import json
import os
import re
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qsl, urlsplit

import http_ece
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from smoke import _launch, app_session, wait_ready  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FN_PATH = os.path.join(ROOT, "supabase", "functions", "budget-push", "index.ts")
PORT = 8361
ORIGIN = f"http://127.0.0.1:{PORT}"
FAILS = []


def check(ok, label):
    print(("  ok   " if ok else "  FAIL ") + label)
    if not ok:
        FAILS.append(label)


def b64u(b):
    return base64.urlsafe_b64encode(b).decode("ascii").rstrip("=")


def unb64u(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def raw_pub(key):
    return key.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)


# A VAPID key pair just for this test (the real private key never leaves Supabase).
VAPID = ec.generate_private_key(ec.SECP256R1())
VAPID_PUB = b64u(raw_pub(VAPID))
VAPID_D = b64u(VAPID.private_numbers().private_value.to_bytes(32, "big"))


class Device:
    """A phone's push subscription: its own key pair and auth secret, like a browser makes."""

    def __init__(self, name):
        self.name = name
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.auth = os.urandom(16)

    def subscription(self):
        return {"endpoint": f"{ORIGIN}/push/{self.name}", "keys": {"p256dh": b64u(raw_pub(self.key)), "auth": b64u(self.auth)}}

    def decrypt(self, body):
        return json.loads(http_ece.decrypt(body, private_key=self.key, auth_secret=self.auth, version="aes128gcm").decode("utf-8"))


# ------------------------------------------------------------------------------------------ fake server

class State:
    lock = threading.Lock()
    tables = {"push_subscriptions": [], "push_log": [], "records": []}
    pushes = []  # (device name, headers, body bytes)
    push_status = {}  # device name → HTTP status the fake push service answers
    rest_auth = []  # (apikey, authorization) seen on REST calls
    users = {"Bearer good-u1": {"id": "u1", "email": "one@example.com"}, "Bearer good-u2": {"id": "u2", "email": "two@example.com"}}


CONTROL = {"select", "order", "on_conflict", "limit"}


def col_value(row, col):
    if "->>" in col:
        a, b = col.split("->>", 1)
        d = row.get(a)
        v = d.get(b) if isinstance(d, dict) else None
    else:
        v = row.get(col)
    if isinstance(v, bool):
        return "true" if v else "false"
    return None if v is None else str(v)


def matches(row, filters):
    for col, expr in filters:
        op, _, val = expr.partition(".")
        v = col_value(row, col)
        if op == "in":
            items = [x.strip().strip('"') for x in val.strip("()").split(",")]
            if v not in items:
                return False
            continue
        if v is None:
            return False
        ok = {"eq": v == val, "neq": v != val, "gte": v >= val, "lte": v <= val, "lt": v < val, "gt": v > val}.get(op)
        if ok is None:
            raise ValueError(f"unsupported filter {col}={expr}")
        if not ok:
            return False
    return True


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, status, body=None, ctype="application/json"):
        data = b"" if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode("utf-8"))
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def route(self, method):
        url = urlsplit(self.path)
        if method == "GET" and url.path == "/":
            return self.send(200, b"<!doctype html><title>push test</title>", "text/html")
        if method == "GET" and url.path == "/fn.js":
            src = open(FN_PATH, encoding="utf-8").read()
            src = re.sub(r'const VAPID_PUBLIC_KEY = "[^"]+";', f'const VAPID_PUBLIC_KEY = "{VAPID_PUB}";', src)
            return self.send(200, src.encode("utf-8"), "text/javascript")
        if url.path == "/auth/v1/user":
            user = State.users.get(self.headers.get("Authorization") or "")
            return self.send(200, user) if user else self.send(401, {"msg": "bad jwt"})
        if method == "POST" and url.path.startswith("/push/"):
            name = url.path[len("/push/"):]
            with State.lock:
                State.pushes.append((name, dict(self.headers), self.body()))
            return self.send(State.push_status.get(name, 201))
        if url.path.startswith("/rest/v1/"):
            return self.rest(method, url.path[len("/rest/v1/"):], url.query)
        return self.send(404, {"error": "not found"})

    def rest(self, method, table, query):
        State.rest_auth.append((self.headers.get("apikey"), self.headers.get("Authorization")))
        if table not in State.tables:
            return self.send(404, {"message": "no table"})
        pairs = parse_qsl(query, keep_blank_values=True)
        ctl = {k: v for k, v in pairs if k in CONTROL}
        filters = [(k, v) for k, v in pairs if k not in CONTROL]
        rows = State.tables[table]
        with State.lock:
            if method == "GET":
                out = [r for r in rows if matches(r, filters)]
                if "order" in ctl:
                    col, _, d = ctl["order"].partition(".")
                    out.sort(key=lambda r: str(r.get(col) or ""), reverse=(d == "desc"))
                if "select" in ctl and ctl["select"] != "*":
                    cols = ctl["select"].split(",")
                    out = [{c: r.get(c) for c in cols} for r in out]
                return self.send(200, out)
            if method == "DELETE":
                State.tables[table] = [r for r in rows if not matches(r, filters)]
                return self.send(204)
            if method == "POST":
                data = json.loads(self.body() or b"null")
                items = data if isinstance(data, list) else [data]
                keys = ctl.get("on_conflict", "").split(",") if ctl.get("on_conflict") else []
                prefer = self.headers.get("Prefer") or ""
                for it in items:
                    it = dict(it)
                    if table == "push_subscriptions":
                        it.setdefault("created_at", now_iso())
                    if table == "push_log":
                        it.setdefault("sent_at", now_iso())
                    same = [r for r in rows if keys and all(str(r.get(k)) == str(it.get(k)) for k in keys)]
                    if same:
                        if "merge-duplicates" in prefer:
                            created = same[0].get("created_at")
                            same[0].update(it)
                            if created:
                                same[0]["created_at"] = created
                        elif "ignore-duplicates" not in prefer:
                            return self.send(409, {"message": "duplicate key"})
                    else:
                        rows.append(it)
                return self.send(201)
        return self.send(405)

    def do_GET(self):
        self.route("GET")

    def do_POST(self):
        self.route("POST")

    def do_DELETE(self):
        self.route("DELETE")


# ----------------------------------------------------------------------------------------------- data

SETTINGS = {
    "currency": "INR", "weekStart": 1,
    "targets": {"dailySpend": 200, "weeklySpend": 1200, "monthlySpend": 5000, "monthlyBudget": 15000},
    "expenseCategories": [{"id": "rent", "name": "Rent", "kind": "fixed", "budget": 10000}, {"id": "food", "name": "Food", "budget": 5000}],
    "budget": {"reminders": True, "savings": 0, "push": {"morning": "09:00", "evening": "21:00", "alerts": True, "tz": "Asia/Kolkata"}},
}


def put_settings(uid, value):
    with State.lock:
        State.tables["records"] = [r for r in State.tables["records"] if not (r["user_id"] == uid and r["store"] == "meta")]
        State.tables["records"].append({"user_id": uid, "store": "meta", "key": "settings", "deleted": False, "data": {"key": "settings", "value": value}})


def add_expense(uid, date, amount, category, deleted=False):
    with State.lock:
        n = len(State.tables["records"])
        State.tables["records"].append({"user_id": uid, "store": "expenses", "key": f"e{n}", "deleted": deleted,
                                        "data": None if deleted else {"id": f"e{n}", "date": date, "type": "expense", "amount": amount, "category": category}})


def ist(date, hhmm):
    """A moment given in India time (UTC+5:30, no daylight saving) → ISO string in UTC."""
    d = datetime.strptime(f"{date} {hhmm}", "%Y-%m-%d %H:%M") - timedelta(hours=5, minutes=30)
    return d.strftime("%Y-%m-%dT%H:%M:00.000Z")


def verify_vapid(header, endpoint):
    m = re.fullmatch(r"vapid t=([^,]+), k=(\S+)", header or "")
    if not m:
        return False, "no vapid header"
    token, k = m.groups()
    h64, c64, s64 = token.split(".")
    sig = unb64u(s64)
    pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), unb64u(k))
    try:
        pub.verify(encode_dss_signature(int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:], "big")), f"{h64}.{c64}".encode(), ec.ECDSA(hashes.SHA256()))
    except Exception as e:  # noqa: BLE001
        return False, f"bad signature {e}"
    claims = json.loads(unb64u(c64))
    head = json.loads(unb64u(h64))
    ok = k == VAPID_PUB and head.get("alg") == "ES256" and claims.get("aud") == urlsplit(endpoint)._replace(path="", query="").geturl() \
        and claims.get("sub") == "https://day-book.dev" and claims.get("exp", 0) > time.time()
    return ok, claims


# ----------------------------------------------------------------------------------------------- tests

def main():
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    env = {
        "SUPABASE_URL": ORIGIN, "SUPABASE_SECRET_KEYS": json.dumps({"default": "sb_secret_test"}), "VAPID_PRIVATE_KEY": VAPID_D,
        "CRON_SECRET": "cron-test-secret", "PUSH_ALLOW_HOSTS": f"127.0.0.1:{PORT}", "ALLOWED_EMAILS": "",
    }
    phone, tablet, other = Device("phone"), Device("tablet"), Device("other")
    try:
        with sync_playwright() as pw:
            browser = _launch(pw)
            page = browser.new_page()
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(ORIGIN + "/")
            names = page.evaluate("""async (env) => {
                globalThis.__env = env;
                globalThis.Deno = { env: { get: (k) => globalThis.__env[k] }, serve: (h) => { globalThis.__served = h; } };
                const src = await (await fetch('/fn.js')).text();
                window.fn = await import(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
                return Object.keys(window.fn).sort();
            }""", env)
            check("handle" in names and page.evaluate("() => typeof globalThis.__served") == "function", f"function loads and registers its handler ({len(names)} exports)")

            def call(body, token=None, cron=None):
                headers = {"Content-Type": "application/json", "apikey": "sb_publishable_test"}
                if token:
                    headers["Authorization"] = f"Bearer {token}"
                if cron is not None:
                    headers["x-cron-secret"] = cron
                return page.evaluate("""async ([body, headers]) => {
                    const res = await fn.handle(new Request('https://example.supabase.co/functions/v1/budget-push', { method: 'POST', headers, body: JSON.stringify(body) }));
                    return { status: res.status, body: await res.json().catch(() => null) };
                }""", [body, headers])

            def run_at(iso):
                before = len(State.pushes)
                report = page.evaluate("async (iso) => fn.runAll(new Date(iso))", iso)
                return report, State.pushes[before:]

            print("1. encryption and signature")
            sub = phone.subscription()
            enc = page.evaluate("""async ([t, k, a]) => { const b = await fn.encryptPayload(t, k, a); return btoa(String.fromCharCode(...b)); }""",
                                ['{"title":"Hi ₹","body":"x"}', sub["keys"]["p256dh"], sub["keys"]["auth"]])
            check(phone.decrypt(base64.b64decode(enc)) == {"title": "Hi ₹", "body": "x"}, "a phone can decrypt what the function encrypts (RFC 8291)")
            hdr = page.evaluate("async () => fn.vapidHeader('https://fcm.googleapis.com/fcm/send/abc')")
            ok, claims = verify_vapid(hdr, "https://fcm.googleapis.com/fcm/send/abc")
            check(ok, f"VAPID token is signed with the key pair and names the push service ({claims})")
            check(all(page.evaluate("(u) => fn.endpointOk(u)", u) for u in ["https://fcm.googleapis.com/fcm/send/x", "https://web.push.apple.com/Q", "https://updates.push.services.mozilla.com/wpush/v2/x", "https://wns2-par02p.notify.windows.com/w/?token=x"]),
                  "real push services are accepted")
            check(not any(page.evaluate("(u) => fn.endpointOk(u)", u) for u in ["https://evil.example.com/push", "http://fcm.googleapis.com/x", "https://googleapis.com.evil.net/x", "not a url"]),
                  "anything else is refused")

            print("2. the app's calls")
            r = call({"action": "subscribe", "subscription": sub})
            check(r["status"] == 401, f"subscribe without a sign-in → 401 ({r['status']})")
            r = call({"action": "subscribe", "subscription": sub}, token="expired")
            check(r["status"] == 401, "an expired sign-in → 401")
            r = call({"action": "subscribe", "subscription": {"endpoint": "https://evil.example.com/p", "keys": sub["keys"]}}, token="good-u1")
            check(r["status"] == 400, "a non-push endpoint → 400")
            r = call({"action": "subscribe", "subscription": {"endpoint": sub["endpoint"], "keys": {"p256dh": "abc", "auth": "x"}}}, token="good-u1")
            check(r["status"] == 400, "bad keys → 400")
            page.evaluate("() => { __env.ALLOWED_EMAILS = 'someone@example.com'; }")
            r = call({"action": "subscribe", "subscription": sub}, token="good-u1")
            check(r["status"] == 403, "an account outside ALLOWED_EMAILS → 403")
            page.evaluate("() => { __env.ALLOWED_EMAILS = 'ONE@example.com, two@example.com'; }")
            r = call({"action": "subscribe", "subscription": sub, "device": "Android phone", "tz": "Asia/Kolkata"}, token="good-u1")
            check(r["status"] == 200 and r["body"] == {"ok": True}, f"subscribe → ok ({r})")
            r = call({"action": "subscribe", "subscription": tablet.subscription(), "device": "iPad", "tz": "Not/AZone"}, token="good-u1")
            subs = State.tables["push_subscriptions"]
            check(r["status"] == 200 and len(subs) == 2, "a second device")
            row = next(s for s in subs if s["endpoint"].endswith("/tablet"))
            check(row["tz"] is None and row["device"] == "iPad", "an unknown time zone is stored as none")
            call({"action": "subscribe", "subscription": sub, "device": "Android phone"}, token="good-u1")
            check(len(State.tables["push_subscriptions"]) == 2, "subscribing again updates, no duplicate")
            check(all(a == "sb_secret_test" and z is None for a, z in State.rest_auth), "database calls use the secret key as apikey (no Bearer for sb_secret_ keys)")

            put_settings("u1", SETTINGS)
            add_expense("u1", "2027-01-02", 10000, "rent")
            add_expense("u1", "2027-01-05", 1000, "food")
            add_expense("u1", "2027-01-11", 900, "food")
            add_expense("u1", "2027-01-13", 50, "food")
            add_expense("u1", "2027-01-13", 999, "food", deleted=True)

            before = len(State.pushes)
            r = call({"action": "test", "endpoint": sub["endpoint"]}, token="good-u1")
            sent = State.pushes[before:]
            check(r["status"] == 200 and r["body"] == {"sent": True} and len(sent) == 1 and sent[0][0] == "phone", f"test → one push to this device only ({r})")
            if sent:
                h = {k.lower(): v for k, v in sent[0][1].items()}
                msg = phone.decrypt(sent[0][2])
                check(msg["title"] == "Daybook notifications are on" and msg["body"] and msg["tag"] == "daybook-budget" and msg["url"] == "./#/today", f"test message {msg}")
                check(h.get("content-encoding") == "aes128gcm" and h.get("ttl") and h.get("urgency") == "high", "push headers: aes128gcm, TTL, urgency")
                ok, claims = verify_vapid(h.get("authorization"), sub["endpoint"])
                check(ok, "VAPID header on the real request verifies")
            r = call({"action": "test", "endpoint": f"{ORIGIN}/push/nope"}, token="good-u1")
            check(r["status"] == 404, "test for an unknown device → 404")
            r = call({"action": "test", "endpoint": sub["endpoint"]}, token="good-u2")
            check(r["status"] == 404, "another account can't test my device")
            r = call({"action": "frobnicate"}, token="good-u1")
            check(r["status"] == 400, "unknown action → 400")

            print("3. the 15-minute run")
            r = call({"action": "run"})
            check(r["status"] == 403, "run without the cron secret → 403")
            r = call({"action": "run"}, cron="wrong")
            check(r["status"] == 403, "run with a wrong secret → 403")
            State.push_status["tablet"] = 410  # the tablet's subscription has expired
            with State.lock:
                State.tables["push_log"].append({"user_id": "u1", "key": "morning:2026-10-01", "sent_at": "2026-10-01T03:30:00.000Z"})

            rep, sent = run_at(ist("2027-01-13", "08:50"))
            check(not sent, "08:50 → nothing yet (morning note is at 9:00)")
            rep, sent = run_at(ist("2027-01-13", "09:05"))
            names_sent = sorted(n for n, _, _ in sent)
            check(names_sent == ["phone", "tablet"] and rep["sent"] == 1 and rep["gone"] == 1, f"09:05 → morning note to both devices ({names_sent}, {rep})")
            msg = phone.decrypt(next(b for n, _, b in sent if n == "phone")) if sent else {}
            check(msg.get("title") == "Today’s budget" and msg.get("body") == "₹150 to spend today · ₹3,050 left this month (about ₹161 a day).", f"morning note: {msg}")
            check(not any(s["endpoint"].endswith("/tablet") for s in State.tables["push_subscriptions"]), "the expired tablet is removed")
            logs = {l["key"] for l in State.tables["push_log"]}
            check("morning:2027-01-13" in logs, "morning note logged")
            check("morning:2026-10-01" not in logs, "log rows older than 45 days are cleaned up")
            rep, sent = run_at(ist("2027-01-13", "09:20"))
            check(not sent, "09:20 → the morning note isn't sent twice")

            add_expense("u1", "2027-01-13", 120, "food")  # today 170 of 200 (85%), week 1,070 of 1,200 (89%)
            rep, sent = run_at(ist("2027-01-13", "14:00"))
            msg = phone.decrypt(sent[0][2]) if sent else {}
            check(len(sent) == 1 and msg.get("title") == "Budget check" and msg.get("body") == "Only ₹30 left today and ₹130 this week. ₹2,930 left this month.", f"near two limits → one alert naming both: {msg}")
            logs = {l["key"] for l in State.tables["push_log"]}
            check({"alert:day:2027-01-13:near", "alert:week:2027-01-11:near"} <= logs, "both alerts marked sent, so the week's doesn't follow 15 minutes later")
            rep, sent = run_at(ist("2027-01-13", "14:15"))
            check(not sent, "14:15 → no repeat")

            add_expense("u1", "2027-01-13", 100, "food")  # today 270: ₹70 over
            add_expense("u1", "2027-01-13", 5000, "rent")  # fixed: never counted in today / the month
            rep, sent = run_at(ist("2027-01-13", "16:00"))
            msg = phone.decrypt(sent[0][2]) if sent else {}
            check(msg.get("title") == "Over today’s limit" and msg.get("body") == "You’re ₹70 over today’s limit. ₹2,830 left this month.", f"over → alert: {msg}")

            add_expense("u1", "2027-01-13", 1000, "food")  # month 3,170 of 5,000: 63%, still fine; week over (quiet hours)
            rep, sent = run_at(ist("2027-01-13", "23:30"))
            msg = phone.decrypt(sent[0][2]) if sent else {}
            check(len(sent) == 1 and msg.get("title") == "Over today’s limit" and msg.get("body") == "You spent ₹1,270 today, ₹1,070 over your limit. ₹1,830 left this month.",
                  f"23:30 → evening check (no alert in quiet hours): {msg}")
            rep, sent = run_at(ist("2027-01-13", "23:45"))
            check(not sent, "23:45 → nothing more tonight")
            add_expense("u1", "2027-01-14", 3000, "food")  # month 6,170: over; week 5,170 of 1,200
            rep, sent = run_at(ist("2027-01-15", "02:00"))
            check(not sent, "02:00 → over the weekly and monthly limits, but it waits for the morning")
            rep, sent = run_at(ist("2027-01-15", "07:05"))
            msg = phone.decrypt(sent[0][2]) if sent else {}
            check(msg.get("title") == "Over this week’s limit" and msg.get("body") == "You’re ₹3,970 over this week’s limit and ₹1,170 over this month’s limit.", f"07:05 → one alert for the week and the month: {msg}")
            rep, sent = run_at(ist("2027-01-15", "08:00"))
            check(not sent, "08:00 → the month's alert doesn't come again separately")
            rep, sent = run_at(ist("2027-01-15", "09:05"))
            msg = phone.decrypt(sent[0][2]) if sent else {}
            check(msg.get("title") == "Over this month’s budget" and msg.get("body") == "You’re ₹1,170 over this month’s limit. Try to spend only on essentials today.", f"morning note when the month is over: {msg}")

            off = json.loads(json.dumps(SETTINGS))
            off["budget"]["reminders"] = False
            put_settings("u1", off)
            rep, sent = run_at(ist("2027-01-16", "09:05"))
            check(not sent, "reminders off → no notifications")
            quiet = json.loads(json.dumps(SETTINGS))
            quiet["budget"]["push"] = {"morning": None, "evening": None, "alerts": False, "tz": "Asia/Kolkata"}
            put_settings("u1", quiet)
            rep, sent = run_at(ist("2027-01-16", "09:05"))
            check(not sent, "morning/evening off and alerts off → nothing")
            put_settings("u1", SETTINGS)
            r = call({"action": "run"}, cron="cron-test-secret")
            check(r["status"] == 200 and r["body"].get("users") == 1, f"run with the right secret → report ({r['body']})")

            print("4. moving a device between accounts, unsubscribe")
            r = call({"action": "subscribe", "subscription": sub, "device": "Android phone"}, token="good-u2")
            owners = [s["user_id"] for s in State.tables["push_subscriptions"] if s["endpoint"] == sub["endpoint"]]
            check(r["status"] == 200 and owners == ["u2"], f"the same phone signed in to another account moves to it ({owners})")
            call({"action": "subscribe", "subscription": other.subscription()}, token="good-u1")
            r = call({"action": "unsubscribe", "endpoint": other.subscription()["endpoint"]}, token="good-u1")
            check(r["status"] == 200 and not any(s["endpoint"].endswith("/other") for s in State.tables["push_subscriptions"]), "unsubscribe removes the device")
            check(not errors, f"no page errors {errors[:2]}")
            browser.close()
    finally:
        srv.shutdown()
        srv.server_close()

    print("5. the app's service worker shows the notification")
    # Headless Chrome keeps no notifications, so the test records what the worker asks to show.
    with app_session(port=8362, onboarded=True, allow_sw=True) as s:
        page = s.page
        ctx = page.context
        origin = s.base.rstrip("/")
        ctx.grant_permissions(["notifications"], origin=origin)
        page.reload()
        wait_ready(page)
        for _ in range(150):
            if page.evaluate("async () => !!(await navigator.serviceWorker.getRegistration())?.active"):
                break
            page.wait_for_timeout(100)
        workers = [w for w in ctx.service_workers if w.url.endswith("/sw.js")]
        check(len(workers) == 1, "service worker running")
        cdp = ctx.new_cdp_session(page)
        regs = []
        cdp.on("ServiceWorker.workerRegistrationUpdated", lambda e: regs.extend(e.get("registrations", [])))
        cdp.send("ServiceWorker.enable")
        deadline = time.time() + 5
        while not regs and time.time() < deadline:
            page.wait_for_timeout(100)
        reg_id = next((r["registrationId"] for r in regs if not r.get("isDeleted")), None)
        if workers and reg_id is not None:
            w = workers[0]
            w.evaluate("""() => {
                self.__shown = [];
                const r = self.registration;
                const orig = r.showNotification.bind(r);
                r.showNotification = (title, opts) => { self.__shown.push({ title, ...opts }); return orig(title, opts).catch(() => {}); };
            }""")

            def deliver(payload):
                w.evaluate("() => { self.__shown = []; }")
                cdp.send("ServiceWorker.deliverPushMessage", {"origin": origin, "registrationId": reg_id, "data": json.dumps(payload)})
                for _ in range(80):
                    shown = w.evaluate("() => self.__shown")
                    if shown:
                        return shown[0]
                    page.wait_for_timeout(100)
                return {}

            n = deliver({"title": "Today’s budget", "body": "₹150 to spend today.", "tag": "daybook-budget", "url": "./#/expenses"})
            check(n.get("title") == "Today’s budget" and n.get("body") == "₹150 to spend today." and n.get("tag") == "daybook-budget" and n.get("renotify") is True,
                  f"push → notification with the message ({n.get('title')!r}, {n.get('body')!r})")
            url = (n.get("data") or {}).get("url") or ""
            check(url == s.base + "#/expenses" and (n.get("icon") or "").endswith("assets/icons/icon-192.png"), f"it opens the app's page and uses the app icon ({url})")
            n = deliver({"title": "x", "body": "y", "url": "https://evil.example.com/"})
            url = (n.get("data") or {}).get("url") or ""
            check(url == s.base + "#/today", f"a link to another site is replaced by Today ({url})")
            n = deliver({})
            check(n.get("title") == "Daybook" and n.get("tag") == "daybook-budget", "an empty push still shows a Daybook notification")
        else:
            check(False, "service worker registration found")
        check(not s.page_errors, f"no page errors {s.page_errors[:2]}")

    print()
    print(f"{len(FAILS)} failed checks" if FAILS else "all checks passed")
    sys.exit(1 if FAILS else 0)


if __name__ == "__main__":
    main()
