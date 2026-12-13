#!/usr/bin/python3
"""Deskmate's backend: a local page that mirrors the window a cua-driver agent is working in, draws the
agent's cursor on it, and shows the agent's conversation beside it.

    /usr/bin/python3 ~/.local/share/deskmate/server.py     (the Raycast command starts it)

Where each part comes from:
- The agent cursors: the read-only cursor feed of a patched cua-driver daemon (socket method
  `cursor_feed`; MCP clients get the same feed with `cua/watchCursors`). Each move arrives as the same
  60 Hz track the on-screen cursor plays, with the window it is pinned above. A daemon without the
  feed refuses it; then the cursor comes from ~/.local/bin/cua-mcp-tap as before.
- Which agents are at work, which window each one is in: the state files that
  ~/.local/bin/cua-mcp-tap keeps in ~/Library/Caches/deskmate/agents/ (a finished run's file stays
  ten minutes, then this server deletes it). Claude Code sessions whose
  cua-driver doesn't go through cua-mcp-tap are found from their transcripts instead; any other
  session the feed reports is listed by its session label.
- The picture: cua-driver's own preview capture (get_window_state with display_only), on a connection
  of this server's own that never names a session, so it can't disturb an agent's session or element
  tokens. Covered windows come out whole. No permission is needed beyond cua-driver's.
- The conversation: Claude Code transcripts (~/.claude/projects), Codex rollouts (~/.codex/sessions),
  and for agy the Raycast run's log plus the actions the tap saw.

Listens on 127.0.0.1:47811 only, under a random token kept in ~/Library/Caches/deskmate/token.
Exits after 15 minutes without a viewer.
"""
import glob
import json
import os
import re
import secrets
import select
import subprocess
import sys
import threading
import time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HOME = os.path.expanduser("~")
HERE = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(HOME, "Library", "Caches", "deskmate")
STATE_DIR = os.path.join(CACHE, "agents")
# Where the Deskmate app runs the agents it starts (src/acp/agents.ts workDir).
APP_AGENTS_DIR = os.path.join(HOME, "Library", "Application Support", "io.github.zhuconv.deskmate", "agents")
# Where Claude Code keeps the transcripts of tasks started there (its project folder for that working directory).
APP_TRANSCRIPTS = os.path.join(HOME, ".claude", "projects", re.sub(r"[^A-Za-z0-9]", "-", APP_AGENTS_DIR))
CUA_DRIVER = os.path.join(HOME, ".local", "bin", "cua-driver")
PORT = int(os.environ.get("DESKMATE_PORT", "47811"))

FEED_NAMESPACES = ("cua-driver-local", "cua-driver")  # daemons whose cursor feed this server follows
FEED_RETRY = 10.0               # look again this often for a daemon that has started or been replaced
TAKEOVER_REFRESH = 0.8          # the person's frame is read again this often while they hold the window
CLICK_SHOWN = 3.0               # a click mark stays this long
FPS_BUSY, FPS_IDLE = 4.0, 1.0   # mirror refresh while the agent acts / once it has been idle a minute
CURSOR_HIDES_AFTER = 15.0       # cua-driver hides an idle agent cursor after 15 s; so does the page
RECENT = 3 * 3600               # agents idle longer than this are not listed
KEEP_ENDED = 10 * 60            # finished runs stay listed this long, so their last reply can be read
IDLE_EXIT = 15 * 60             # quit after this long without a viewer
TRANSCRIPT_TAIL = 48 << 20      # read at most the last 48 MB of a long conversation
FIRST_ITEMS = 300               # a fresh page gets at most this many conversation items
CHAT_WAIT = 8.0                 # a chat request is held this long for new items, so they show as soon as written

# The agent cursor's color is the cua-driver palette entry named by the session label's last digit.
PALETTE = {"1": "#a78bfa", "2": "#f472b6", "3": "#34d399", "4": "#f59e0b", "5": "#22d3ee",
           "6": "#c026d3", "7": "#ef4444", "8": "#a3e635", "9": "#3b82f6"}
DEFAULT_COLOR = "#34d399"
NAMES = {"claude": "Claude", "codex": "Codex", "agy": "agy", "gemini": "Gemini", "cua": "Agent"}
AGY_BRAIN = os.path.join(HOME, ".gemini", "antigravity-cli", "brain")  # agy's step transcripts, one folder per conversation
# Said once at the top of a conversation whose thinking the agent's own log left out.
NOT_RECORDED = {
    "claude": "Thinking recorded as time only: %d. Claude Code leaves thinking out of its log unless thinking summaries are on (CLAUDE_CODE_THINKING_DISPLAY=summarized, which the zenius sidebar sets for its own Claude).",
    "codex": "Reasoning recorded as time only: %d. Codex stores its reasoning encrypted, so only the parts with a summary can be shown (set model_reasoning_summary to get one for every part).",
}
last_request = time.time()


def read_token():
    os.makedirs(CACHE, exist_ok=True)
    path = os.path.join(CACHE, "token")
    try:
        with open(path) as f:
            t = f.read().strip()
        if re.fullmatch(r"[A-Za-z0-9_-]{16,}", t):
            return t
    except OSError:
        pass
    t = secrets.token_urlsafe(18)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(t)
    return t


TOKEN = read_token()


# ───────────────────────── cua-driver ─────────────────────────

