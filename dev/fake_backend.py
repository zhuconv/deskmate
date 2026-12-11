#!/usr/bin/python3
"""A stand-in for the agent-watch backend, for trying the app without a live agent.

It serves the API of ~/.local/share/agent-watch/server.py on 127.0.0.1 under the same token
(~/Library/Caches/agent-watch/token). There are three agents. The first one has a conversation of
a few hundred items that keeps growing (a thought, a step, sometimes an answer, every 2–3 s). Its
window picture changes 4 times a second, and its cursor glides somewhere new every 1.2 s and clicks
there. The person can take the window over (/api/control); the agent then stops until it is handed
back. Watch (/api/front) brings no real window forward: it says it did, and that the agent's app is in front.

    /usr/bin/python3 dev/fake_backend.py [--port 47898] [--items 400]

Point the app at it with AGENT_WATCH_PORT=47898.
"""
import argparse
import io
import json
import math
import os
import random
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from PIL import Image, ImageDraw, ImageFont

CACHE = os.path.expanduser("~/Library/Caches/agent-watch")
FIRST_ITEMS = 300
CHAT_WAIT = 8.0
CLICK_SHOWN = 3.0
GLIDE_EVERY, GLIDE_TAKES = 1.2, 0.55
BOUNDS = {"x": 120.0, "y": 90.0, "width": 1180.0, "height": 760.0}
FRAMES_KEPT = 40
LIVE = "claude-41870"
T0 = time.time()


def read_token():
    path = os.path.join(CACHE, "token")
    try:
        with open(path) as f:
            found = f.read().strip()
        if found:
            return found
    except FileNotFoundError:
        pass
    os.makedirs(CACHE, exist_ok=True)
    made = secrets.token_urlsafe(24)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(made)
    return made


# ---- the window: a form being filled in, one picture per frame ----

def font(size):
    for path in ("/System/Library/Fonts/Hiragino Sans GB.ttc", "/System/Library/Fonts/STHeiti Medium.ttc",
                 "/System/Library/Fonts/Helvetica.ttc"):
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            continue
    return ImageFont.load_default()


FIELDS = [("Date", "2026-12-08"), ("Category", "Travel · Train"), ("Amount", "¥ 553.00"), ("Purpose", "Shanghai–Hangzhou client visit, round trip"),
          ("Attachment", "ticket-1208.pdf")]