class Driver:
    """A cua-driver MCP connection of the viewer's own. It never names a session."""

    def __init__(self):
        self.p = None
        self.n = 0
        self.lock = threading.Lock()

    def _send(self, msg):
        self.p.stdin.write((json.dumps(msg) + "\n").encode())
        self.p.stdin.flush()

    def _request(self, method, params, timeout):
        self.n += 1
        rid = self.n
        self._send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
        deadline = time.time() + timeout
        while True:
            left = deadline - time.time()
            if left <= 0 or not select.select([self.p.stdout], [], [], left)[0]:
                raise TimeoutError("cua-driver gave no answer in %ds" % timeout)
            line = self.p.stdout.readline()
            if not line:
                raise EOFError("cua-driver exited")
            msg = json.loads(line)
            if msg.get("id") == rid:
                return msg

    def _start(self):
        self.p = subprocess.Popen([CUA_DRIVER, "mcp"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL)
        self.n = 0
        self._request("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                     "clientInfo": {"name": "deskmate", "version": "1"}}, 15)
        self._send({"jsonrpc": "2.0", "method": "notifications/initialized"})

    def _stop(self):
        if self.p:
            try:
                self.p.kill()
            except Exception:
                pass
        self.p = None

    def call(self, tool, args, timeout=10):
        """(structuredContent, None) or (None, error text)."""
        err = ""
        with self.lock:
            for _ in range(2):
                try:
                    if self.p is None or self.p.poll() is not None:
                        self._start()
                    msg = self._request("tools/call", {"name": tool, "arguments": args}, timeout)
                    res = msg.get("result") or {}
                    if msg.get("error") or res.get("isError"):
                        text = " ".join(c.get("text", "") for c in res.get("content", []) if c.get("type") == "text")
                        return None, (msg.get("error") or {}).get("message") or text or "cua-driver refused"
                    return res.get("structuredContent") or {}, None
                except Exception as e:
                    self._stop()
                    err = str(e)
        return None, "Can't reach cua-driver: " + err


DRIVER = Driver()


def daemon_socket(namespace):
    return os.path.join(HOME, "Library", "Caches", namespace, namespace + ".sock")


def daemon_pid(namespace):
    try:
        with open(os.path.join(HOME, "Library", "Caches", namespace, namespace + ".pid")) as f:
            return int(f.read().strip())
    except Exception:
        return None


class CursorFeed:
    """One cua-driver daemon's read-only cursor feed, read straight from its socket (method
    `cursor_feed`, a patched driver). The connection names no session and can't act, and nothing is
    started: no daemon is running, nothing is read. Cursors are numbered by the feed and carry the
    public session label, the window they are pinned above and their latest 60 Hz move."""

    def __init__(self, namespace):
        self.namespace = namespace
        self.lock = threading.Lock()
        self.cursors = {}       # feed cursor number -> state
        self.live = False
        self.why = None
        self.refused_by = None  # the pid of a daemon that has no feed: not asked again

    def run(self):
        while True:
            wait = FEED_RETRY
            pid = daemon_pid(self.namespace)
            if pid and pid != self.refused_by and os.path.exists(daemon_socket(self.namespace)):
                try:
                    wait = self._follow(pid)
                except Exception as e:
                    self.why = str(e)
            with self.lock:
                self.live = False
                now = time.time()
                for c in self.cursors.values():
                    c["ended"] = c.get("ended") or now
            time.sleep(wait)

    def _follow(self, pid):
        """Read the feed until the daemon closes it. Returns how long to wait before trying again."""
        import socket as _socket
        with _socket.socket(_socket.AF_UNIX, _socket.SOCK_STREAM) as so:
            so.settimeout(5)
            so.connect(daemon_socket(self.namespace))
            so.sendall(b'{"method":"cursor_feed"}\n')
            stream = so.makefile("rb")
            ack = json.loads(stream.readline() or b"{}")
            if not ack.get("ok"):
                self.why, self.refused_by = ack.get("error") or "no cursor feed", pid
                return FEED_RETRY
            so.settimeout(None)
            with self.lock:
                self.cursors, self.live, self.why = {}, True, None
            for line in stream:
                try:
                    self._event(json.loads(line))
                except (ValueError, KeyError, TypeError):
                    continue
        return 3

    def _event(self, ev):
        kind = ev.get("type")
        n = ev.get("cursor")
        at = (ev.get("at_ms") or time.time() * 1000) / 1000.0
        with self.lock:
            c = self.cursors.setdefault(n, {"n": n, "label": None, "label_visible": True, "window_id": None,
                                            "enabled": True, "pressed": False, "halo": None, "track": None,
                                            "active": 0.0, "ended": None, "clicks": [], "action": None, "events": []})
            if kind == "state":
                for k in ("label", "label_visible", "window_id", "enabled", "pressed"):
                    c[k] = ev.get(k, c[k])
                c["halo"] = ((ev.get("look") or {}).get("halo") or {}).get("rgb") or c["halo"]
                if ev.get("track"):
                    c["track"] = dict(ev["track"], at=at)
            elif kind == "move":
                c["track"], c["active"] = dict(ev["track"], at=at), at
            elif kind == "click":
                c["clicks"] = [k for k in c["clicks"] if at - k[0] < CLICK_SHOWN] + [(at, ev["x"], ev["y"])]
                c["active"] = at
            elif kind == "press":
                c["pressed"] = bool(ev.get("pressed"))
            elif kind == "window":
                c["window_id"] = ev.get("window_id")
            elif kind == "action":
                c["active"] = at
                if ev.get("phase") == "begin":
                    c["action"] = ev.get("action")
                    if ev.get("action") not in FEED_QUIET:
                        c["events"] = (c["events"] + [{"time": at, "tool": ev.get("action"), "what": feed_what(ev)}])[-12:]
            elif kind == "label":
                c["label"], c["label_visible"] = ev.get("label"), ev.get("visible", True)
            elif kind == "enabled":
                c["enabled"] = bool(ev.get("enabled"))
            elif kind == "look":
                c["halo"] = ((ev.get("look") or {}).get("halo") or {}).get("rgb") or c["halo"]
            elif kind == "ended":
                c["ended"] = at

    def snapshot(self):
        with self.lock:
            return [dict(c, feed=self.namespace, clicks=list(c["clicks"]), events=list(c["events"]))
                    for c in self.cursors.values()]


FEED_QUIET = ("idle", "observe")  # reads, like the tap's QUIET tools: left out of the action list
FEED_DELIVERY = {"background": "background", "foreground": "foreground"}
FEED_TARGET = {"ax": "by UI element", "pixel": "by position", "browser": "in a web page", "desktop": "on the desktop"}


def feed_what(ev):
    """A few words about an action the feed reported: how it was delivered and what it aimed at."""
    return " · ".join(w for w in (FEED_DELIVERY.get(ev.get("delivery")), FEED_TARGET.get(ev.get("target"))) if w)


FEEDS = [CursorFeed(ns) for ns in FEED_NAMESPACES]


class PersonLink:
    """The person's own connection to one patched daemon (methods control_state and human_*). It never
    names a session: the daemon gives the connection a session of its own and marks every call
    human-origin, so no agent cursor is drawn for it and the cursor feed never shows it."""

    def __init__(self, namespace):
        self.namespace = namespace
        self.lock = threading.Lock()
        self.stream = None
        self.sock = None
        self.checked = (None, None)   # (daemon pid, has the methods)
        self.cache = (0.0, [])        # (time, control_state held list)
        self.agents_cache = (0.0, []) # (time, agent_windows list)

    def _connect(self):
        import socket as _socket
        so = _socket.socket(_socket.AF_UNIX, _socket.SOCK_STREAM)
        so.settimeout(30)
        so.connect(daemon_socket(self.namespace))
        self.sock, self.stream = so, so.makefile("rb")

    def ask(self, method, **kw):
        """One request on the person's connection; reconnects once if the daemon restarted."""
        line = (json.dumps(dict(method=method, **kw)) + "\n").encode()
        with self.lock:
            for attempt in (0, 1):
                try:
                    if self.sock is None:
                        self._connect()
                    self.sock.sendall(line)
                    reply = self.stream.readline()
                    if not reply:
                        raise ConnectionError("daemon closed the connection")
                    return json.loads(reply)
                except (OSError, ValueError, ConnectionError):
                    self.close_locked()
                    if attempt:
                        raise

    def close_locked(self):
        try:
            if self.sock:
                self.sock.close()
        except OSError:
            pass
        self.sock = self.stream = None

    def supported(self):
        """Whether this namespace's daemon has the takeover methods (asked once per daemon)."""
        pid = daemon_pid(self.namespace)
        if not pid:
            return False
        if self.checked[0] != pid:
            try:
                ok = bool(self.ask("control_state").get("ok"))
            except Exception:
                ok = False
            self.checked = (pid, ok)
        return self.checked[1]

    def held(self):
        t, held = self.cache
        if time.time() - t > 0.2:
            try:
                held = (self.ask("control_state").get("result") or {}).get("held") or []
            except Exception:
                held = []
            self.cache = (time.time(), held)
        return held

    def control(self, action, pid, wid):
        r = self.ask("human_" + action, args={"pid": pid, "window_id": wid})
        self.cache = (0.0, [])
        return r

    def agent_windows(self):
        """Where each agent works now, with the tag its proxy's starter gave it (daemons that have the method)."""
        t, windows = self.agents_cache
        if time.time() - t > 0.2:
            try:
                r = self.ask("agent_windows")
                windows = ((r.get("result") or {}).get("windows") or []) if r.get("ok") else []
            except Exception:
                windows = []
            self.agents_cache = (time.time(), windows)
        return windows

    def call(self, name, args):
        """(structuredContent, error text) of one tool call as the person."""
        r = self.ask("human_call", name=name, args=args)
        if not r.get("ok"):
            return None, r.get("error") or "the daemon refused"
        res = r.get("result") or {}
        sc = res.get("structuredContent") or {}
        if res.get("isError"):
            text = " ".join(c.get("text", "") for c in res.get("content") or [] if c.get("type") == "text")
            return sc, text or "refused"
        return sc, None


# Two connections per daemon, each its own person session: one acts (takeover frames, clicks, keys,
# touch/take/release; closing it hands back what it held), one looks (display-only frames, state).
# A slow click then never stalls the picture.
LINKS = {ns: PersonLink(ns) for ns in FEED_NAMESPACES}
LOOKS = {ns: PersonLink(ns) for ns in FEED_NAMESPACES}


class Takeover:
    """The frame the person operates on while they hold a window: a PNG read in their own session,
    with the capture_id their next click must name. A click is accepted only on the frame the page
    showed (same seq) and only once, since the daemon consumes the capture; then a new frame comes."""

    def __init__(self):
        self.lock = threading.Lock()
        self.want = None      # (namespace, pid, window_id)
        self.wanted_at = 0.0
        self.frame = None     # the latest frame
        self.recent = {}      # seq -> frame, the last few: the page may still show one of them
        self.seq = 0
        self.error = None
        self.kick = threading.Event()

    def look_at(self, ns, pid, wid):
        with self.lock:
            if self.want != (ns, pid, wid):
                self.frame, self.recent = None, {}
            self.want, self.wanted_at = (ns, pid, wid), time.time()

    def meta(self, ns, pid, wid):
        with self.lock:
            f = self.frame
            if not f or (f["ns"], f["pid"], f["window_id"]) != (ns, pid, wid):
                return None
            return {k: v for k, v in f.items() if k not in ("png", "capture_id")}

    def png(self, seq):
        with self.lock:
            f = self.recent.get(seq) or self.frame
            return f and f["png"]

    def grab(self, ns, pid, wid):
        out = os.path.join(CACHE, "takeover-%d.png" % os.getpid())
        sc, err = LINKS[ns].call("get_window_state", {
            "pid": pid, "window_id": wid, "max_elements": 1, "max_depth": 1, "max_dimension": 1600,
            "screenshot_out_file": out})
        if err or not sc or not sc.get("capture_id"):
            with self.lock:
                self.error = (err or "no capture_id in the frame").split("\n")[0][:200]
            return
        with open(sc.get("screenshot_file_path") or out, "rb") as f:
            png = f.read()
        with self.lock:
            if self.want != (ns, pid, wid):
                return
            self.seq += 1
            self.error = None
            self.frame = {"seq": self.seq, "png": png, "capture_id": sc["capture_id"], "used": False,
                          "ns": ns, "pid": pid, "window_id": wid, "time": time.time(),
                          "w": sc.get("screenshot_width"), "h": sc.get("screenshot_height"),
                          "bounds": sc.get("window_bounds")}
            self.recent[self.seq] = self.frame
            for old in [k for k in self.recent if k <= self.seq - 4]:
                del self.recent[old]

    def loop(self):
        while True:
            with self.lock:
                want, wanted_at = self.want, self.wanted_at
            if not want or time.time() - wanted_at > 3:
                self.kick.wait(0.25)
                self.kick.clear()
                continue
            try:
                self.grab(*want)
            except Exception as e:
                with self.lock:
                    self.error = str(e)
            self.kick.wait(TAKEOVER_REFRESH)
            self.kick.clear()

    def click(self, seq, fx, fy, button, count):
        """The person's click at (fx, fy) of frame `seq`, as fractions of the picture."""
        with self.lock:
            f = self.recent.get(seq)
            if not f or f["used"]:
                return {"stale": True}
            f["used"] = True
            ns, pid, wid, capture = f["ns"], f["pid"], f["window_id"], f["capture_id"]
            x, y = fx * f["w"], fy * f["h"]
        args = {"pid": pid, "window_id": wid, "capture_id": capture, "x": round(x, 1), "y": round(y, 1)}
        if button in ("right", "middle"):
            args["button"] = button
        if count == 2:
            args["count"] = 2
        sc, err = LINKS[ns].call("click", args)
        LOOKS[ns].cache = (0.0, [])
        self.kick.set()
        return {"ok": not err, "error": err and err[:300], "code": (sc or {}).get("code")}

    def other_input(self, kind, body):
        with self.lock:
            f = self.frame
            if not f:
                return {"stale": True}
            ns, pid, wid, w, h = f["ns"], f["pid"], f["window_id"], f["w"], f["h"]
        at = {"pid": pid, "window_id": wid}
        if kind == "text":
            text = str(body.get("text") or "")[:2000]
            sc, err = LINKS[ns].call("type_text", dict(at, text=text))
            if err and "no_focused_text_input" in err + json.dumps(sc or {}):
                # No text field has focus, so the driver will not type into the window. The person sees it,
                # so send the keystrokes themselves, as their keyboard would.
                strokes = as_keystrokes(text)
                if strokes is None:
                    err = "No text field is focused in the window, and typing only goes into one. Click where it should go first."
                else:
                    err = None
                    for key, shift in strokes:
                        if shift:
                            sc, err = LINKS[ns].call("hotkey", dict(at, keys=["shift", key]))
                        else:
                            sc, err = LINKS[ns].call("press_key", dict(at, key=key))
                        if err:
                            break
        elif kind == "key":
            mods = [m for m in body.get("modifiers") or [] if m in ("cmd", "ctrl", "option", "shift")]
            if mods:
                sc, err = LINKS[ns].call("hotkey", dict(at, keys=mods + [str(body.get("key"))]))
            else:
                sc, err = LINKS[ns].call("press_key", dict(at, key=str(body.get("key"))))
        elif kind == "scroll":
            sc, err = LINKS[ns].call("scroll", dict(at, direction=body.get("direction"),
                                                    amount=int(body.get("amount") or 3),
                                                    x=round(float(body["fx"]) * w, 1),
                                                    y=round(float(body["fy"]) * h, 1)))
        else:
            return {"ok": False, "error": "unknown input"}
        LOOKS[ns].cache = (0.0, [])
        self.kick.set()
        return {"ok": not err, "error": err and err[:300]}


TAKEOVER = Takeover()


# The keys of a US keyboard (the driver's key names are US key positions) and what shift makes of them.
US_PLAIN = set("abcdefghijklmnopqrstuvwxyz0123456789-=[]\\;',./`")
US_SHIFTED = {"!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
              "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", '"': "'", "<": ",", ">": ".", "?": "/",
              "~": "`"}


def as_keystrokes(text):
    """(key, shift) for each character of `text` on a US keyboard, or None if one has no key."""
    out = []
    for ch in text:
        if ch in " \n\t":
            out.append(({" ": "space", "\n": "return", "\t": "tab"}[ch], False))
        elif ch in US_PLAIN:
            out.append((ch, False))
        elif ch.isascii() and ch.isalpha():
            out.append((ch.lower(), True))
        elif ch in US_SHIFTED:
            out.append((US_SHIFTED[ch], True))
        else:
            return None
    return out


def feed_cursors():
    """Every cursor the feeds know, the most recently active first."""
    out = [c for f in FEEDS for c in f.snapshot()]
    return sorted(out, key=lambda c: c["active"], reverse=True)


def same_label(a, b):
    norm = lambda s: " ".join(str(s or "").split()).casefold()
    return bool(a) and norm(a) == norm(b)


_window_pids = {"time": 0.0, "map": {}}


def pid_of_window(wid):
    """The pid owning a window, from list_windows (cached for two seconds)."""
    if time.time() - _window_pids["time"] > 2 or wid not in _window_pids["map"]:
        sc, _ = DRIVER.call("list_windows", {})
        _window_pids["map"] = {w.get("window_id"): w.get("pid") for w in (sc or {}).get("windows", [])}
        _window_pids["time"] = time.time()
    return _window_pids["map"].get(wid)


class Frames:
    """Keeps capturing the window the page is looking at, while a page is open."""

    def __init__(self):
        self.lock = threading.Lock()
        self.want = None        # (pid, window_id or None)
        self.wanted_at = 0.0
        self.busy = False
        self.frame = None       # the latest picture and what it shows
        self.error = None
        self.seq = 0
        self.main = {}          # pid -> (time, window_id): the window to show when only an app was named
        self.link = None        # the person's link to the agent's daemon, when it has one

    def look_at(self, pid, wid, busy, link=None):
        with self.lock:
            self.want, self.wanted_at, self.busy, self.link = (pid, wid), time.time(), busy, link

    def meta(self):
        with self.lock:
            if not self.frame:
                return None
            return {k: v for k, v in self.frame.items() if k != "jpeg"}

    def jpeg(self):
        with self.lock:
            return self.frame and self.frame["jpeg"]

    def main_window(self, pid):
        hit = self.main.get(pid)
        if hit and time.time() - hit[0] < 3:
            return hit[1]
        sc, _ = DRIVER.call("list_windows", {"pid": pid})
        wins = [w for w in (sc or {}).get("windows", []) if w.get("layer", 0) == 0 and w.get("is_on_screen", True)]
        area = lambda w: (w.get("bounds") or {}).get("width", 0) * (w.get("bounds") or {}).get("height", 0)
        wins = [w for w in wins if area(w) > 2500]
        wid = max(wins, key=area)["window_id"] if wins else None
        self.main[pid] = (time.time(), wid)
        return wid

    def grab(self, pid, wid):
        wid = wid or self.main_window(pid)
        if not wid:
            with self.lock:
                self.error = "This app has no window to show right now"
            return
        out = os.path.join(CACHE, "frame-%d.jpg" % os.getpid())
        # Through the person's own link when there is one: the agent's gate never pauses it.
        sc, err = (self.link.call if self.link else DRIVER.call)("get_window_state", {
            "pid": pid, "window_id": wid, "include_accessibility_tree": False, "display_only": True,
            # Native (Retina) pixels: cua-driver otherwise caps a screenshot's long edge near 1366 for models,
            # which the focus view then has to scale up.
            "screenshot_format": "jpeg", "max_image_dimension": 0, "max_dimension": 2400, "screenshot_quality": 90,
            "screenshot_out_file": out})
        if err:
            with self.lock:
                self.error = err.strip().split("\n")[0][:200]
            return
        try:
            with open(sc.get("screenshot_file_path") or out, "rb") as f:
                jpeg = f.read()
        except OSError as e:
            with self.lock:
                self.error = str(e)
            return
        with self.lock:
            self.seq += 1
            self.error = None
            self.frame = {"seq": self.seq, "jpeg": jpeg, "time": time.time(), "pid": pid, "window_id": wid,
                          "bounds": sc.get("window_bounds"), "w": sc.get("screenshot_width"),
                          "h": sc.get("screenshot_height"), "app": sc.get("app_name"), "title": sc.get("window_title")}

    def loop(self):
        while True:
            with self.lock:
                want, wanted_at, busy = self.want, self.wanted_at, self.busy
            if not want or time.time() - wanted_at > 3:  # nobody is looking
                time.sleep(0.25)
                continue
            t0 = time.time()
            try:
                self.grab(*want)
            except Exception as e:
                with self.lock:
                    self.error = str(e)
            time.sleep(max(0.03, 1.0 / (FPS_BUSY if busy else FPS_IDLE) - (time.time() - t0)))


FRAMES = Frames()


# ───────────────────────── agents ─────────────────────────

def alive(pid):
    try:
        os.kill(int(pid), 0)
        return True
    except PermissionError:
        return True
    except (ProcessLookupError, ValueError, TypeError, OverflowError):
        return False


def iso_time(s):
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


def describe(tool, args):
    """A few words about an action. Never the text being typed (same rule as cua-mcp-tap)."""
    if tool in ("type_text", "set_value", "browser_type", "clipboard_write"):
        text = args.get("text", args.get("value"))
        return count(len(text), "character") if isinstance(text, str) else ""
    if tool == "run_steps" and isinstance(args.get("steps"), list):
        names = [str(s.get("tool")) for s in args["steps"] if isinstance(s, dict)]
        return "%s: %s" % (count(len(names), "step"), ", ".join(names[:6]) + ("…" if len(names) > 6 else ""))
    for key in ("keys", "key", "app", "bundle_id", "name", "menu_path", "direction", "url", "action"):
        v = args.get(key)
        if isinstance(v, list):
            v = " ".join(str(x) for x in v)
        if isinstance(v, (str, int, float)) and str(v):
            return str(v)[:60]
    if args.get("element_token"):
        return "[%s]" % str(args["element_token"]).rsplit(":", 1)[-1]
    if isinstance(args.get("x"), (int, float)) and isinstance(args.get("y"), (int, float)):
        return "(%g, %g)" % (args["x"], args["y"])
    return ""


def window_of(args):
    where = args.get("target") if isinstance(args.get("target"), dict) else {}
    pid = where.get("pid", args.get("pid"))
    wid = where.get("window_id", args.get("window_id"))
    if not isinstance(pid, int) or pid <= 0:
        return None, None
    return pid, wid if isinstance(wid, int) else None


CUA_TOOL = re.compile(r"^mcp__cua[-_]driver__(.+)$")
QUIET = ("get_", "list_", "check_", "describe", "health", "set_agent_cursor", "set_config", "start_session",
         "end_session", "verify_state", "zoom", "page", "parse_visual_regions")


def claude_session(pid):
    try:
        with open(os.path.join(HOME, ".claude", "sessions", "%d.json" % int(pid))) as f:
            return json.load(f)
    except Exception:
        return None


def claude_transcript(session_id, cwd):
    if not session_id:
        return None
    if cwd:
        p = os.path.join(HOME, ".claude", "projects", re.sub(r"[^A-Za-z0-9]", "-", cwd), session_id + ".jsonl")
        if os.path.exists(p):
            return p
    hits = glob.glob(os.path.join(HOME, ".claude", "projects", "*", session_id + ".jsonl"))
    return hits[0] if hits else None


_recent = {"time": 0, "list": []}


def recent_transcripts(now):
    """Claude Code transcripts written within RECENT, looked up at most every 10 seconds."""
    if now - _recent["time"] > 10:
        paths = []
        for p in glob.glob(os.path.join(HOME, ".claude", "projects", "*", "*.jsonl")):
            try:
                if now - os.path.getmtime(p) <= RECENT:
                    paths.append(p)
            except OSError:
                pass
        _recent.update(time=now, list=paths)
    return _recent["list"]


_titles = {}


def transcript_title(path):
    """A Claude Code session's name, read from its transcript: the one the person gave it (/rename: its custom-title
    and agent-name entries) over the one Claude Code made up for it (its ai-title entries). The latest of each wins."""
    try:
        size = os.path.getsize(path)
    except OSError:
        return None
    hit = _titles.get(path)
    if hit and hit[0] == size:
        return hit[1]
    title = made_up = None
    try:
        with open(path, "rb") as f:
            for line in f:
                if b'"custom-title"' in line or b'"agent-name"' in line or b'"ai-title"' in line:
                    try:
                        e = json.loads(line)
                    except ValueError:
                        continue
                    if e.get("type") == "ai-title":
                        made_up = e.get("aiTitle") or made_up
                    else:
                        title = e.get("customTitle") or e.get("agentName") or title
    except OSError:
        pass
    title = title or made_up
    _titles[path] = (size, title)
    return title


_last_cua = {}


def last_cua_call(path):
    """The latest cua-driver call in a Claude transcript that named a window, plus recent actions."""
    try:
        size = os.path.getsize(path)
    except OSError:
        return None
    hit = _last_cua.get(path)
    if hit and hit[0] == size:
        return hit[1]
    with open(path, "rb") as f:
        f.seek(max(0, size - (2 << 20)))
        lines = f.read().split(b"\n")
    found, events = None, []
    for raw in reversed(lines):
        if b"mcp__cua" not in raw:
            continue
        try:
            e = json.loads(raw)
        except Exception:
            continue
        if e.get("isSidechain"):
            continue
        for b in reversed((e.get("message") or {}).get("content") or []):
            if not isinstance(b, dict) or b.get("type") != "tool_use":
                continue
            m = CUA_TOOL.match(b.get("name") or "")
            if not m:
                continue
            tool, args = m.group(1), b.get("input") if isinstance(b.get("input"), dict) else {}
            t = iso_time(e.get("timestamp")) or 0
            pid, wid = window_of(args)
            steps = args.get("steps") if tool == "run_steps" and isinstance(args.get("steps"), list) else []
            for step in steps:
                if isinstance(step, dict) and isinstance(step.get("args"), dict):
                    spid, swid = window_of(step["args"])
                    if spid:
                        pid, wid = spid, swid
            if len(events) < 12 and not tool.startswith(QUIET):
                events.append({"time": t, "tool": tool, "what": describe(tool, args), "session": args.get("session")})
            if not found and pid:
                found = {"time": t, "tool": tool, "session": args.get("session"), "pid": pid, "window_id": wid}
        if found and len(events) >= 12:
            break
    result = dict(found, events=list(reversed(events))) if found else None
    _last_cua[path] = (size, result)
    return result


_rollouts = {}


def codex_rollout(pid, cwd):
    """The rollout file of a running Codex process: same folder, started after the process."""
    key = (pid, cwd)
    hit = _rollouts.get(key)
    if hit and time.time() - hit[0] < 10:
        return hit[1]
    try:
        lstart = subprocess.run(["ps", "-o", "lstart=", "-p", str(pid)], capture_output=True, text=True,
                                timeout=2).stdout.strip()
        started = time.mktime(time.strptime(lstart, "%a %b %d %H:%M:%S %Y"))
    except Exception:
        started = 0
    best = None
    for day in (0, 1):
        folder = time.strftime("%Y/%m/%d", time.localtime(time.time() - day * 86400))
        for f in glob.glob(os.path.join(HOME, ".codex", "sessions", folder, "rollout-*.jsonl")):
            try:
                if os.path.getmtime(f) < started:
                    continue
                with open(f) as fh:
                    meta = json.loads(fh.readline()).get("payload") or {}
            except Exception:
                continue
            if cwd and meta.get("cwd") != cwd:
                continue
            if (iso_time(meta.get("timestamp")) or 0) < started - 10:
                continue
            if best is None or os.path.getmtime(f) > os.path.getmtime(best):
                best = f
    _rollouts[key] = (time.time(), best)
    return best


_agents = {"time": 0, "list": []}


def agents():
    """Agents that have worked a window recently, the most recently busy first."""
    if time.time() - _agents["time"] < 0.4:
        return _agents["list"]
    now = time.time()
    found = {}
    for f in glob.glob(os.path.join(STATE_DIR, "*.json")):
        try:
            with open(f) as fh:
                s = json.load(fh)
        except Exception:
            continue
        ended = s.get("ended")
        if not ended and not alive(s.get("tap_pid")):
            ended = os.path.getmtime(f)  # the tap was killed before it could say so
        if ended and now - ended > KEEP_ENDED:
            try:
                os.remove(f)
            except OSError:
                pass
            continue
        if not s.get("last") or now - (s.get("busy") or 0) > RECENT:
            continue
        a = dict(s, id="tap-%d" % s["tap_pid"], tapped=True, ended=ended)
        old = found.get(s.get("agent_pid"))
        if not old or (a.get("busy") or 0) > (old.get("busy") or 0):
            found[s.get("agent_pid")] = a
    # Claude Code sessions whose cua-driver doesn't go through the tap: read the transcript instead.
    live_ids = set()
    for f in glob.glob(os.path.join(HOME, ".claude", "sessions", "*.json")):
        try:
            with open(f) as fh:
                cs = json.load(fh)
        except Exception:
            continue
        pid = cs.get("pid")
        if not pid or not alive(pid):
            continue
        live_ids.add(cs.get("sessionId"))
        # A task the app started itself shows under its tasks while it runs.
        if pid in found or cs.get("cwd") == APP_AGENTS_DIR:
            continue
        path = claude_transcript(cs.get("sessionId"), cs.get("cwd"))
        if not path or now - os.path.getmtime(path) > RECENT:
            continue
        hit = last_cua_call(path)
        if not hit or now - hit["time"] > RECENT:
            continue
        found[pid] = {"id": "claude-%d" % pid, "agent": "claude", "agent_pid": pid, "busy": hit["time"],
                      "last": {k: hit[k] for k in ("time", "tool", "session", "pid", "window_id")},
                      "cursor": None, "events": hit["events"], "tapped": False, "cwd": cs.get("cwd"),
                      "claude_session_id": cs.get("sessionId")}
    # Claude Code sessions that have ended: their session file goes with the process, their transcript stays.
    # One that used cua-driver within RECENT is still listed, as finished, so it can be read back.
    seen = live_ids | {a.get("claude_session_id") for a in found.values()}
    for path in recent_transcripts(now):
        sid = os.path.basename(path)[: -len(".jsonl")]
        # Tasks the app started are the app's to list, ended or not; after the app restarts they are not terminal sessions.
        if sid in seen or os.path.dirname(path) == APP_TRANSCRIPTS:
            continue
        hit = last_cua_call(path)
        if not hit or now - hit["time"] > RECENT:
            continue
        found["claude-" + sid] = {"id": "claude-" + sid, "agent": "claude", "agent_pid": None, "busy": hit["time"],
                                  "last": {k: hit[k] for k in ("time", "tool", "session", "pid", "window_id")},
                                  "cursor": None, "events": hit["events"], "tapped": False,
                                  "claude_session_id": sid, "transcript": path, "title": transcript_title(path),
                                  "ended": os.path.getmtime(path)}
    # Sessions only the cursor feed knows: no tap, no transcript this server can read.
    known = [(a.get("last") or {}).get("session") for a in found.values()]
    for c in feed_cursors():
        if not c["window_id"] or not c["active"] or now - c["active"] > RECENT:
            continue
        if any(same_label(c["label"], k) for k in known):
            continue
        if c.get("ended") and now - c["ended"] > KEEP_ENDED:
            continue
        pid = pid_of_window(c["window_id"])
        if not pid:
            continue
        key = "feed-%s-%s" % (c["feed"], c["n"])
        found[key] = {"id": key, "agent": "cua", "agent_pid": None, "busy": c["active"], "feed_only": True,
                      "last": {"time": c["active"], "tool": c.get("action"), "session": c["label"], "pid": pid,
                               "window_id": c["window_id"]},
                      "cursor": None, "events": c["events"], "tapped": False, "ended": c.get("ended")}
    # Agents still at work first, then finished runs; the most recently busy first within each.
    out = sorted(found.values(), key=lambda a: (not a.get("ended"), a.get("busy") or 0), reverse=True)
    for a in out:
        a["label"], a["color"] = label_of(a)
    _agents.update(time=now, list=out)
    return out


def label_of(a):
    session = (a.get("last") or {}).get("session") or ""
    m = re.search(r"-(\d)$", session)
    color = PALETTE.get(m.group(1), DEFAULT_COLOR) if m else DEFAULT_COLOR
    kind = a.get("agent") or "agent"
    name = NAMES.get(kind, kind)
    if a.get("feed_only"):
        return "cua-driver · %s" % (session or "unnamed session"), color
    if a.get("run"):  # started by the Raycast Agent command: …/20261208-142406-claude
        base = os.path.basename(a["run"])
        return "%s · Raycast %s:%s" % (name, base[9:11], base[11:13]), color
    if kind == "claude":
        cs = claude_session(a.get("agent_pid"))
        if cs and cs.get("name"):
            return "%s · %s" % (name, cs["name"]), color
        if a.get("title"):
            return "%s · %s" % (name, a["title"]), color
    return name, color


# ───────────────────────── conversations ─────────────────────────

REMINDER = re.compile(r"<system-reminder>.*?</system-reminder>", re.S)


def clean_user(text):
    text = REMINDER.sub("", text or "").strip()
    if not text:
        return None
    if text.startswith("<command-name>"):
        name = re.search(r"<command-name>(.*?)</command-name>", text, re.S)
        args = re.search(r"<command-args>(.*?)</command-args>", text, re.S)
        return ((name.group(1).strip() if name else "") + " " + (args.group(1).strip() if args else "")).strip() or None
    if text.startswith(("<local-command-stdout>", "<local-command-caveat>", "<task-notification>", "Caveat:")):
        return None
    text = re.sub(r"<pasted_content[^>]*>\s*", "[Pasted content]\n", text)
    return text.replace("</pasted_content>", "").strip()


# ───────────────────── the agent's own log, read the way the zenius sidebar shows its agents ─────────────────────
#
# A reader goes through one log in order and keeps what spans its entries: when the entry before
# was written (how long a stretch of thinking took), the calls still waiting for their results, the
# element names of the window snapshots the agent read (so a click on "s000000eb:3" reads
# Click button “Delete”), and whether a turn is going on. Its items are only ever added to: a result
# comes as an "_update" item naming its step, and the step's own item changes too, for a page that
# loads later. The panel draws each step with a mark for how it went, each stretch of thinking as
# "Thought for 23s" with what it was about, and "Thinking 12s" while the agent works between entries.

# The element kinds a step names, by their accessibility role.
ROLE_WORDS = {"AXButton": "button", "AXMenuItem": "menu item", "AXMenuBarItem": "menu", "AXTextField": "text field",
              "AXTextArea": "text area", "AXSearchField": "search field", "AXCheckBox": "checkbox", "AXRadioButton": "radio button",
              "AXLink": "link", "AXPopUpButton": "pop-up menu", "AXComboBox": "combo box", "AXTab": "tab",
              "AXRow": "row", "AXCell": "cell", "AXImage": "image", "AXStaticText": "text", "AXSlider": "slider",
              "AXWindow": "window", "AXDisclosureTriangle": "disclosure triangle", "AXMenuButton": "menu button"}
TREE_ROW = re.compile(r'\[(\d+)\] (AX\w+)(?: "([^"\n]*)"| \(([^)\n]*)\))?')
SNAPSHOT = re.compile(r'"snapshot_id"\s*:\s*"(s[0-9a-f]+)"')
STOPPED = re.compile(r"interrupted|doesn't want to proceed|was cancell?ed|turn was cancell?ed", re.I)
# cua-driver's tools as a person would say them. Never the text typed (the tap's rule too).
VERBS = {"click": "Click", "double_click": "Double-click", "right_click": "Right-click", "move_cursor": "Move cursor",
         "type_text": "Type", "set_value": "Fill in", "press_key": "Press", "hotkey": "Press", "scroll": "Scroll",
         "drag": "Drag", "invoke_menu": "Choose", "launch_app": "Open", "kill_app": "Quit",
         "bring_to_front": "Bring to front", "set_window_frame": "Resize window", "get_window_state": "Look at window",
         "get_desktop_state": "Look at desktop", "list_windows": "List windows", "list_apps": "List apps", "zoom": "Zoom in",
         "verify_state": "Check result", "page": "Read page", "run_steps": "Run steps", "run_script": "Run script",
         "start_session": "Start session", "end_session": "End session", "get_session": "Check session",
         "get_browser_state": "Look at page", "browser_prepare": "Prepare browser", "browser_click": "Click in page",
         "browser_type": "Type in page", "browser_navigate": "Go to", "browser_pointer": "Move pointer in page",
         "clipboard_read": "Read clipboard", "clipboard_write": "Copy", "get_accessibility_tree": "Read UI tree",
         "check_permissions": "Check permissions", "get_guide": "Read guide", "get_screen_size": "Read screen size",
         "get_cursor_position": "Read cursor position", "agent_display": "Agent display", "health_report": "Health check"}
# Claude Code's own tools: the verb before what the call names (Bash says it in its description).
BUILTIN_VERBS = {"Read": "Read", "Edit": "Edit", "MultiEdit": "Edit", "Write": "Write", "NotebookEdit": "Edit",
                 "Grep": "Search", "Glob": "Find files", "WebSearch": "Search the web", "WebFetch": "Read web page", "Agent": "Delegate",
                 "Task": "Delegate", "Skill": "Use skill", "TodoWrite": "Update todos", "AskUserQuestion": "Ask the user"}
AGY_VERBS = {"read_file": "Read", "view_file": "Read", "write_file": "Write", "edit_file": "Edit", "list_dir": "List folder",
             "search_web": "Search the web", "read_url_content": "Read web page", "grep_search": "Search", "find_by_name": "Find files",
             "update_steps": "Update steps", "schedule": "Schedule", "manage_task": "Manage task"}
# Codex's code mode: what its script calls, in words (never a command's text).
CODEX_TOOLS = {"exec_command": "Run command", "write_stdin": "Send input to command", "view_image": "View image", "apply_patch": "Edit files",
               "clock__curr_time": "Check the time"}
HIDDEN_TOOLS = ("ToolSearch",)  # Claude Code loading its own tools: no step, as in the zenius sidebar


def short_path(p):
    """~/a/b/c/d.md reads …/c/d.md."""
    if p.startswith(HOME):
        p = "~" + p[len(HOME):]
    parts = p.split("/")
    return p if len(parts) <= 3 or " " in p.strip() else "…/" + "/".join(parts[-2:])


def exec_label(body):
    """A Codex code-mode script by what it calls: Run 3 commands, Search the web “…”."""
    calls = re.findall(r"\btools\.(\w+)\s*\(", body)
    cua = list(dict.fromkeys(re.findall(r"mcp__cua_driver__(\w+)", body)))
    if cua:
        return "Run script: " + ", ".join(dict.fromkeys(VERBS.get(x, x) for x in cua[:6])), True
    parts = []
    for name in dict.fromkeys(calls):
        n = calls.count(name)
        if name == "web__run":
            q = re.search(r"\bq\s*:\s*['\"]([^'\"]+)", body)
            parts.append("Search the web" + (" “%s”" % one_line(q.group(1), 40) if q else ""))
        elif name == "exec_command":
            parts.append("Run %d commands" % n if n > 1 else "Run command")
        else:
            parts.append(CODEX_TOOLS.get(name, name))
    return (", ".join(parts[:4]) or "Run script"), False


def count(n, word):
    """"1 character", "5 characters"."""
    return "%d %s%s" % (n, word, "" if n == 1 else "s")


def one_line(text, n=140):
    line = " ".join(str(text or "").split())
    return line if len(line) <= n else line[: n - 1] + "…"


def thought_title(text):
    """A stretch of thinking in one line: Codex's first bold heading, else its first sentence."""
    head = re.search(r"^\s*\*\*(.+?)\*\*\s*$", text, re.M)
    if head:
        return one_line(head.group(1))
    first = " ".join(next((p for p in re.split(r"\n\s*\n", text) if p.strip()), "").split())
    m = re.match(r"(.+?[.!?。！？])(?=\s|$)", first)
    return one_line(m.group(1) if m else first)


class Names:
    """The element names in the window snapshots an agent read, for its later clicks by token."""

    def __init__(self):
        self.snaps = {}

    def learn(self, text):
        snap = tree = None
        try:
            j = json.loads(text)
            if isinstance(j, dict):
                snap, tree = j.get("snapshot_id"), j.get("tree_markdown")
        except (TypeError, ValueError):
            m = SNAPSHOT.search(text or "")  # agy shows a result as text
            snap, tree = (m.group(1), text) if m else (None, None)
        if not snap or not isinstance(tree, str):
            return
        self.snaps[snap] = {int(i): (role, q or d) for i, role, q, d in TREE_ROW.findall(tree)}
        while len(self.snaps) > 40:
            self.snaps.pop(next(iter(self.snaps)))

    def of(self, token):
        snap, _, idx = str(token).rpartition(":")
        role, name = self.snaps.get(snap, {}).get(int(idx), (None, None)) if idx.isdigit() else (None, None)
        kind = ROLE_WORDS.get(role, "")
        if name and name.strip():
            return ("%s “%s”" % (kind, one_line(name, 40))) if kind else "“%s”" % one_line(name, 40)
        return kind or ("item %s" % idx if idx.isdigit() else "")


def cua_label(tool, args, names):
    """A cua-driver call in a few words: Click button “7”, Type 5 characters, Choose File › Save."""
    args = args if isinstance(args, dict) else {}
    verb = VERBS.get(tool, tool or "")
    target = names.of(args["element_token"]) if args.get("element_token") else ""
    if tool in ("type_text", "set_value", "browser_type", "clipboard_write"):
        text = args.get("text", args.get("value"))
        words = verb + (" " + count(len(text), "character") if isinstance(text, str) else "")
        return words + (" in " + target if target else "")
    if tool == "run_steps" and isinstance(args.get("steps"), list):
        parts = [cua_label(s.get("tool"), s.get("args"), names) for s in args["steps"] if isinstance(s, dict)]
        if len(parts) == 1:
            return parts[0]
        return "%d steps: %s" % (len(parts), ", ".join(parts[:3]) + ("…" if len(parts) > 3 else ""))
    if target:
        return verb + " " + target
    if isinstance(args.get("path"), list):
        return verb + " " + " › ".join(str(p) for p in args["path"])
    keys = args.get("keys", args.get("key"))
    if keys:
        return verb + " " + ("+".join(str(k) for k in keys) if isinstance(keys, list) else str(keys))
    for key in ("app", "name", "bundle_id", "url", "query", "direction", "action", "topic"):
        v = args.get(key)
        if isinstance(v, (str, int, float)) and str(v):
            return verb + " " + one_line(v, 60)
    if isinstance(args.get("x"), (int, float)) and isinstance(args.get("y"), (int, float)):
        return verb + " (%g, %g)" % (args["x"], args["y"])
    return verb


def cua_outcome(texts, is_error):
    """(status, detail) of a cua-driver call from its result: done once it confirmed the effect,
    unconfirmed when it sent the input but couldn't see it work, noop when nothing seemed to happen."""
    joined = "\n".join(texts).strip()
    first = one_line(joined.split("\n")[0], 160)
    if is_error:
        return ("stopped" if STOPPED.search(joined) else "failed"), first
    for t in texts:
        try:
            j = json.loads(t)
        except (TypeError, ValueError):
            continue
        if isinstance(j, dict):
            effect = j.get("effect")
            if effect == "unverifiable":
                return "unconfirmed", one_line(j.get("hint"), 160)
            if effect == "suspected_noop":
                return "noop", one_line(j.get("hint") or (j.get("escalation") or {}).get("reason"), 160)
            if j.get("ok") is False or j.get("error"):
                return "failed", one_line(j.get("error") or first, 160)
            return "done", ""
    if re.search(r"\bfailed\b|^error\b|\brefused\b", first, re.I):
        return "failed", first
    return "done", ""


def step_item(name, args, t, names):
    """A tool call as one line of the steps' box."""
    args = args if isinstance(args, dict) else {}
    m = CUA_TOOL.match(name or "")
    if m:
        return {"role": "tool", "cua": True, "name": m.group(1), "what": cua_label(m.group(1), args, names), "time": t}
    short = (name or "").split("__")[-1]
    key = next((k for k in ("description", "file_path", "path", "pattern", "query", "url", "prompt", "skill")
                if isinstance(args.get(k), str) and args.get(k)), None)
    what = one_line(args[key].split("\n")[0], 300) if key else ""
    tip = what
    if key in ("file_path", "path"):
        tip = what if not what.startswith(HOME) else "~" + what[len(HOME):]
        what = short_path(what)
    verb = BUILTIN_VERBS.get(short, "" if short == "Bash" else short)
    return {"role": "tool", "cua": False, "name": short, "tip": tip,
            "what": (verb + " " + one_line(what, 90)).strip() or short, "time": t}


def texts_of(content):
    if isinstance(content, str):
        return [content]
    return [b.get("text", "") for b in content or [] if isinstance(b, dict) and b.get("type") in ("text", "input_text")]


class LogReader:
    """What spans one log's entries. Each kind of log has its reader below."""

    def __init__(self):
        self.last_t = None   # when the entry before this one was written
        self.calls = {}      # a call's id -> its step, until its result comes (in the order they began)
        self.names = Names()
        self.running = False  # a turn is going on (Codex's and agy's logs say so)
        self.n = 0

    def thought(self, text, t, ms=None):
        if ms is None and t and self.last_t and t >= self.last_t:
            ms = int((t - self.last_t) * 1000)
        text = (text or "").strip()
        if not text and (ms is None or ms < 1000):
            return []
        self.n += 1
        return [{"role": "thinking", "id": "t%d" % self.n, "text": text, "title": thought_title(text) if text else "",
                 "ms": ms, "time": t}]

    def begin(self, key, item):
        item.update(id=str(key), status="running", detail="", ms=None)
        self.calls[str(key)] = item
        return [item]

    def end(self, key, status, detail, t, ms=None):
        item = self.calls.pop(str(key), None)
        if not item:
            return []
        if ms is None and t and item.get("time") and t >= item["time"]:
            ms = int((t - item["time"]) * 1000)
        item.update(status=status, detail=detail or "", ms=ms)
        return [{"role": "_update", "id": item["id"], "status": status, "detail": detail or "", "ms": ms}]

    def stop_all(self, t):
        out = []
        for key in list(self.calls):
            out += self.end(key, "stopped", "", t)
        return out

    def live(self, working):
        """What the agent is doing now: a step that runs, else thinking since its last entry."""
        if not working:
            return None
        if self.calls:
            first = next(iter(self.calls.values()))
            return {"phase": "tool", "since": first.get("time"), "label": first.get("what")}
        return {"phase": "think", "since": self.last_t} if self.last_t else None


class ClaudeReader(LogReader):
    """A Claude Code transcript. Claude Code writes a message's thinking, words and calls when the
    message ends, which is when its first call starts; so a thought ends at its own entry's time and
    began at the entry before (the request that went out, or the result it read)."""

    def __call__(self, e):
        if e.get("isSidechain"):
            return []
        t = iso_time(e.get("timestamp"))
        try:
            return self.entry(e, t)
        finally:
            if t:
                self.last_t = t

    def entry(self, e, t):
        content = (e.get("message") or {}).get("content")
        if e.get("type") == "user":
            if e.get("isMeta"):
                return []
            if e.get("isCompactSummary"):
                return [{"role": "note", "text": "The earlier conversation was compacted into a summary here", "time": t}]
            if isinstance(content, list) and any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content):
                out = []
                for b in content:
                    if isinstance(b, dict) and b.get("type") == "tool_result":
                        out += self.result(b, t)
                return out
            if isinstance(content, str):
                text = content
            elif isinstance(content, list):
                text = "\n".join(b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text")
            else:
                text = ""
            text = clean_user(text)
            if text and text.startswith("[Request interrupted by user"):
                return self.stop_all(t) + [{"role": "note", "text": "The user interrupted this turn", "time": t}]
            return [{"role": "user", "text": text, "time": t}] if text else []
        if e.get("type") == "assistant" and isinstance(content, list):
            out = []
            for b in content:
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "text" and b.get("text", "").strip():
                    out.append({"role": "assistant", "text": b["text"], "time": t})
                elif b.get("type") in ("thinking", "redacted_thinking"):
                    out += self.thought(b.get("thinking"), t)
                elif b.get("type") == "tool_use" and b.get("name") not in HIDDEN_TOOLS:
                    out += self.begin(b.get("id"), step_item(b.get("name"), b.get("input"), t, self.names))
            return out
        return []

    def result(self, b, t):
        item = self.calls.get(str(b.get("tool_use_id")))
        if not item:
            return []
        texts = texts_of(b.get("content"))
        if item["cua"]:
            for text in texts:
                self.names.learn(text)
            status, detail = cua_outcome(texts, b.get("is_error"))
        elif b.get("is_error"):
            joined = "\n".join(texts)
            status, detail = ("stopped" if STOPPED.search(joined) else "failed"), one_line(joined.strip().split("\n")[0], 160)
        else:
            status, detail = "done", ""
        return self.end(item["id"], status, detail, t)


class CodexReader(LogReader):
    """A Codex rollout: its turns begin and end in it, and its reasoning comes with a summary or none."""

    def __call__(self, e):
        t = iso_time(e.get("timestamp"))
        try:
            return self.entry(e, t)
        finally:
            if t:
                self.last_t = t

    def entry(self, e, t):
        p = e.get("payload") or {}
        kind = (e.get("type"), p.get("type"))
        if kind == ("event_msg", "task_started"):
            self.running = True
            self.asked = t
            return []
        if kind in (("event_msg", "task_complete"), ("event_msg", "turn_aborted")):
            self.running = False
            return self.stop_all(t)
        if kind == ("response_item", "reasoning"):
            asked, self.asked = getattr(self, "asked", None), None
            ms = int((t - asked) * 1000) if t and asked and t >= asked else 0
            return self.thought("\n\n".join(s.get("text", "").strip() for s in p.get("summary") or []
                                            if isinstance(s, dict) and (s.get("text") or "").strip()), t, ms)
        if kind == ("event_msg", "item_completed"):
            it = p.get("item") or {}
            text = "\n".join(c.get("text", "") for c in it.get("content") or [] if isinstance(c, dict))
            if it.get("type") == "UserMessage" and text.strip():
                # Raycast runs put the house rules before the task; show the task.
                return [{"role": "user", "text": text.split("\n任务：", 1)[-1].strip(), "time": t}]
            if it.get("type") == "AgentMessage" and text.strip():
                return [{"role": "assistant", "text": text, "time": t}]
            return []
        if kind in (("event_msg", "user_message"), ("event_msg", "agent_message")) and p.get("message"):
            if p["type"] == "user_message":
                self.asked = t
            return [{"role": "user" if p["type"] == "user_message" else "assistant", "text": p["message"], "time": t}]
        if kind in (("response_item", "function_call"), ("response_item", "custom_tool_call")):
            body = p.get("input") or p.get("arguments") or ""
            if p.get("name") == "exec":  # Codex's code mode: the calls are inside the script
                what, cua = exec_label(body)
                item = {"role": "tool", "cua": cua, "name": "exec", "what": what, "time": t}
            else:
                try:
                    args = json.loads(body) if isinstance(body, str) else body
                except ValueError:
                    args = {}
                name = p.get("name") or ""
                if name.startswith("mcp__cua_driver__"):
                    name = "mcp__cua-driver__" + name[len("mcp__cua_driver__"):]
                item = step_item(name, args, t, self.names)
            return self.begin(p.get("call_id") or p.get("id"), item)
        if kind in (("response_item", "function_call_output"), ("response_item", "custom_tool_call_output")):
            key = str(p.get("call_id"))
            item = self.calls.get(key)
            self.asked = t  # the model is asked again with this result
            if not item:
                return []
            texts = texts_of(p.get("output"))
            first = one_line("\n".join(texts).strip().split("\n")[0], 160)
            if first.startswith("Script running"):
                return []  # still going: its output comes later
            if item["name"] == "exec":
                status, detail = ("failed", first) if first.startswith("Script failed") else ("done", "")
            elif item["cua"]:
                for text in texts:
                    self.names.learn(text)
                status, detail = cua_outcome(texts, False)
            else:
                status, detail = "done", ""
            return self.end(key, status, detail, t)
        return []


class AgyReader(LogReader):
    """agy's step transcript. Each step's time is when it began, so a thought's length is known once
    the step after it begins (an "_update" then gives it). Each tool call's result is the next
    result step, in order."""

    def __init__(self):
        super().__init__()
        self.open_thought = None

    def __call__(self, e):
        t = iso_time(e.get("created_at"))
        out = []
        if self.open_thought and t:
            th, self.open_thought = self.open_thought, None
            if t >= th["time"]:
                th["ms"] = int((t - th["time"]) * 1000)
                out.append({"role": "_update", "id": th["id"], "ms": th["ms"]})
        return out + self.entry(e, t)

    def entry(self, e, t):
        kind, content = e.get("type"), (e.get("content") or "").strip()
        if kind == "USER_INPUT" and content:
            self.running = True
            # agy wraps what was typed in <USER_REQUEST> next to metadata and settings notes; Raycast runs put
            # the house rules before the task. Show the request, and of a Raycast run only the task.
            m = re.search(r"<USER_REQUEST>(.*?)</USER_REQUEST>", content, re.S)
            text = (m.group(1) if m else content).split("\n任务：", 1)[-1].strip()
            return [{"role": "user", "text": text, "time": t}] if text else []
        if kind == "PLANNER_RESPONSE":
            out = []
            words = (e.get("thinking") or "").strip()
            if words:
                self.n += 1
                th = {"role": "thinking", "id": "t%d" % self.n, "text": words, "title": thought_title(words),
                      "ms": None, "time": t}
                if e.get("tool_calls"):  # its first call begins as it ends; an answer's end isn't written
                    self.open_thought = th
                out.append(th)
            if content:
                out.append({"role": "assistant", "text": content, "time": t})
            for call in e.get("tool_calls") or []:
                if isinstance(call, dict):
                    self.n += 1
                    out += self.begin("a%d" % self.n, self.agy_step(call, t))
            if not e.get("tool_calls"):
                self.running = False  # an answer with no calls ends the turn
            return out
        if kind == "GENERIC" and self.calls:
            key = next(iter(self.calls))
            item = self.calls[key]
            head = re.match(r"Created At: (\S+)\nCompleted At: (\S+)\n?", content)
            ms = None
            if head:
                a, b = iso_time(head.group(1)), iso_time(head.group(2))
                ms = int((b - a) * 1000) if a and b and b >= a else None
                content = content[head.end():]
            status = e.get("status")
            if status == "ERROR":
                return self.end(key, "failed", one_line(content.split("\n")[0], 160), t, ms)
            if status == "CANCELED":
                return self.end(key, "stopped", "", t, ms)
            if item["cua"]:
                self.names.learn(content)
                st, detail = cua_outcome([content], False)
                return self.end(key, st, detail, t, ms)
            return self.end(key, "done", "", t, ms)
        if kind == "ERROR_MESSAGE" and content:
            return [{"role": "note", "text": "Error: " + one_line(content, 200), "time": t}]
        return []

    def agy_step(self, call, t):
        name = call.get("name") or ""
        args = call.get("args") if isinstance(call.get("args"), dict) else {}
        if name == "call_mcp_tool":
            try:
                inner = json.loads(args.get("Arguments") or "{}")
            except (TypeError, ValueError):
                inner = {}
            return step_item("mcp__%s__%s" % (_unquote(args.get("ServerName")), _unquote(args.get("ToolName"))),
                             inner, t, self.names)
        key = next((k for k in ("toolSummary", "Path", "query", "Prompt") if args.get(k)), None)
        what = one_line(str(_unquote(args[key])), 300) if key else ""
        tip = ("~" + what[len(HOME):]) if what.startswith(HOME) else what
        if key == "Path":
            what = short_path(what)
        verb = AGY_VERBS.get(name, "")
        return {"role": "tool", "cua": False, "name": name, "tip": tip,
                "what": (verb + " " + one_line(what, 90)).strip() or name, "time": t}


def _unquote(v):
    """agy writes some tool-call arguments as JSON text: '"cua-driver"' for cua-driver."""
    if isinstance(v, str) and v[:1] == '"':
        try:
            return json.loads(v)
        except ValueError:
            pass
    return v


_started = {}


def process_started(pid):
    hit = _started.get(pid)
    if hit and time.time() - hit[1] < 60:
        return hit[0]
    try:
        lstart = subprocess.run(["ps", "-o", "lstart=", "-p", str(int(pid))], capture_output=True, text=True,
                                timeout=2).stdout.strip()
        start = time.mktime(time.strptime(lstart, "%a %b %d %H:%M:%S %Y"))
    except Exception:
        start = None
    _started[pid] = (start, time.time())
    return start


_agy_paths = {}


def agy_transcript(pid, started=None):
    """The step transcript of the agy conversation a process (or a finished Raycast run) worked in: the
    first one begun after it started."""
    start = (process_started(pid) if pid else None) or started
    if not start:
        return None
    hit = _agy_paths.get(start)
    if hit and (hit[1] or time.time() - hit[0] < 5):  # found, or looked less than 5 s ago
        return hit[1]
    best = None
    for logs in glob.glob(os.path.join(AGY_BRAIN, "*", ".system_generated", "logs")):
        f = os.path.join(logs, "transcript_full.jsonl")
        if not os.path.exists(f):
            f = os.path.join(logs, "transcript.jsonl")
        try:
            if os.path.getmtime(f) < start - 10:
                continue
            with open(f) as fh:
                begun = iso_time(json.loads(fh.readline()).get("created_at")) or 0
        except Exception:
            continue
        if begun >= start - 10 and (best is None or begun < best[0]):
            best = (begun, f)
    _agy_paths[start] = (time.time(), best and best[1])
    return best and best[1]


class Transcript:
    """A conversation file read incrementally (a long one from its last TRANSCRIPT_TAIL bytes)."""

    def __init__(self, path, reader):
        self.path, self.kind, self.read = path, reader, reader()
        self.offset, self.items, self.cut, self.not_recorded = 0, [], False, 0
        self.lock = threading.Lock()

    def update(self):
        with self.lock:
            try:
                size = os.path.getsize(self.path)
            except OSError:
                return self.items
            if size < self.offset:
                self.offset, self.items, self.not_recorded, self.read = 0, [], 0, self.kind()
            with open(self.path, "rb") as f:
                if self.offset == 0 and size > TRANSCRIPT_TAIL:
                    f.seek(size - TRANSCRIPT_TAIL)
                    f.readline()
                    self.cut = True
                    self.offset = f.tell()
                else:
                    f.seek(self.offset)
                data = f.read()
            end = data.rfind(b"\n")
            if end < 0:
                return self.items
            self.offset += end + 1
            for raw in data[: end + 1].split(b"\n"):
                if not raw.strip():
                    continue
                try:
                    for it in self.read(json.loads(raw)):
                        if it.get("role") == "thinking" and not it.get("text"):
                            self.not_recorded += 1
                        self.items.append(it)
                except Exception:
                    pass
            return self.items


_transcripts = {}


_action_logs = {}


def run_log_items(a):
    """An agent whose conversation the viewer can't read: the Raycast task, the actions, the result.
    Kept per agent and only ever added to; the feed and the tap themselves keep only recent actions."""
    kept = _action_logs.setdefault(a.get("id"), {"items": [], "seen": set(), "done": False})
    if not kept["items"]:
        kept["items"].extend(run_log_head(a))
    for ev in a.get("events") or []:
        key = (ev.get("time"), ev.get("tool"), ev.get("what"))
        if key not in kept["seen"]:
            kept["seen"].add(key)
            kept["items"].append({"role": "tool", "cua": True, "name": ev.get("tool"), "what": ev.get("what"),
                                  "time": ev.get("time")})
    if not kept["done"]:
        result = run_log_result(a)
        if result:
            kept["items"].append({"role": "assistant", "text": result, "time": None})
            kept["done"] = True
    return kept["items"]


def run_log_task(a):
    log = (a.get("run") or "") + ".log"
    if a.get("run") and os.path.exists(log):
        with open(log, encoding="utf-8", errors="replace") as f:
            m = re.search(r"^task: (.*)$", f.read(), re.M)
        return m and m.group(1)
    return None


def run_log_result(a):
    log = (a.get("run") or "") + ".log"
    if a.get("run") and os.path.exists(log):
        with open(log, encoding="utf-8", errors="replace") as f:
            text = f.read()
        if "----- 结果 -----" in text:
            return text.split("----- 结果 -----", 1)[1].rsplit("\n[", 1)[0].strip()
    return None


def run_log_head(a):
    task = run_log_task(a)
    if task:
        return [{"role": "user", "text": task, "time": a.get("started")}]
    text = ("This cursor doesn't belong to a Claude, Codex or agy session on this Mac, so its conversation and thinking "
            "can't be shown. Below are the actions it took through cua-driver" if a.get("feed_only") else
            "Can't see %s's conversation. Below are the actions it took" % NAMES.get(a.get("agent"), "this agent"))
    return [{"role": "note", "text": text, "time": a.get("started")}]


def conversation(a):
    """(items, note, live) for one agent: live is what it is doing now, or None."""
    kind, path, reader = a.get("agent"), None, None
    pid = a.get("agent_pid")
    if kind == "claude":
        cs = claude_session(pid)
        if cs:
            path = claude_transcript(cs.get("sessionId"), cs.get("cwd"))
        path = path or a.get("transcript") or claude_transcript(a.get("claude_session_id"),
                                                                a.get("claude_project_dir") or a.get("cwd"))
        reader = ClaudeReader
    elif kind == "codex":
        path, reader = codex_rollout(pid, a.get("cwd")), CodexReader
    elif kind in ("agy", "gemini"):
        path, reader = agy_transcript(pid, a.get("started")), AgyReader
    if not path:
        return run_log_items(a), None, None
    tr = _transcripts.get(path)
    if not tr:
        tr = _transcripts[path] = Transcript(path, reader)
    items = tr.update()
    notes = ["Showing only the most recent part"] if tr.cut else []
    if tr.not_recorded and kind in NOT_RECORDED:
        notes.append(NOT_RECORDED[kind] % tr.not_recorded)
    # Working: Claude Code says so in its session file; a Raycast run works while its process lives;
    # Codex's and agy's logs say when a turn begins and ends.
    if kind == "claude":
        cs = claude_session(pid)
        working = cs.get("status") == "busy" if cs and cs.get("status") else (alive(pid) and not a.get("ended"))
    else:
        working = tr.read.running and (alive(pid) if pid else not a.get("ended"))
    return items, ("; ".join(notes) or None), tr.read.live(working)


# ───────────────────────── HTTP ─────────────────────────

def pick(want):
    lst = agents()
    return lst, next((a for a in lst if a["id"] == want), None) or (lst[0] if lst else None)


def feed_cursor_for(sel, frame):
    """The feed cursor to draw for this agent: the one with its session label, else the latest one
    pinned above the window on show."""
    label = (sel.get("last") or {}).get("session")
    cs = [c for c in feed_cursors() if c.get("track")]
    hit = next((c for c in cs if same_label(c["label"], label)), None) if label else None
    return hit or next((c for c in cs if c["window_id"] == frame.get("window_id") and not c.get("ended")), None)


def feed_cursor_payload(c, b, now):
    """A feed cursor for the page: its latest track and click marks in fractions of the picture."""
    bx, by, bw, bh = b["x"], b["y"], b["width"], b["height"]
    tr = c["track"]
    samples = [[q[0], (q[1] - bx) / bw, (q[2] - by) / bh, q[3] / bw, q[4] / bh, q[5]] for q in tr["samples"]]
    last = samples[-1]
    inside = -0.02 <= last[1] <= 1.02 and -0.02 <= last[2] <= 1.02
    clicks = [[t, (x - bx) / bw, (y - by) / bh] for (t, x, y) in c["clicks"] if now - t < CLICK_SHOWN]
    return {"source": "feed", "key": "%s-%s" % (c["feed"], c["n"]), "track": {"at": tr["at"], "samples": samples},
            "fx": last[1], "fy": last[2], "session": c["label"], "color": c["halo"], "pressed": c["pressed"],
            "clicks": clicks, "visible": bool(c["enabled"] and not c.get("ended") and inside
                                               and now - c["active"] < CURSOR_HIDES_AFTER)}


def state_payload(want):
    now = time.time()
    lst, sel = pick(want)
    view = cursor = control = None
    if sel:
        last = sel["last"]
        # The daemon the agent's cursor came from; the person's link to it, if it can be taken over.
        near = feed_cursor_for(sel, {"window_id": last.get("window_id")})
        link = LINKS.get(near["feed"]) if near else None
        link = link if link and link.supported() else None
        FRAMES.look_at(last["pid"], last.get("window_id"), not sel.get("ended") and now - (sel.get("busy") or 0) < 60,
                       link and LOOKS[near["feed"]])
        f = FRAMES.meta()
        if f and f["pid"] == last["pid"] and (not last.get("window_id") or f["window_id"] == last["window_id"]):
            view = dict(f, age=now - f["time"])
            c, b = sel.get("cursor"), f.get("bounds")
            fc = feed_cursor_for(sel, f)
            if link:
                ns, pid, wid = near["feed"], f["pid"], f["window_id"]
                held = next((h for h in LOOKS[ns].held() if h["pid"] == pid and h["window_id"] == wid), None)
                if held and held["state"] in ("person", "handed_off"):
                    TAKEOVER.look_at(ns, pid, wid)
                control = {"ns": ns, "pid": pid, "window_id": wid, "held": held,
                           "frame": TAKEOVER.meta(ns, pid, wid), "error": TAKEOVER.error}
            if fc and b and b.get("width") and b.get("height"):
                cursor = feed_cursor_payload(fc, b, now)
            elif c and b and b.get("width") and b.get("height"):
                fx, fy = (c["x"] - b["x"]) / b["width"], (c["y"] - b["y"]) / b["height"]
                # Only actions bring cua-driver's cursor back; reads (get_window_state…) don't.
                acted = max([e.get("time") or 0 for e in sel.get("events") or []] + [c.get("time") or 0])
                quiet = now - acted
                cursor = {"fx": fx, "fy": fy, "session": c.get("session"),
                          "visible": not sel.get("ended") and quiet < CURSOR_HIDES_AFTER
                          and -0.02 <= fx <= 1.02 and -0.02 <= fy <= 1.02}
    public = [{"id": a["id"], "label": a["label"], "color": a["color"], "agent": a.get("agent"),
               "busy": a.get("busy"), "tapped": a.get("tapped"), "ended": a.get("ended"),
               "window": last_window(a)} for a in lst]
    return {"now": now, "agents": public, "selected": sel and sel["id"], "view": view, "cursor": cursor,
            "control": control, "held": all_held(),
            "error": FRAMES.error if sel else None, "events": (sel or {}).get("events", [])[-8:],
            "session": sel and sel["last"].get("session")}


def last_window(a):
    """The window an agent's latest cua-driver call acted on, for Watch."""
    last = a.get("last") or {}
    pid, wid = last.get("pid"), last.get("window_id")
    return {"pid": pid, "window_id": wid} if isinstance(pid, int) and isinstance(wid, int) else None


def window_info(pid, wid):
    """(the window's app, title and frame, None) or (None, why not), from cua-driver's list."""
    res, err = DRIVER.call("list_windows", {"pid": pid})
    if err:
        return None, err.strip().split("\n")[0][:200]
    for w in (res or {}).get("windows") or []:
        if w.get("window_id") == wid:
            return {"pid": pid, "window_id": wid, "app": w.get("app_name") or "", "title": w.get("title") or "",
                    "bounds": w.get("bounds"), "on_screen": bool(w.get("is_on_screen"))}, None
    return None, "That window is closed"


def bring_forward(body):
    """Watch: the agent's window comes to the front of the person's screen, as if they had clicked it.
    Never with the agent's session: its snapshots and element tokens stay as they are."""
    pid, wid = body.get("pid"), body.get("window_id")
    if not isinstance(pid, int) or not isinstance(wid, int):
        return {"ok": False, "error": "bad request"}
    info, err = window_info(pid, wid)
    if not info:
        return {"ok": False, "error": err, "window": None}
    reopened = False
    if not info["on_screen"] and reopen_app(pid):
        # Hidden (an app that keeps a closed window, as Anarlog does), minimized or on another Space: the app shows
        # it again as a click on its Dock icon makes it, in a moment.
        reopened = True
        for _ in range(10):
            time.sleep(0.2)
            again, _ = window_info(pid, wid)
            if again and again["on_screen"]:
                info = again
                break
    _, err = DRIVER.call("bring_to_front", {"pid": pid, "window_id": wid}, timeout=15)
    if err:
        # The driver's reason is for its own callers; the person gets what they can do.
        print("deskmate: %s bring-forward %d/%d: %s" % (time.strftime("%H:%M:%S"), pid, wid,
                                                         err.strip().split("\n")[0][:300]), flush=True)
        app = info["app"] or "The app"
        if info["on_screen"]:
            why = "Couldn't bring %s's window to the front." % app
        elif reopened:
            why = "%s keeps that window hidden. Show it from %s itself (its Dock icon or its menu), then try again." % (
                app, app)
        else:
            why = "%s's window is hidden. Click %s in the Dock to show it, then try again." % (app, app)
        return {"ok": False, "error": why, "window": info}
    after, _ = window_info(pid, wid)
    return {"ok": True, "error": None, "window": after or info}


def reopen_app(pid):
    """Asks a running app to show its windows, as a click on its Dock icon does: `open` sends it the reopen event."""
    try:
        exe = subprocess.run(["ps", "-o", "comm=", "-p", str(int(pid))], capture_output=True, text=True,
                             timeout=5).stdout.strip()
        i = exe.find(".app/Contents/")
        if i < 0:
            return False
        return subprocess.run(["/usr/bin/open", "-a", exe[:i + 4]], capture_output=True, timeout=10).returncode == 0
    except (OSError, ValueError, subprocess.SubprocessError):
        return False


class FrontWindow:
    """The window in front of the person, read from CoreGraphics about eight times a second (no subprocess,
    no permission: only owner, number, layer and frame are read). Deskmate long-polls it, so its watch
    bar shows the moment the person brings an agent's window forward and goes the moment they leave."""

    POLL = 0.12

    def __init__(self):
        self.cond = threading.Condition()
        self.seq = 0
        self.now = {"pid": None, "window_id": None, "bounds": None}
        self.read = None
        try:
            import ctypes

            cg = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
            cf = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")

            class Rect(ctypes.Structure):
                _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double),
                            ("w", ctypes.c_double), ("h", ctypes.c_double)]

            cg.CGWindowListCopyWindowInfo.restype = ctypes.c_void_p
            cg.CGWindowListCopyWindowInfo.argtypes = [ctypes.c_uint32, ctypes.c_uint32]
            cg.CGRectMakeWithDictionaryRepresentation.restype = ctypes.c_bool
            cg.CGRectMakeWithDictionaryRepresentation.argtypes = [ctypes.c_void_p, ctypes.POINTER(Rect)]
            cf.CFArrayGetCount.restype = ctypes.c_long
            cf.CFArrayGetCount.argtypes = [ctypes.c_void_p]
            cf.CFArrayGetValueAtIndex.restype = ctypes.c_void_p
            cf.CFArrayGetValueAtIndex.argtypes = [ctypes.c_void_p, ctypes.c_long]
            cf.CFDictionaryGetValue.restype = ctypes.c_void_p
            cf.CFDictionaryGetValue.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
            cf.CFNumberGetValue.restype = ctypes.c_bool
            cf.CFNumberGetValue.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p]
            cf.CFRelease.argtypes = [ctypes.c_void_p]
            key = {n: ctypes.c_void_p.in_dll(cg, n).value for n in
                   ("kCGWindowLayer", "kCGWindowOwnerPID", "kCGWindowNumber", "kCGWindowBounds", "kCGWindowAlpha")}

            libproc = ctypes.cdll.LoadLibrary("/usr/lib/libproc.dylib")
            libproc.proc_pidpath.restype = ctypes.c_int
            libproc.proc_pidpath.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
            drivers = {}

            def driver(pid):
                """Whether `pid` is a cua-driver: its agent-cursor overlay is a screen-sized window on the ordinary
                layer, kept just above the window the agent works in, so it is never the window in front."""
                if pid not in drivers:
                    if len(drivers) > 512:
                        drivers.clear()  # pids get reused
                    buf = ctypes.create_string_buffer(4096)
                    n = libproc.proc_pidpath(pid, buf, 4096) if pid else 0
                    drivers[pid] = n > 0 and os.path.basename(buf.value.decode("utf-8", "replace")).startswith("cua-driver")
                return drivers[pid]

            def number(d, name, double=False):
                ref = cf.CFDictionaryGetValue(d, key[name])
                if not ref:
                    return None
                out = ctypes.c_double() if double else ctypes.c_int64()
                return out.value if cf.CFNumberGetValue(ref, 13 if double else 4, ctypes.byref(out)) else None

            def read():
                # On screen only, no desktop: front to back. The first ordinary window (layer 0) that shows
                # and isn't a sliver is the one the person works in; panels and the menu bar sit on other layers.
                windows = cg.CGWindowListCopyWindowInfo(1 | 16, 0)
                if not windows:
                    return None
                try:
                    for i in range(cf.CFArrayGetCount(windows)):
                        d = cf.CFArrayGetValueAtIndex(windows, i)
                        if number(d, "kCGWindowLayer") != 0 or (number(d, "kCGWindowAlpha", True) or 0) <= 0:
                            continue
                        r = Rect()
                        ref = cf.CFDictionaryGetValue(d, key["kCGWindowBounds"])
                        if not ref or not cg.CGRectMakeWithDictionaryRepresentation(ref, ctypes.byref(r)):
                            continue
                        if r.w < 80 or r.h < 60:
                            continue
                        pid = number(d, "kCGWindowOwnerPID")
                        if driver(pid):
                            continue
                        return {"pid": pid, "window_id": number(d, "kCGWindowNumber"),
                                "bounds": {"x": r.x, "y": r.y, "width": r.w, "height": r.h}}
                    return None
                finally:
                    cf.CFRelease(windows)

            self.read = read
        except Exception as e:
            print("deskmate: front window unavailable (%s); api/front falls back to lsappinfo" % e, flush=True)

    def loop(self):
        while self.read:
            try:
                now = self.read() or {"pid": None, "window_id": None, "bounds": None}
            except Exception:
                now = None
            if now is not None and now != self.now:
                with self.cond:
                    self.now = now
                    self.seq += 1
                    self.cond.notify_all()
            time.sleep(self.POLL)

    def payload(self):
        return dict(self.now, seq=self.seq)

    def wait(self, after, timeout=20.0):
        """The front window once it differs from `after` (a seq), or as it is after `timeout`."""
        deadline = time.time() + timeout
        with self.cond:
            while self.seq == after and time.time() < deadline:
                self.cond.wait(max(0.0, deadline - time.time()))
            return self.payload()


FRONT = FrontWindow()


def front_app():
    """The app in front of the person: lsappinfo asks the system, with no permission needed."""
    try:
        asn = subprocess.run(["/usr/bin/lsappinfo", "front"], capture_output=True, text=True, timeout=3).stdout.strip()
        out = subprocess.run(["/usr/bin/lsappinfo", "info", "-only", "pid", asn],
                             capture_output=True, text=True, timeout=3).stdout
        m = re.search(r'"pid"=(\d+)', out)
        return {"pid": int(m.group(1)) if m else None}
    except Exception as e:
        return {"pid": None, "error": str(e)}


def all_held():
    """Every window a person holds, or is being asked about after using it, on each patched daemon:
    [{ns, pid, window_id, state, asks_until_ms, ...}]. `asking` means the agent's next action waits."""
    out = []
    for ns, look in LOOKS.items():
        if not look.supported():
            continue
        out += [dict(h, ns=ns) for h in look.held()]
    return out


def all_agent_windows():
    """Where each tagged agent works now, on each patched daemon: [{ns, tag, pid, window_id, idle_ms}], latest
    first. The app tags each task's agent (CUA_DRIVER_SESSION_TAG), so it learns the task's window whatever tools
    the agent calls (a script names no window)."""
    out = []
    for ns, look in LOOKS.items():
        if not look.supported():
            continue
        out += [dict(w, ns=ns) for w in look.agent_windows() if w.get("tag")]
    return out