def render_frames(count, scale=2):
    W, H = int(BOUNDS["width"] * scale), int(BOUNDS["height"] * scale)
    s = scale
    title, label, body, big = font(14 * s), font(12 * s), font(15 * s), font(40 * s)
    total = sum(len(v) for _, v in FIELDS)
    out = []
    for i in range(count):
        im = Image.new("RGB", (W, H), (251, 251, 252))
        d = ImageDraw.Draw(im)
        d.rectangle([0, 0, W, 38 * s], fill=(238, 238, 241))
        for k, c in enumerate([(255, 95, 87), (254, 188, 46), (40, 200, 64)]):
            cx, cy = (20 + 20 * k) * s, 19 * s
            d.ellipse([cx - 6 * s, cy - 6 * s, cx + 6 * s, cy + 6 * s], fill=c)
        d.text((W // 2, 19 * s), "Expense report — Draft", font=title, fill=(60, 60, 67), anchor="mm")
        d.rectangle([0, 38 * s, 210 * s, H], fill=(244, 244, 246))
        for r, name in enumerate(["Drafts", "Pending", "Approved", "Returned", "Templates"]):
            y = (62 + 32 * r) * s
            if r == 0:
                d.rounded_rectangle([10 * s, y - 8 * s, 200 * s, y + 20 * s], radius=6 * s, fill=(226, 222, 250))
            d.text((24 * s, y + 6 * s), name, font=body, fill=(40, 40, 48), anchor="lm")
        # Typed so far: the fields fill in letter by letter over the frames.
        typed = int(total * (i + 1) / count)
        x0, y = 250 * s, 70 * s
        d.text((x0, y), "New expense", font=big, fill=(24, 24, 30), anchor="lt")
        y += 76 * s
        for name, value in FIELDS:
            shown, typed = value[:max(0, typed)], typed - len(value)
            d.text((x0, y), name, font=label, fill=(110, 110, 120), anchor="lt")
            d.rounded_rectangle([x0, y + 20 * s, W - 60 * s, y + 56 * s], radius=6 * s, outline=(205, 205, 214),
                                width=s, fill=(255, 255, 255))
            d.text((x0 + 12 * s, y + 38 * s), shown, font=body, fill=(24, 24, 30), anchor="lm")
            y += 78 * s
        d.rounded_rectangle([x0, y + 10 * s, x0 + 120 * s, y + 46 * s], radius=8 * s, fill=(124, 92, 255))
        d.text((x0 + 60 * s, y + 28 * s), "Submit for approval", font=body, fill=(255, 255, 255), anchor="mm")
        d.text((W - 24 * s, H - 18 * s), "Frame %02d" % i, font=label, fill=(150, 150, 160), anchor="rm")
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=80)
        out.append(buf.getvalue())
    return out


# ---- the cursor: a glide every GLIDE_EVERY seconds, a click where it lands ----

def spot(k):
    r = random.Random(k * 7919 + 17)
    return 0.25 + 0.68 * r.random(), 0.15 + 0.78 * r.random()


def glide(k):
    """Glide k's start (backend time) and its 60 Hz samples: [t, fx, fy, dx, dy, rotation]."""
    at = T0 + k * GLIDE_EVERY
    (ax, ay), (bx, by) = spot(k - 1), spot(k)
    lx, ly = bx - ax, by - ay
    length = math.hypot(lx, ly) or 1.0
    px, py = -ly / length, lx / length
    turn = 1 if lx >= 0 else -1
    samples = []
    for j in range(int(GLIDE_TAKES * 60) + 1):
        t = j / 60.0
        u = min(1.0, t / GLIDE_TAKES)
        e = u * u * (3 - 2 * u)
        arc = math.sin(math.pi * e) * 0.035
        samples.append([round(t, 4), round(ax + lx * e, 5), round(ay + ly * e, 5), round(px * arc, 5),
                        round(py * arc, 5), round(-0.28 * turn * math.sin(math.pi * u), 4)])
    return at, samples


# ---- the conversations ----

SCENARIOS = [
    {
        "ask": "Use Calculator to work out 17 × 23, then add 5",
        "plan": ("Find the Calculator window first", "Calculator is open in the background. Read its buttons first to get keys like “1”, “7” and “×”, then press them in order; "
                 "afterwards read the display to check nothing was mistyped before adding 5."),
        "steps": [("look", "list_windows", "List windows of Calculator"), ("look", "get_window_state", "Look at window Calculator"),
                  ("act", "click", "Click “1”"), ("act", "click", "Click “7”"), ("act", "click", "Click “×”"),
                  ("act", "click", "Click “2”"), ("act", "click", "Click “3”"), ("act", "click", "Click “=”"),
                  ("look", "get_window_state", "Look at window Calculator"), ("act", "click", "Click “+”"),
                  ("act", "click", "Click “5”"), ("act", "click", "Click “=”"), ("look", "get_window_state", "Look at window Calculator")],
        "check": ("Check the result", "The display shows 396. 17 × 23 = 391, plus 5 is 396, which matches."),
        "answer": "Done: **17 × 23 = 391**, plus 5 is **396**.\n\nCalculator shows 396 now.",
    },
    {
        "ask": "Move all the screenshots on the desktop into the “Screenshots” folder",
        "plan": ("Count the screenshots on the desktop first", "Listing the desktop's PNGs in the shell is quicker than going through them in Finder. Move them by dragging in Finder, "
                 "so the “Screenshots” folder window shows them arriving."),
        "steps": [("tool", "Bash", "Run ls ~/Desktop/*.png"), ("look", "list_windows", "List windows of Finder"),
                  ("look", "get_window_state", "Look at Finder window “Desktop”"), ("act", "click", "Click “Screenshot 2026-12-08 at 09.14.22”"),
                  ("act", "hotkey", "Press ⌘A to select all screenshots"), ("act", "drag", "Drag to the “Screenshots” folder"),
                  ("look", "get_window_state", "Look at Finder window “Screenshots”"), ("tool", "Bash", "Run ls ~/Desktop/Screenshots | wc -l")],
        "check": ("Make sure they all moved", "No PNGs are left on the desktop, and “Screenshots” has 14 more files, as many as counted at the start."),
        "answer": "Moved **14** screenshots, all now in `~/Desktop/Screenshots`:\n\n- 9 from December 8\n- 5 from December 7\n\n"
                  "There are no screenshots left on the desktop.",
    },
    {
        "ask": "Make a shopping list in Notes: milk, eggs, tomatoes, bread",
        "plan": ("Open Notes and make a new note", "Notes isn't open. Start it, click “New Note”, title it “Shopping list” and put one item per line below."),
        "steps": [("act", "launch_app", "Open Notes"), ("look", "get_window_state", "Look at window Notes"),
                  ("act", "click", "Click “New Note”"), ("act", "type_text", "Type “Shopping list”"),
                  ("act", "press_key", "Press Return"), ("act", "type_text", "Type 4 lines: milk, eggs, tomatoes, bread"),
                  ("look", "get_window_state", "Look at window Notes")],
        "check": ("Look over the list", "All four items are there, one per line, under the title “Shopping list”."),
        "answer": "Done. The new note in Notes is called **Shopping list**:\n\n1. Milk\n2. Eggs\n3. Tomatoes\n4. Bread",
    },
    {
        "ask": "Check in System Settings whether Bluetooth is on",
        "plan": ("Find Bluetooth in System Settings", "Open System Settings, click “Bluetooth” on the left and read the switch on the right. Look only, change nothing."),
        "steps": [("act", "launch_app", "Open System Settings"), ("look", "get_window_state", "Look at window System Settings"),
                  ("act", "click", "Click “Bluetooth”"), ("look", "get_window_state", "Look at System Settings page “Bluetooth”")],
        "check": ("Read the switch", "The Bluetooth switch is on, with AirPods and a keyboard connected."),
        "answer": "Bluetooth is **on**. Two devices are connected: AirPods and a Magic Keyboard. I didn't change any settings.",
    },
    {
        "ask": "Open nsh.dev in Safari and tell me what the first sentence on the home page says",
        "plan": ("Open the page with the browser tools", "Safari pages go through the browser tools: navigate first, then read the page's text, with no clicks at screen positions."),
        "steps": [("look", "list_windows", "List windows of Safari"), ("act", "browser_navigate", "Go to nsh.dev"),
                  ("look", "get_browser_state", "Look at page Safari"), ("act", "scroll", "Scroll down a screen"),
                  ("look", "get_browser_state", "Look at page Safari")],
        "check": ("Find the home page's first sentence", "The first sentence under the title is a one-line introduction: it writes native UIs in TSX."),
        "answer": "The first sentence under the home page title says you write the UI in **TSX** and each platform draws it with **native controls**."
                  "\n\nI can sum up the rest of the page too if you want.",
    },
]

FORM = {
    "ask": "Fill in the expense report for yesterday's train ticket to Hangzhou, but don't submit it yet",
    "plan": ("Look at the expense report window first", "The report is open in Drafts. Fill in “Date”, “Category”, “Amount”, “Purpose” and “Attachment” in that order, "
             "with the amount from the ticket, ¥553. Stop before submitting, until you've looked it over."),
    "steps": [("look", "get_window_state", "Look at window Expense report"), ("act", "click", "Click “Date”"),
              ("act", "type_text", "Type “2026-12-08”"), ("act", "click", "Click “Category”"),
              ("act", "click", "Choose “Travel · Train”"), ("act", "click", "Click “Amount”"), ("act", "type_text", "Type “553.00”"),
              ("act", "click", "Click “Purpose”"), ("act", "type_text", "Type “Shanghai–Hangzhou client visit, round trip”"),
              ("act", "click", "Click “Attachment”"), ("act", "click", "Choose “ticket-1208.pdf”"),
              ("look", "get_window_state", "Look at window Expense report")],
    "check": ("Check what was filled in", "All five fields are filled in, and the amount 553.00 matches the ticket. “Submit for approval” was not clicked."),
    "answer": "Filled in, **not submitted yet**:\n\n| Field | Value |\n|---|---|\n| Date | 2026-12-08 |\n| Category | Travel · Train |\n"
              "| Amount | ¥ 553.00 |\n| Purpose | Shanghai–Hangzhou client visit, round trip |\n| Attachment | ticket-1208.pdf |\n\nOnce you've checked it, "
              "click “Submit for approval”.",
}

FAILS = {"click": "The element is gone: the window refreshed, so it has to be read again", "drag": "The target window got covered halfway through the drag"}


class Chat:
    def __init__(self):
        self.items = []
        self.live = None
        self.cv = threading.Condition()
        self.n = 0

    def sig(self):
        live = self.live
        return "" if not live else "%s:%.3f:%s" % (live["phase"], live.get("since") or 0, live.get("label") or "")

    def add(self, item):
        with self.cv:
            self.items.append(item)
            self.cv.notify_all()

    def set_live(self, live):
        with self.cv:
            self.live = live
            self.cv.notify_all()

    def next_id(self):
        self.n += 1
        return "t%d" % self.n


def tool_item(chat, kind, name, what, at, rng, status=None):
    if status is None:
        roll = rng.random()
        status = ("failed" if roll < 0.03 and name in FAILS else "unconfirmed" if roll < 0.12 and kind == "act"
                  else "noop" if roll < 0.15 and kind == "act" else "done")
    detail = {"failed": FAILS.get(name, ""), "unconfirmed": "The driver couldn't confirm this step had an effect; the next step reads the window again",
              "noop": "The window looks unchanged"}.get(status, "")
    if name == "Bash":
        detail = "14" if "wc" in what else "Screenshot 2026-12-08 at 09.14.22.png\nScreenshot 2026-12-08 at 09.20.51.png\n… (14 in all)"
    return {"role": "tool", "cua": kind != "tool", "name": name, "what": what, "time": at, "id": chat.next_id(),
            "status": status, "detail": detail, "ms": int(rng.uniform(180, 1400))}


def scenario_items(chat, sc, at, rng):
    """One question and everything the agent did for it, starting at backend time `at`."""
    out = [{"role": "user", "text": sc["ask"], "time": at}]
    at += 2
    title, text = sc["plan"]
    ms = int(rng.uniform(1500, 9000))
    # Some agents only record how long they thought.
    out.append({"role": "thinking", "id": chat.next_id(), "title": title, "text": "" if rng.random() < 0.15 else text,
                "ms": ms, "time": at})
    at += ms / 1000
    for kind, name, what in sc["steps"]:
        item = tool_item(chat, kind, name, what, at, rng)
        out.append(item)
        at += item["ms"] / 1000 + rng.uniform(0.3, 2.0)
        if item["status"] == "failed":
            look = tool_item(chat, "look", "get_window_state", "Look at window again", at, rng, "done")
            out.append(look)
            retry = tool_item(chat, kind, name, what, at + 1, rng, "done")
            out.append(retry)
            at += 3
    title, text = sc["check"]
    ms = int(rng.uniform(800, 4000))
    out.append({"role": "thinking", "id": chat.next_id(), "title": title, "text": text, "ms": ms, "time": at})
    at += ms / 1000
    out.append({"role": "assistant", "text": sc["answer"], "time": at})
    return out, at + rng.uniform(30, 400)


def history(chat, count, seed):
    rng = random.Random(seed)
    at = T0 - 3 * 3600
    items = [{"role": "note", "text": "Continued from a session 3 hours ago", "time": at}]
    k = seed
    while len(items) < count:
        made, at = scenario_items(chat, SCENARIOS[k % len(SCENARIOS)], at, rng)
        items.extend(made)
        k += 1
    chat.items = items


AGENTS = {
    LIVE: {"label": "Fill in expense report", "color": "#7c5cff", "agent": "claude", "pid": 41870, "wid": 3121, "ended": None},
    "codex-52133": {"label": "Tidy up Downloads", "color": "#16a34a", "agent": "codex", "pid": 52133, "wid": 2210,
                    "ended": None},
    "agy-60412": {"label": "Check Bluetooth", "color": "#ea580c", "agent": "agy", "pid": 60412, "wid": 1880,
                  "ended": T0 - 1500},
}
CHATS = {key: Chat() for key in AGENTS}
HELD = {"state": None, "since": None}
LOCK = threading.Lock()
APPS = {LIVE: "Expenses", "codex-52133": "Finder", "agy-60412": "System Settings"}
FRONT = {"seq": 0, "pid": None, "window_id": None, "bounds": None}  # the window in front: the one Watch raised
FRONT_CHANGED = threading.Condition()


def grow():
    """The live agent keeps working: think, act, sometimes answer, unless the person holds its window."""
    chat = CHATS[LIVE]
    rng = random.Random(99)
    sc_index, step_index, cycle = 0, 0, 0
    while True:
        if HELD["state"] == "person":
            chat.set_live(None)
            time.sleep(0.3)
            continue
        sc = FORM
        if step_index == 0:
            chat.add({"role": "user", "text": sc["ask"], "time": time.time()})
        chat.set_live({"phase": "think", "since": time.time(), "label": None})
        took = rng.uniform(0.8, 2.2)
        time.sleep(took)
        title, text = sc["plan"] if step_index == 0 else ("Next step", "The last step worked; on to “%s”." % sc["steps"][step_index][2])
        chat.add({"role": "thinking", "id": chat.next_id(), "title": title, "text": text, "ms": int(took * 1000),
                  "time": time.time() - took})
        kind, name, what = sc["steps"][step_index]
        item = tool_item(chat, kind, name, what, time.time(), rng, "running")
        item["ms"] = None
        chat.add(item)
        chat.set_live({"phase": "tool", "since": item["time"], "label": what})
        took = rng.uniform(0.3, 1.1)
        time.sleep(took)
        final = tool_item(chat, kind, name, what, item["time"], rng)
        chat.add({"role": "_update", "id": item["id"], "status": final["status"], "detail": final["detail"],
                  "ms": int(took * 1000)})
        chat.set_live(None)
        AGENTS[LIVE]["busy"] = time.time()
        step_index += 1
        cycle += 1
        if step_index >= len(sc["steps"]):
            chat.add({"role": "assistant", "text": sc["answer"], "time": time.time()})
            step_index = 0
            sc_index += 1
        time.sleep(rng.uniform(0.2, 0.6))


# ---- the API ----

def state(query):
    now = time.time()
    sel = query if query in AGENTS else LIVE
    a = AGENTS[sel]
    fps = 4.0 if sel == LIVE else 1.0
    seq = int((now - T0) * fps)
    taken = T0 + seq / fps
    view = {"pid": a["pid"], "window_id": a["wid"], "seq": seq, "time": taken, "bounds": BOUNDS, "age": now - taken}
    k = int((now - T0) // GLIDE_EVERY)
    if HELD["state"] == "person" and HELD["since"]:
        k = min(k, int((HELD["since"] - T0) // GLIDE_EVERY))
    cursor = None
    if sel == LIVE:
        at, samples = glide(k)
        fx, fy = spot(k)
        clicks = []
        for j in (k - 2, k - 1, k):
            t = T0 + j * GLIDE_EVERY + GLIDE_TAKES + 0.04
            if t <= now and now - t < CLICK_SHOWN:
                clicks.append([t, *spot(j)])
        cursor = {"source": "feed", "key": "g%d" % k, "track": {"at": at, "samples": samples}, "fx": fx, "fy": fy,
                  "session": "reimburse", "color": a["color"], "pressed": False, "clicks": clicks, "visible": True}
    control = {"ns": "cua-driver", "pid": a["pid"], "window_id": a["wid"],
               "held": {"state": HELD["state"]} if HELD["state"] and sel == LIVE else None, "frame": None, "error": None}
    agents = [{"id": key, "label": v["label"], "color": v["color"], "agent": v["agent"],
               "busy": v.get("busy", T0 - 400 if key != LIVE else now), "tapped": False, "ended": v["ended"],
               "window": {"pid": v["pid"], "window_id": v["wid"]}}
              for key, v in AGENTS.items()]
    return {"now": now, "agents": agents, "selected": sel, "view": view, "cursor": cursor, "control": control,
            "error": None, "events": [], "session": "reimburse"}


def chat_reply(query, since, live, wait):
    sel = query if query in AGENTS else LIVE
    c = CHATS[sel]
    deadline = time.time() + CHAT_WAIT
    with c.cv:
        while (wait and since > 0 and since >= len(c.items) and c.sig() == live
               and time.time() < deadline):
            c.cv.wait(max(0.05, deadline - time.time()))
        items = c.items
        start = len(items) - FIRST_ITEMS if since <= 0 and len(items) > FIRST_ITEMS else max(0, since)
        return {"agent": sel, "items": items[start:], "next": len(items), "skipped": start if since <= 0 else 0,
                "note": None, "live": c.live, "live_sig": c.sig(), "now": time.time()}


def window_of(pid, wid):
    for key, v in AGENTS.items():
        if v["pid"] == pid and v["wid"] == wid:
            title = "Expense report" if key == LIVE else ""
            return {"pid": pid, "window_id": wid, "app": APPS[key], "title": title, "bounds": BOUNDS, "on_screen": True}
    return None


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def send(self, code, body, kind="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def route(self):
        url = urlparse(self.path)
        parts = url.path.strip("/").split("/", 1)
        if url.path == "/healthz":
            return "healthz", {}
        if len(parts) != 2 or not secrets.compare_digest(parts[0], TOKEN):
            return None, {}
        return parts[1], {k: v[-1] for k, v in parse_qs(url.query).items()}

    def do_GET(self):
        path, q = self.route()
        if path == "healthz":
            return self.send(200, {"ok": True, "fake": True})
        if path == "api/state":
            return self.send(200, state(q.get("agent")))
        if path == "api/chat":
            return self.send(200, chat_reply(q.get("agent"), int(q.get("since") or 0), q.get("live") or "",
                                             q.get("wait") == "1"))
        if path == "api/front":
            # As the real server: at once when the front differs from `after`, else once it changes (or `wait` s).
            if q.get("after") == "-1":
                # An app's first read: it has just opened, so its own window is in front, not one Watch raised before.
                with FRONT_CHANGED:
                    FRONT.update(seq=FRONT["seq"] + 1, pid=None, window_id=None, bounds=None)
                    FRONT_CHANGED.notify_all()
            elif "after" in q:
                deadline = time.time() + min(20.0, float(q.get("wait") or 20))
                with FRONT_CHANGED:
                    while FRONT["seq"] == int(q["after"]) and time.time() < deadline:
                        FRONT_CHANGED.wait(max(0.0, deadline - time.time()))
            return self.send(200, dict(FRONT))
        if path == "api/window":
            w = window_of(int(q.get("pid") or 0), int(q.get("window_id") or 0))
            return self.send(200, {"window": w, "error": None if w else "That window is closed"})
        if path == "api/frame":
            seq = int(q.get("seq") or 0)
            return self.send(200, FRAMES[seq % len(FRAMES)], "image/jpeg")
        return self.send(404, {"error": "not found"})

    def do_POST(self):
        path, _ = self.route()
        # The body is read whatever the path: one left unread stays on the kept-alive connection, and the next
        # request on it is read from the body's bytes (answered 501, "Unsupported method").
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        if path == "api/watch":
            # The real server renews cua-driver's hold on the watched window's cursor; there is no driver here.
            return self.send(200, {"ok": True, "daemons": []})
        if path not in ("api/control", "api/front"):
            return self.send(404, {"error": "not found"})
        if path == "api/front":
            w = window_of(body.get("pid"), body.get("window_id"))
            if w:
                with FRONT_CHANGED:
                    FRONT.update(seq=FRONT["seq"] + 1, pid=w["pid"], window_id=w["window_id"], bounds=w["bounds"])
                    FRONT_CHANGED.notify_all()
            return self.send(200, {"ok": bool(w), "error": None if w else "That window is closed", "window": w})
        action = body.get("action")
        with LOCK:
            if action in ("take", "touch"):
                HELD.update(state="person" if action == "take" else "asking", since=time.time())
            elif action in ("release", "continue"):
                HELD.update(state=None, since=None)
            else:
                return self.send(400, {"ok": False, "error": "bad request"})
        return self.send(200, {"ok": True, "error": None, "held": {"state": HELD["state"]}})


def main():
    global TOKEN, FRAMES
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--port", type=int, default=47898)
    ap.add_argument("--items", type=int, default=400)
    args = ap.parse_args()
    TOKEN = read_token()
    started = time.time()
    FRAMES = render_frames(FRAMES_KEPT)
    for i, key in enumerate(AGENTS):
        history(CHATS[key], args.items if key == LIVE else 40, seed=i)
    threading.Thread(target=grow, daemon=True).start()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    server.daemon_threads = True
    print("fake agent-watch backend on 127.0.0.1:%d (frames %d KB each, ready in %.1f s)" % (
        args.port, sum(len(f) for f in FRAMES) // len(FRAMES) // 1024, time.time() - started), flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