def agent_done(body):
    """An app task's agent is done for now (the app calls this with the task's tag): each patched daemon stops
    counting its windows as an agent's, so the person's input there pauses nothing, and puts back every window it
    enlarged for that agent's reads."""
    tag = body.get("tag")
    if not isinstance(tag, str) or not tag.strip() or len(tag) > 128:
        return {"ok": False, "error": "bad request"}
    returned = []
    for ns, link in LINKS.items():
        if not link.supported():
            continue
        try:
            r = link.ask("agent_done", args={"tag": tag})
        except Exception:
            continue
        if r.get("ok"):
            returned += [dict(x, ns=ns) for x in (r.get("result") or {}).get("returned") or []]
    for look in LOOKS.values():
        look.cache = (0.0, [])
        look.agents_cache = (0.0, [])
    print("deskmate: %s agent-done %s -> %s" % (time.strftime("%H:%M:%S"), tag,
          [(x.get("pid"), x.get("window_id"), x.get("returned")) for x in returned]), flush=True)
    return {"ok": True, "returned": returned}


# App tasks' windows the person took over through the app (control without ns): let go of when the app goes
# quiet, so a quit or crash while holding one never leaves later agents refused there.
APP_HOLDS = set()
APP_HOLDS_LOCK = threading.Lock()
APP_QUIET = 30.0


def release_app_holds_when_quiet():
    while True:
        time.sleep(5)
        with APP_HOLDS_LOCK:
            if not APP_HOLDS or time.time() - last_request < APP_QUIET:
                continue
            windows = list(APP_HOLDS)
            APP_HOLDS.clear()
        for pid, wid in windows:
            for link in LINKS.values():
                try:
                    if link.supported():
                        link.control("release", pid, wid)
                except Exception:
                    pass
            print("deskmate: %s app went quiet: let go of window %d/%d" % (time.strftime("%H:%M:%S"), pid, wid),
                  flush=True)


def control_action(body):
    """The person touched, took over, let the agent go on, or handed back a window. Without `ns`, on every
    patched daemon (an app task's window: the app doesn't know which daemon its agent's calls reach)."""
    ns, pid, wid, action = body.get("ns"), body.get("pid"), body.get("window_id"), body.get("action")
    if (action not in ("touch", "take", "continue", "release")
            or not isinstance(pid, int) or not isinstance(wid, int) or isinstance(pid, bool) or isinstance(wid, bool)):
        return {"ok": False, "error": "bad request"}
    if ns is None:
        names = [n for n, link in LINKS.items() if link.supported()]
        if not names:
            return {"ok": False, "error": "no patched cua-driver daemon is running"}
    elif ns in LINKS:
        names = [ns]
    else:
        return {"ok": False, "error": "bad request"}
    results = []
    for name in names:
        r = LINKS[name].control(action, pid, wid)
        LOOKS[name].cache = (0.0, [])
        if action in ("touch", "take") and r.get("ok"):
            TAKEOVER.look_at(name, pid, wid)
            TAKEOVER.kick.set()
        results.append(r)
    good = next((r for r in results if r.get("ok")), None)
    if ns is None and good and action in ("take", "release"):
        with APP_HOLDS_LOCK:
            (APP_HOLDS.add if action == "take" else APP_HOLDS.discard)((pid, wid))
    r = good or results[0]
    return {"ok": bool(good), "error": None if good else r.get("error"), "held": (r.get("result") or {}).get("window")}


def watch_window(body):
    """The person watches a window (Watch): each patched daemon that has human_watch keeps the agent
    cursors above it in sight for `seconds`, instead of letting them fade between actions. The app
    renews it while the watch lasts; 0 ends it. It takes nothing over and names no session."""
    pid, wid, seconds = body.get("pid"), body.get("window_id"), body.get("seconds", 5)
    if (not isinstance(pid, int) or not isinstance(wid, int) or isinstance(seconds, bool)
            or not isinstance(seconds, (int, float))):
        return {"ok": False, "error": "bad request"}
    kept = []
    for ns, link in LINKS.items():
        if not link.supported():
            continue
        try:
            r = link.ask("human_watch", args={"pid": pid, "window_id": wid, "seconds": max(0, min(30, seconds))})
        except Exception:
            continue
        if r.get("ok"):
            kept.append(ns)
    return {"ok": True, "daemons": kept}


def return_window(body):
    """The agent's turn is over (the app calls this): a patched daemon that enlarged this window for the
    agent's reads (CUA_DRIVER_KEEP_VISIBLE=fill) puts it back where it was, unless the person moved or
    resized it since. Daemons that didn't enlarge it say null. With only_if_moved (the person hands the window
    back after Take over), it stays enlarged unless they moved or resized it, and then the agent's next read
    enlarges it again from their frame."""
    pid, wid = body.get("pid"), body.get("window_id")
    if not isinstance(pid, int) or not isinstance(wid, int) or isinstance(pid, bool) or isinstance(wid, bool):
        return {"ok": False, "error": "bad request"}
    args = {"pid": pid, "window_id": wid}
    if body.get("only_if_moved") is True:
        args["only_if_moved"] = True
    returned = []
    for ns, link in LINKS.items():
        if not link.supported():
            continue
        try:
            r = link.ask("return_window", args=args)
        except Exception:
            continue
        if r.get("ok"):
            returned.append((r.get("result") or {}).get("returned"))
    print("deskmate: %s return-window %d/%d%s -> %s" % (time.strftime("%H:%M:%S"), pid, wid,
          " only_if_moved" if args.get("only_if_moved") else "", returned), flush=True)
    return {"ok": True, "returned": returned}


def person_input(body):
    """One click, key, text or scroll of the person, on the frame they hold."""
    kind = body.get("kind")
    clamp = lambda v: min(1.0, max(0.0, float(v)))
    if kind == "click":
        return TAKEOVER.click(int(body.get("seq") or -1), clamp(body["fx"]), clamp(body["fy"]),
                              body.get("button") or "left", int(body.get("count") or 1))
    if kind == "scroll":
        body = dict(body, fx=clamp(body["fx"]), fy=clamp(body["fy"]))
        if body.get("direction") not in ("up", "down", "left", "right"):
            return {"ok": False, "error": "bad direction"}
    return TAKEOVER.other_input(kind, body)


def live_sig(live):
    return "" if not live else "%s|%.1f|%s" % (live.get("phase"), live.get("since") or 0, live.get("label") or "")


def chat_wait(want, since, wait, seen="", shown=None):
    """chat_payload; with wait, held until there is something new (or CHAT_WAIT), so a reply, a
    thought, a step or a change in what the agent does reaches the page as soon as its log has it.
    `shown` is the session the page shows ("" for none), which it sends on all but its first ask: then
    the ask is held even with nothing past the start (no session, or one with an empty log) and ends
    when the session it would show changes, the busiest one when the page pinned none. Without it,
    an ask at the start is answered at once, and so is one whose pick isn't `want`."""
    end = time.time() + (CHAT_WAIT if wait and (since or shown is not None) else 0)
    showing = want if shown is None else (shown or None)
    while True:
        c = chat_payload(want, since)
        if (c["items"] or c["next"] != since or c["agent"] != showing or c["live_sig"] != seen
                or time.time() >= end):
            return c
        time.sleep(0.1)


def chat_payload(want, since):
    _, sel = pick(want)
    if not sel:
        return {"agent": None, "items": [], "next": 0, "live": None, "live_sig": "", "now": time.time()}
    items, note, live = conversation(sel)
    total = len(items)
    start = max(since, total - FIRST_ITEMS) if since == 0 else min(since, total)
    return {"agent": sel["id"], "items": items[start:], "next": total, "skipped": start if since == 0 else 0,
            "note": note, "live": live, "live_sig": live_sig(live), "now": time.time()}


class Handler(BaseHTTPRequestHandler):
    server_version = "deskmate"

    def log_message(self, *args):
        pass

    def send(self, code, body, ctype="application/json; charset=utf-8"):
        if isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        global last_request
        # Only this Mac's own pages, by name: stops other sites from reaching in through DNS tricks.
        if (self.headers.get("Host") or "") not in ("127.0.0.1:%d" % PORT, "localhost:%d" % PORT):
            return self.send(403, "forbidden", "text/plain")
        u = urlparse(self.path)
        if u.path == "/healthz":
            return self.send(200, "deskmate", "text/plain")
        parts = u.path.split("/")
        if len(parts) < 2 or parts[1] != TOKEN:
            return self.send(404, "not found", "text/plain")
        if len(parts) == 2:
            self.send_response(301)
            self.send_header("Location", "/%s/" % TOKEN)
            self.end_headers()
            return
        last_request = time.time()
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        rest = "/".join(parts[2:])
        try:
            if rest == "":
                with open(os.path.join(HERE, "index.html"), "rb") as f:
                    return self.send(200, f.read(), "text/html; charset=utf-8")
            if rest == "api/state":
                return self.send(200, json.dumps(state_payload(q.get("agent")), ensure_ascii=False))
            if rest == "api/front":
                if not FRONT.read:
                    return self.send(200, json.dumps(front_app()))
                if "after" in q:
                    try:
                        after = int(q.get("after") or -1)
                        wait = min(20.0, max(0.0, float(q.get("wait") or 20)))
                    except ValueError:
                        return self.send(400, "bad request", "text/plain")
                    return self.send(200, json.dumps(FRONT.wait(after, wait)))
                return self.send(200, json.dumps(FRONT.payload()))
            if rest == "api/held":
                return self.send(200, json.dumps({"now": time.time(), "held": all_held(),
                                                  "agents": all_agent_windows()}, ensure_ascii=False))
            if rest == "api/window":
                try:
                    pid, wid = int(q.get("pid") or ""), int(q.get("window_id") or "")
                except ValueError:
                    return self.send(400, "bad request", "text/plain")
                info, err = window_info(pid, wid)
                return self.send(200, json.dumps({"window": info, "error": err}, ensure_ascii=False))
            if rest == "api/frame":
                jpeg = FRAMES.jpeg()
                return self.send(200, jpeg, "image/jpeg") if jpeg else self.send(404, "no frame", "text/plain")
            if rest == "api/tframe":
                png = TAKEOVER.png(int(q.get("seq") or 0))
                return self.send(200, png, "image/png") if png else self.send(404, "no frame", "text/plain")
            if rest == "api/chat":
                since = int(q.get("since") or 0)
                shown = parse_qs(u.query, keep_blank_values=True).get("shown", [None])[0]
                return self.send(200, json.dumps(chat_wait(q.get("agent"), since, q.get("wait") == "1",
                                                           q.get("live") or "", shown), ensure_ascii=False))
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as e:
            return self.send(500, json.dumps({"error": str(e)}))
        self.send(404, "not found", "text/plain")


    def do_POST(self):
        """The person's own actions. Same checks as GET, plus a JSON body: a page on another site
        cannot send one here without a CORS preflight, which this server never answers."""
        global last_request
        if (self.headers.get("Host") or "") not in ("127.0.0.1:%d" % PORT, "localhost:%d" % PORT):
            return self.send(403, "forbidden", "text/plain")
        parts = urlparse(self.path).path.split("/")
        if len(parts) < 3 or parts[1] != TOKEN:
            return self.send(404, "not found", "text/plain")
        if (self.headers.get("Content-Type") or "").split(";")[0].strip() != "application/json":
            return self.send(415, "json only", "text/plain")
        length = int(self.headers.get("Content-Length") or 0)
        if length > 65536:
            return self.send(413, "too large", "text/plain")
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            return self.send(400, "bad json", "text/plain")
        last_request = time.time()
        rest = "/".join(parts[2:])
        try:
            if rest == "api/control":
                return self.send(200, json.dumps(control_action(body), ensure_ascii=False))
            if rest == "api/front":
                return self.send(200, json.dumps(bring_forward(body), ensure_ascii=False))
            if rest == "api/input":
                return self.send(200, json.dumps(person_input(body), ensure_ascii=False))
            if rest == "api/watch":
                return self.send(200, json.dumps(watch_window(body), ensure_ascii=False))
            if rest == "api/return-window":
                return self.send(200, json.dumps(return_window(body), ensure_ascii=False))
            if rest == "api/agent-done":
                return self.send(200, json.dumps(agent_done(body), ensure_ascii=False))
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as e:
            return self.send(500, json.dumps({"error": str(e)}))
        self.send(404, "not found", "text/plain")


def quit_when_unused():
    while True:
        time.sleep(30)
        if time.time() - last_request > IDLE_EXIT:
            os._exit(0)


def main():
    # `--log FILE`: the app starts the server with no way to send a child's output to a file (Raycast's command uses
    # nohup and >>), so the server appends its own output there, to the same log.
    if len(sys.argv) == 3 and sys.argv[1] == "--log":
        os.makedirs(os.path.dirname(sys.argv[2]), exist_ok=True)
        log = os.open(sys.argv[2], os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
        os.dup2(log, 1)
        os.dup2(log, 2)
    try:
        server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError as e:
        sys.exit("deskmate: 127.0.0.1:%d is unavailable (%s)" % (PORT, e))
    server.daemon_threads = True
    threading.Thread(target=FRAMES.loop, daemon=True).start()
    for feed in FEEDS:
        threading.Thread(target=feed.run, daemon=True).start()
    threading.Thread(target=TAKEOVER.loop, daemon=True).start()
    threading.Thread(target=FRONT.loop, daemon=True).start()
    threading.Thread(target=quit_when_unused, daemon=True).start()
    threading.Thread(target=release_app_holds_when_quiet, daemon=True).start()
    print("deskmate: http://127.0.0.1:%d/%s/" % (PORT, TOKEN), flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
