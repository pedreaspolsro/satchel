// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PEDREA, spol. s r. o.
'use strict';
/**
 * SessionManager — platform-independent core.
 * Owns the list of sessions (terminal windows we launched or adopted), polls the window backend
 * for titles/foreground state, derives status, and performs group actions (tile, cascade, ...).
 */
const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const { StringDecoder } = require('string_decoder');
const path = require('path');
const { isAlive, expandHome, statusFromTitle, cleanTitle, gridLayout, cascadeLayout } = require('./util');
const { EVENTS_FILE } = require('./config');

const PENDING_TIMEOUT_MS = 20000;
const PERSIST_FIELDS = ['id', 'pid', 'hwnd', 'exe', 'profile', 'group', 'groupLocked', 'label', 'cwd', 'createdAt', 'launched', 'claudeSessionId', 'lastClaudeSessionId', 'sessionTitle', 'hadPrompt', 'placement', 'order'];
const MAX_NAMES = 300; // remembered Claude sessions (label/group/title keyed by Claude session id)
const MAX_CLOSED = 25; // entries on the "reopen closed" stack
// Windows closing within this long of each other are one entry: at a PC restart they all go at once.
const CLOSE_BURST_MS = 4000;
// At startup, the windows a restart took away join what Satchel saw close during that shutdown.
const SHUTDOWN_MS = 60000;
// A hook event can arrive before Satchel has adopted its window (Claude started right away in a
// terminal another app opened): it forces an adoption sweep (at most one per HOOK_SWEEP_MS), and
// if the window is still not there it waits for later sweeps, up to HOOK_WAIT_MS.
const HOOK_SWEEP_MS = 1500;
const HOOK_WAIT_MS = 30000;
const HOOK_QUEUE_MAX = 20;

/** Compare directories loosely (slashes, trailing separators, case on Windows). */
function sameDir(a, b) {
  if (!a || !b) return false;
  const norm = (p) => { let s = String(p).replace(/\\/g, '/').replace(/\/+$/, ''); if (process.platform === 'win32') s = s.toLowerCase(); return s; };
  return norm(a) === norm(b);
}

/** Quote for the POSIX shell the profile command runs in (bash -c / bash -lic). */
function shellQuote(s) { return `'${String(s).replace(/'/g, `'\\''`)}'`; }

/**
 * Pass the Satchel label to Claude Code as the session name (`claude --name <label>`), so Claude's
 * own terminal title and its --resume picker show the same name as the Satchel row. Only for plain
 * `claude` commands: a resumed/continued session already has a name, and an explicit --name wins.
 */
function withSessionName(command, label) {
  const cmd = String(command || '').trim();
  const name = String(label || '').trim();
  if (!name || !/^claude(\s|$)/.test(cmd)) return command;
  if (/(^|\s)(--name|-n|--resume|-r|--continue|-c)(\s|=|$)/.test(cmd)) return command;
  return `claude --name ${shellQuote(name)}${cmd.slice('claude'.length)}`;
}

/**
 * Turn the profile command into a resuming one: `claude --resume <ref>` (ref = session id or
 * Claude session title; without a ref Claude opens its interactive session picker). Keeps the
 * profile's extra flags; a profile that already resumes/continues is left alone. Only claude
 * profiles can resume — anything else would silently replace the user's command.
 */
function withResume(command, ref) {
  const cmd = String(command || '').trim();
  if (cmd && !/^claude(\s|$)/.test(cmd)) throw new Error('Resume works only with profiles that run "claude"');
  const base = cmd || 'claude';
  if (/(^|\s)(--resume|-r|--continue|-c)(\s|=|$)/.test(base)) return base;
  return `claude --resume${ref ? ` ${shellQuote(ref)}` : ''}${base.slice('claude'.length)}`;
}

/** Do two folder paths, as typed or remembered, name the same folder? */
function sameDir(a, b) {
  return !!a && !!b && path.resolve(expandHome(a)).toLowerCase() === path.resolve(expandHome(b)).toLowerCase();
}

/**
 * The first `cwd` in a Claude transcript. Read in pieces: transcripts run to megabytes and the folder
 * is usually near the top, but a first message with pasted images can put megabytes in front of it.
 */
function firstCwd(file) {
  const LIMIT = 64 * 1024 * 1024, OVERLAP = 65536; // overlap: a match may span two pieces
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    const decoder = new StringDecoder('utf8');
    let text = '';
    for (let pos = 0; pos < LIMIT;) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (!n) return null;
      pos += n;
      text = text.slice(-OVERLAP) + decoder.write(buf.subarray(0, n));
      const m = text.match(/"cwd":("(?:[^"\\]|\\.)+")/);
      if (m) return JSON.parse(m[1]);
    }
    return null;
  } finally { fs.closeSync(fd); }
}

class SessionManager extends EventEmitter {
  constructor({ config, backend, terminal, store, screen, isOwnWindow }) {
    super();
    this.config = config;
    this.backend = backend;
    this.terminal = terminal;
    this.store = store;
    this.screen = screen;
    this.isOwnWindow = typeof isOwnWindow === 'function' ? isOwnWindow : () => false; // is this hwnd one of Satchel's own windows?
    this.sessions = new Map();   // id -> session
    this.exeCache = new Map();   // pid -> lowercase exe basename
    this.ignored = new Set();    // "pid:hwnd" the user asked us to forget
    this.names = typeof store.loadNames === 'function' ? (store.loadNames() || {}) : {}; // claudeSessionId -> { label, group, groupLocked, sessionTitle, updatedAt }
    this.closed = typeof store.loadClosed === 'function' ? (store.loadClosed() || []) : []; // [{ at, windows: [record] }], newest last
    this.fg = null;              // foreground hwnd as of the last poll
    this.slow = false;           // hidden in the tray -> poll 5x slower
    this._tick = 0;
    this.timer = null;
    this._hookQueue = [];        // [{ ev, ctx, at }] hook events still waiting for their window
    this._lastHookSweep = 0;     // when a hook event last forced an adoption sweep
    this._hookSweepTimer = null; // the trailing sweep for events that came inside the throttle window
    this.lastEmitted = '';
    this.lastPersisted = '';
    this.lastNames = '';
    this._restore();
  }

  setConfig(config) { this.config = config; this._changed(true); }
  setTerminal(terminal) { this.terminal = terminal; }

  _blank(over) {
    const now = Date.now();
    return {
      id: null, label: '', profile: null, group: this.config.defaultGroup, cwd: null, createdAt: now,
      launched: false, pid: null, hwnd: null, exe: null, title: '', status: 'unknown', statusSince: now,
      attention: false, note: null, lastFocusedAt: 0, minimized: false, pending: false, pendingSince: 0,
      claudeSessionId: null, groupLocked: false, sessionTitle: null, hadPrompt: false,
      lastClaudeSessionId: null, // the latest conversation with content seen in this window (survives Claude exiting)
      hadWindow: false, placement: null, restorePlacement: null,
      order: null, // position the user gave it by dragging; null = after those, by age
      ...over,
    };
  }

  _restore() {
    const gone = [];
    for (const s of this.store.loadSessions()) {
      if (!s.id || !s.pid) continue;
      const hadWindow = s.hwnd != null;
      if (this._stillOurs(s)) this.sessions.set(s.id, this._blank({ ...s, hwnd: s.hwnd ?? null, hadWindow, pending: true, pendingSince: Date.now() }));
      else if (hadWindow) gone.push(this._blank({ ...s, hadWindow }));
    }
    // Windows that were open when Satchel last ran and are gone now — a PC restart, typically. They
    // become one reopen entry, joined with any that Satchel itself saw close during that shutdown.
    if (gone.length) {
      const savedAt = typeof this.store.sessionsSavedAt === 'function' ? this.store.sessionsSavedAt() : null;
      this._rememberClosed(gone, savedAt || Date.now(), SHUTDOWN_MS);
    }
  }

  /** Is a persisted session's process still the terminal we tracked? (Pids get reused after a reboot.) */
  _stillOurs(s) {
    if (!isAlive(s.pid)) return false;
    if (!s.exe) return true; // persisted before the exe was recorded
    const img = this.backend.processImage(s.pid);
    return !!img && path.basename(img).toLowerCase() === s.exe;
  }

  start() {
    if (this.timer) clearInterval(this.timer);
    const tick = () => { try { this.poll(); } catch (e) { this.emit('error', e); } };
    tick();
    this.timer = setInterval(tick, (this.config.pollIntervalMs || 1000) * (this.slow ? 5 : 1));
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this._hookSweepTimer) clearTimeout(this._hookSweepTimer);
    this._hookSweepTimer = null;
  }

  /** Nothing is on screen while Satchel sits in the tray: poll 5x slower (hooks stay instant). */
  setSlow(on) {
    if (this.slow === !!on) return;
    this.slow = !!on;
    if (this.timer) this.start();
  }

  /** One pass: usually a cheap refresh of the windows we track; a full reconcile when needed. */
  poll() {
    const now = Date.now();
    this._tick++;
    if (this._pollCheap(now)) { this._changed(); return; }
    this._pollFull(now);
  }

  /**
   * Refresh only tracked windows (title / minimized / foreground) — no EnumWindows sweep, no
   * process lookups. Returns false when the full reconcile must run instead: every 5th tick
   * (adoption of foreign windows), any pending or vanished window, or a backend without
   * windowTitle().
   */
  _pollCheap(now) {
    if (typeof this.backend.windowTitle !== 'function') return false;
    if (this._tick % 5 === 1) return false; // tick 1 and every 5th: adoption sweep
    const list = [...this.sessions.values()];
    if (!list.length || list.some((s) => s.hwnd == null)) return false;
    const updates = [];
    for (const s of list) {
      const title = this.backend.windowTitle(s.hwnd);
      if (title == null) return false; // a window disappeared -> reconcile now
      updates.push([s, title]);
    }
    const fg = this.backend.foreground();
    this.fg = fg;
    for (const [s, title] of updates) this._sync(s, { id: s.hwnd, pid: s.pid, exe: s.exe, title }, now, fg);
    return true;
  }

  /**
   * Full reconciliation between OS windows and our session list. `forced`: an extra sweep for a
   * hook event — it leaves the regular cadence (live cwd refresh) alone.
   */
  _pollFull(now, { forced = false } = {}) {
    if (!forced) {
      this._sweep = (this._sweep || 0) + 1;
      if (this._sweep % 6 === 2) this.refreshCwds(); // ≈ every 30 s while visible; skips sweep 1 (startup)
    }
    const adopt = new Set((this.config.adoptExecutables || []).map((s) => s.toLowerCase()));
    const windows = [];
    for (const w of this.backend.listWindows()) {
      let exe = this.exeCache.get(w.pid);
      if (exe === undefined) {
        const img = this.backend.processImage(w.pid);
        exe = img ? path.basename(img).toLowerCase() : '';
        this.exeCache.set(w.pid, exe);
      }
      if (adopt.has(exe)) windows.push({ ...w, exe });
    }
    if (this.exeCache.size > 4000) this.exeCache.clear();

    const fg = this.backend.foreground();
    this.fg = fg;
    const byId = new Map(windows.map((w) => [w.id, w]));
    const claimed = new Set();

    // 1) sessions that already own a window
    for (const s of this.sessions.values()) {
      if (s.hwnd == null) continue;
      const w = byId.get(s.hwnd);
      if (w && w.pid === s.pid) { claimed.add(w.id); this._sync(s, w, now, fg); }
      else { s.hwnd = null; s.pending = true; s.pendingSince = now; }
    }
    // 2) pending sessions (just launched, or restored from disk): match by pid
    const gone = [];
    for (const s of this.sessions.values()) {
      if (s.hwnd != null) continue;
      const w = windows.find((x) => x.pid === s.pid && !claimed.has(x.id));
      if (w) {
        s.hwnd = w.id; claimed.add(w.id); this._sync(s, w, now, fg, true);
        if (s.restorePlacement) { this._applyPlacement(w.id, s.restorePlacement); s.restorePlacement = null; }
      } else if (!isAlive(s.pid) || now - s.pendingSince > PENDING_TIMEOUT_MS) {
        this.sessions.delete(s.id);
        if (s.hadWindow) gone.push(s); // its window was closed (not a launch that never showed up)
      }
    }
    if (gone.length) this._rememberClosed(gone, now);
    for (const s of this.sessions.values()) if (s.hwnd != null) this._capturePlacement(s);
    // 3) adopt windows nobody owns
    if (this.config.adoptForeign !== false) {
      for (const w of windows) {
        if (claimed.has(w.id) || this.ignored.has(`${w.pid}:${w.id}`)) continue;
        this._adopt(w, now);
      }
    }
    this._retryHooks(now); // hook events that came before their window may match now
    this._changed();
  }

  _sync(s, w, now, fg, first = false) {
    s.pending = false;
    s.hadWindow = true;
    s.title = w.title;
    s.pid = w.pid;
    s.exe = w.exe;
    s.minimized = this.backend.isMinimized(w.id);
    const st = statusFromTitle(w.title, this.config.statusGlyphs);
    if (st !== s.status) {
      const prev = s.status;
      s.status = st;
      s.statusSince = now;
      const wantIdle = (this.config.attention || {}).onIdle !== false;
      if (!first && prev === 'working' && st === 'idle' && wantIdle && w.id !== fg) this._flag(s, null);
    }
    if (w.id === fg) {
      s.lastFocusedAt = now;
      if (s.attention) { s.attention = false; s.note = null; }
    }
  }

  _flag(s, note) {
    if (s.attention) { if (note) s.note = note; return; }
    s.attention = true;
    s.note = note;
    this.emit('attention', this._view(s));
  }

  _adopt(w, now) {
    const s = this._blank({
      id: crypto.randomUUID(), pid: w.pid, hwnd: w.id, exe: w.exe, title: w.title, createdAt: now, hadWindow: true,
      status: statusFromTitle(w.title, this.config.statusGlyphs), statusSince: now,
    });
    this.sessions.set(s.id, s);
  }

  // ---- commands -------------------------------------------------------------------------

  launch({ profileName, cwd, label, resume } = {}) {
    const p = (this.config.profiles || []).find((x) => x.name === profileName);
    if (!p) throw new Error(`Unknown profile "${profileName}"`);
    let command = p.command || '';
    let target = null;
    if (resume) {
      target = this._resumeTarget(label);
      // Remembered session -> precise resume by id; unknown name -> Claude matches its own
      // session titles; no name -> Claude's interactive session picker opens in the window.
      command = withResume(command, target ? target.sessionId : ((label || '').trim() || null));
    } else if (this.config.nameClaudeSession !== false) {
      command = withSessionName(command, label);
    }
    let want = cwd || (target && target.cwd) || '';
    // Only the remembered folder may be stood in for; one the user typed must exist, or a typo would
    // quietly resume the conversation somewhere else.
    if (target && (!cwd || sameDir(cwd, target.cwd))) want = this._resumeDir(target.cwd, target.sessionId) || want;
    const dir = expandHome(want || p.cwd || '~');
    if (!fs.existsSync(dir)) throw new Error(`Folder does not exist: ${dir}`);
    const s = this._spawn(p, dir, label, command, {
      // Pre-seed identity from the remembered session so grouping/naming apply immediately.
      claudeSessionId: target ? target.sessionId : null, sessionTitle: target ? target.sessionTitle || null : null,
      lastClaudeSessionId: target ? target.sessionId : null,
    });
    if (target) this._applyRemembered(s, target.sessionId);
    this._changed(true);
    return this._view(s);
  }

  /** Start a terminal for profile `p` and track it as a pending session; `seed` pre-fills fields. */
  _spawn(p, dir, label, command, seed = {}) {
    const id = crypto.randomUUID();
    const env = { ...(p.env || {}), SATCHEL_ID: id, SATCHEL_PROFILE: p.name, SATCHEL_EVENTS: EVENTS_FILE };
    const { pid } = this.terminal.launch({ cwd: dir, env, title: label || p.name, command, shell: p.shell });
    const s = this._blank({
      id, label: (label || '').trim(), profile: p.name, group: p.group || this.config.defaultGroup, cwd: dir,
      launched: true, pid, pending: true, pendingSince: Date.now(), ...seed,
    });
    this.sessions.set(id, s);
    return s;
  }

  // ---- reopen closed windows (like a browser's "reopen closed tab") -----------------------

  /** What reopening a closed window needs: where, under which account, which conversation. */
  _closedRecord(s) {
    return {
      name: s.label || s.sessionTitle || cleanTitle(s.title, this.config.statusGlyphs) || s.profile || 'shell',
      profile: s.profile, cwd: s.cwd, label: s.label || '', group: s.group, groupLocked: !!s.groupLocked,
      // The window's latest conversation with content resumes (even if Claude had exited); Claude
      // running without one starts fresh; anything else is a shell.
      resumeId: (s.claudeSessionId && (s.hadPrompt || s.sessionTitle) ? s.claudeSessionId : s.lastClaudeSessionId) || null,
      claude: !!s.claudeSessionId || s.status !== 'unknown',
      sessionTitle: s.sessionTitle || null,
      placement: s.placement || null,
    };
  }

  /**
   * Push closed windows onto the reopen stack. Windows closing in one burst (a PC restart closes
   * them all within seconds) share an entry, so one reopen brings the whole set back.
   */
  _rememberClosed(list, at, burstMs = CLOSE_BURST_MS) {
    const windows = list.map((s) => this._closedRecord(s));
    const top = this.closed[this.closed.length - 1];
    if (top && Math.abs(at - top.at) < burstMs) { top.windows.push(...windows); top.at = Math.max(top.at, at); }
    else this.closed.push({ at, windows });
    if (this.closed.length > MAX_CLOSED) this.closed.splice(0, this.closed.length - MAX_CLOSED);
    this._saveClosed();
  }

  _saveClosed() {
    if (typeof this.store.saveClosed === 'function') {
      try { this.store.saveClosed(this.closed); } catch (e) { this.emit('error', e); }
    }
    this.emit('closed', this.closedList());
  }

  /** The reopen stack for menus, newest first; `index` is what reopenClosed() takes. */
  closedList() {
    return this.closed.map((e, index) => ({ index, at: e.at, count: e.windows.length, names: e.windows.map((w) => w.name) })).reverse();
  }

  /**
   * Reopen a closed entry (default: the most recent): each window comes back in its folder, under
   * its account, resuming its Claude conversation, and goes back to its old place on screen.
   */
  reopenClosed(index = this.closed.length - 1) {
    const entry = this.closed[index];
    if (!entry) throw new Error('Nothing to reopen');
    this.closed.splice(index, 1);
    const opened = [];
    const errors = [];
    for (const rec of entry.windows) {
      try { const s = this._reopen(rec); if (s) opened.push(s); } catch (e) { errors.push(`${rec.name}: ${e.message}`); }
    }
    this._saveClosed();
    this._changed(true);
    return { opened: opened.map((s) => this._view(s)), errors };
  }

  _reopen(rec) {
    const profiles = this.config.profiles || [];
    // Windows adopted without a known account were plain shells: a profile without a command fits.
    const p = profiles.find((x) => x.name === rec.profile) || (!rec.profile && profiles.find((x) => !x.command));
    if (!p) throw new Error(rec.profile ? `profile "${rec.profile}" no longer exists` : 'no shell profile (one without a command) to reopen it with');
    // Open in another window meanwhile (resumed by hand): attaching it twice would be wrong, so the
    // window comes back as a plain shell instead.
    const elsewhere = !!rec.resumeId && [...this.sessions.values()].some((s) => s.claudeSessionId === rec.resumeId);
    const resumeId = elsewhere ? null : rec.resumeId;
    let command = p.command || '';
    if (resumeId) command = withResume(command, resumeId);
    else if (/^claude(\s|$)/.test(command) && (elsewhere || !rec.claude)) command = ''; // same account, plain shell
    else if (this.config.nameClaudeSession !== false) command = withSessionName(command, rec.label);
    const want = rec.cwd ? expandHome(rec.cwd) : null;
    const dir = (resumeId ? this._resumeDir(want, resumeId) : (want && fs.existsSync(want) ? want : null)) || expandHome(p.cwd || '~');
    const s = this._spawn(p, dir, rec.label, command, {
      group: rec.group || p.group || this.config.defaultGroup, groupLocked: !!rec.groupLocked,
      claudeSessionId: resumeId, lastClaudeSessionId: resumeId, sessionTitle: resumeId ? rec.sessionTitle : null, hadPrompt: !!resumeId,
      restorePlacement: rec.placement,
    });
    if (resumeId) this._applyRemembered(s, resumeId);
    return s;
  }

  /** Remember where a window sits (normal rect, maximized and on which monitor, minimized). */
  _capturePlacement(s) {
    if (typeof this.backend.placement !== 'function') return;
    let p = null;
    try { p = this.backend.placement(s.hwnd); } catch { return; }
    if (!p) return;
    const prev = s.placement || {};
    if (p.minimized) s.placement = { ...prev, minimized: true }; // a minimized window's rect is meaningless
    else if (p.maximized) s.placement = { rect: prev.rect || null, maxAt: { x: Math.round(p.x + p.width / 2), y: Math.round(p.y + p.height / 2) }, maximized: true, minimized: false };
    else s.placement = { rect: { x: p.x, y: p.y, width: p.width, height: p.height }, maximized: false, minimized: false };
  }

  /** Put a reopened window back where it was — skipping positions on a monitor that is gone. */
  _applyPlacement(hwnd, pl) {
    const b = this.backend;
    if (!pl || typeof b.setBoundsPhysical !== 'function') return;
    try {
      const mons = typeof b.monitors === 'function' ? b.monitors() : null;
      const onScreen = (x, y) => !mons || mons.some((m) => x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height);
      const r = pl.rect;
      if (r && onScreen(r.x + r.width / 2, r.y + r.height / 2)) b.setBoundsPhysical(hwnd, r);
      // Maximized all along (no normal rect known): move it onto its monitor first, then maximize.
      else if (pl.maximized && pl.maxAt && onScreen(pl.maxAt.x, pl.maxAt.y)) b.setBoundsPhysical(hwnd, { x: pl.maxAt.x - 300, y: pl.maxAt.y - 200, width: 600, height: 400 });
      if (pl.maximized && typeof b.maximize === 'function') b.maximize(hwnd);
      if (pl.minimized) b.minimize(hwnd);
    } catch (e) { this.emit('error', e); }
  }

  /**
   * Resolve "resume by name" against the remembered sessions (label first, then Claude's own
   * session title; titled records beat untitled ones, then newest wins). A name that matches a
   * session already open in a window is an error: attaching it twice would be wrong, and quietly
   * resuming an older same-name conversation instead (e.g. the one a /clear left behind) is worse.
   */
  _resumeTarget(label) {
    const name = String(label || '').trim().toLowerCase();
    if (!name) return null;
    const live = new Set([...this.sessions.values()].map((s) => s.claudeSessionId).filter(Boolean));
    let best = null;
    let liveHit = null;
    for (const [sessionId, r] of Object.entries(this.names)) {
      const rank = (r.label || '').trim().toLowerCase() === name ? 2
        : (r.sessionTitle || '').trim().toLowerCase() === name ? 1 : 0;
      if (!rank) continue;
      if (live.has(sessionId)) { liveHit = r; continue; }
      // Same rank: a record with a session title definitely holds a real conversation (Claude only
      // titles sessions with content) — prefer it over an untitled one, then take the newest.
      const better = !best
        || rank > best.rank
        || (rank === best.rank && !!r.sessionTitle !== !!best.sessionTitle && !!r.sessionTitle)
        || (rank === best.rank && !!r.sessionTitle === !!best.sessionTitle && (r.updatedAt || 0) > (best.updatedAt || 0));
      if (better) best = { sessionId, rank, ...r };
    }
    if (liveHit) throw new Error(`"${(liveHit.label || liveHit.sessionTitle || '').trim()}" is already open — focus that window instead`);
    return best;
  }

  /** Closed-but-remembered Claude sessions, newest first — the "Resume" suggestions in the dialog. */
  resumeCandidates() {
    const live = new Set([...this.sessions.values()].map((s) => s.claudeSessionId).filter(Boolean));
    const all = Object.entries(this.names)
      .filter(([id, r]) => !live.has(id) && ((r.label || '').trim() || (r.sessionTitle || '').trim()))
      .map(([sessionId, r]) => ({
        sessionId, name: (r.label || '').trim() || (r.sessionTitle || '').trim(),
        titled: !!r.sessionTitle, group: r.group || null, cwd: r.cwd || null, updatedAt: r.updatedAt || 0,
      }));
    // One suggestion per name, keeping the record _resumeTarget would pick (titled first, newest).
    const byName = new Map();
    for (const c of all) {
      const k = c.name.toLowerCase();
      const cur = byName.get(k);
      if (!cur || (c.titled !== cur.titled ? c.titled : c.updatedAt > cur.updatedAt)) byName.set(k, c);
    }
    return [...byName.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 50)
      .map(({ titled, ...c }) => c);
  }

  /** The folder to offer for one picked suggestion (too much disk work to do for the whole list). */
  resumeFolder(sessionId) {
    const r = this.names[sessionId];
    return r ? this._resumeDir(r.cwd, sessionId) || r.cwd || null : null;
  }

  /**
   * Where to resume conversation `sessionId`: the folder Satchel remembers for it (the last one
   * Claude worked in) while that exists — else the folder the conversation was started in. A
   * session that moved into a git worktree leaves a folder behind that is gone once the worktree
   * is removed, while Claude keeps the transcript under the start folder. Null: neither exists.
   */
  _resumeDir(remembered, sessionId) {
    const dir = remembered ? expandHome(remembered) : null;
    if (dir && fs.existsSync(dir)) return dir;
    const start = this._claudeStartDir(sessionId);
    return start && fs.existsSync(start) ? start : null;
  }

  /** The folder a Claude conversation was started in, read from Claude's own transcript. */
  _claudeStartDir(sessionId) {
    if (!/^[\w-]{8,}$/.test(sessionId || '')) return null;
    const configDirs = new Set((this.config.profiles || []).map((p) => p.env && p.env.CLAUDE_CONFIG_DIR).filter(Boolean).map(expandHome));
    configDirs.add(path.join(os.homedir(), '.claude'));
    for (const configDir of configDirs) {
      const projects = path.join(configDir, 'projects');
      let entries = [];
      try { entries = fs.readdirSync(projects); } catch { continue; }
      for (const project of entries) {
        const file = path.join(projects, project, `${sessionId}.jsonl`);
        if (!fs.existsSync(file)) continue;
        try { const dir = firstCwd(file); if (dir) return dir; } catch { /* unreadable: try the next one */ }
      }
    }
    return null;
  }

  get(id) { return this.sessions.get(id) || null; }

  /** Resolve a session by full id, id prefix, or pid (for the CLI). */
  findId(ref) {
    if (this.sessions.has(ref)) return ref;
    for (const s of this.sessions.values()) {
      if (String(s.pid) === String(ref) || s.id.startsWith(String(ref))) return s.id;
    }
    throw new Error(`No session matches "${ref}"`);
  }

  _need(id) { const s = this.sessions.get(id); if (!s) throw new Error('Unknown session'); return s; }
  _needWin(id) { const s = this._need(id); if (s.hwnd == null) throw new Error('Session has no window (yet)'); return s; }

  focus(id) {
    const s = this._needWin(id);
    this.backend.focus(s.hwnd);
    s.lastFocusedAt = Date.now();
    s.attention = false;
    s.note = null;
    this._changed(true);
  }
  rename(id, label) { this._need(id).label = (label || '').trim(); this._changed(true); }
  setGroup(id, group) {
    const s = this._need(id);
    s.group = group || this.config.defaultGroup;
    s.groupLocked = true; // a user choice beats hook-based auto-grouping
    this._changed(true);
  }
  close(id) { this.backend.close(this._needWin(id).hwnd); }
  minimize(id) { this.backend.minimize(this._needWin(id).hwnd); this._changed(); }
  restore(id) { this.backend.restore(this._needWin(id).hwnd); this._changed(); }
  forget(id) {
    const s = this._need(id);
    if (s.hwnd != null) this.ignored.add(`${s.pid}:${s.hwnd}`);
    this.sessions.delete(id);
    this._changed(true);
  }

  groupNames() {
    const names = (this.config.groups || []).map((g) => g.name);
    for (const s of this.sessions.values()) if (s.group && !names.includes(s.group)) names.push(s.group);
    if (this.config.defaultGroup && !names.includes(this.config.defaultGroup)) names.push(this.config.defaultGroup);
    return names;
  }

  /** The user's order (rows dragged into place) first, then the rest, oldest first. */
  _ordered() {
    const key = (s) => (s.order == null ? Infinity : s.order);
    return [...this.sessions.values()].sort((a, b) => (key(a) - key(b)) || (a.createdAt - b.createdAt));
  }

  /**
   * Put session `id` right before (or, with `after`, right behind) session `targetId`; without a
   * target it goes to the end. The order is the one of rows, chips, Ctrl+1..9, Tile and Cascade.
   */
  move(id, targetId, after = false) {
    this._need(id);
    const ids = this._ordered().map((s) => s.id).filter((x) => x !== id);
    const at = targetId && targetId !== id ? ids.indexOf(targetId) : -1;
    ids.splice(at < 0 ? ids.length : at + (after ? 1 : 0), 0, id);
    ids.forEach((x, i) => { this.sessions.get(x).order = i; });
    this._changed(true);
  }
  _inGroup(group) {
    return this._ordered().filter((s) => s.hwnd != null && (!group || group === 'All' || s.group === group));
  }
  _area(displayId) {
    const displays = this.screen.getAllDisplays();
    const d = displays.find((x) => x.id === displayId) || this.screen.getPrimaryDisplay();
    return d.workArea;
  }

  tile(group, displayId) {
    const list = this._inGroup(group);
    const rects = gridLayout(list.length, this._area(displayId));
    list.forEach((s, i) => this.backend.setBounds(s.hwnd, rects[i]));
    return list.length;
  }
  cascade(group, displayId) {
    const list = this._inGroup(group);
    const rects = cascadeLayout(list.length, this._area(displayId));
    list.forEach((s, i) => this.backend.setBounds(s.hwnd, rects[i]));
    return list.length;
  }
  minimizeGroup(group) {
    const list = this._inGroup(group);
    list.forEach((s) => this.backend.minimize(s.hwnd));
    this._changed();
    return list.length;
  }

  /** Bring every non-minimized window of a group to the front; activate the most-recently-used one. */
  raiseGroup(group) {
    const list = this._inGroup(group)
      .filter((s) => !this.backend.isMinimized(s.hwnd))
      .sort((a, b) => (a.lastFocusedAt || 0) - (b.lastFocusedAt || 0)); // oldest first -> newest ends on top
    if (!list.length) return 0;
    if (typeof this.backend.raiseAll === 'function') this.backend.raiseAll(list.map((s) => s.hwnd));
    else list.forEach((s) => this.backend.focus(s.hwnd)); // fallback: sequential activation
    const top = list[list.length - 1];
    top.lastFocusedAt = Date.now();
    if (top.attention) { top.attention = false; top.note = null; }
    this._changed(true);
    return list.length;
  }
  displays() {
    const primary = this.screen.getPrimaryDisplay().id;
    return this.screen.getAllDisplays().map((d) => ({
      id: d.id, label: d.label || 'Display', bounds: d.bounds, workArea: d.workArea, scaleFactor: d.scaleFactor, primary: d.id === primary,
    }));
  }

  // ---- Claude Code hook events ----------------------------------------------------------

  /**
   * Find the session a hook event belongs to:
   *   1. SATCHEL_ID env var (sessions we launched)
   *   2. Claude session id seen before
   *   3. process tree: walk up from the hook's parent (and from Claude's pid) to the nearest terminal
   *      process, and take the session that owns a pid on the way
   * SessionStart tries the process tree before the session id: a `claude --resume` may bring a known
   * session id into a *different* window than the one that ran it last.
   * `ctx` carries the process chain between attempts for the same event (see _hookChain).
   */
  _sessionForHook(ev, ctx = {}) {
    if (ev.satchelId && this.sessions.has(ev.satchelId)) return this.sessions.get(ev.satchelId);
    const all = [...this.sessions.values()];
    const bySessionId = () => (ev.sessionId ? all.find((x) => x.claudeSessionId === ev.sessionId) : null) || null;
    const byTree = () => {
      const chain = this._hookChain(ev, ctx);
      if (!chain.length) return null;
      const byPid = new Map(all.filter((x) => x.pid).map((x) => [x.pid, x]));
      for (const p of chain) if (byPid.has(p)) return byPid.get(p);
      return null;
    };
    return ev.event === 'SessionStart' ? (byTree() || bySessionId()) : (bySessionId() || byTree());
  }

  /**
   * The hook's ancestors, its parent first, then those of Claude itself (`claudePid`, from
   * CLAUDE_PID): the shell that ran the hook has often exited by the time the event is read, which
   * cuts the walk from `ppid` short — Claude's process lives as long as the session. Read once per
   * event (the deep walk costs a `ps -l` run) and reused by later attempts.
   */
  _hookChain(ev, ctx) {
    if (ctx.chain) return ctx.chain;
    const chain = [];
    const getParents = this.backend.processParentsDeep || this.backend.processParents;
    if ((ev.ppid || ev.claudePid) && typeof getParents === 'function') {
      const parents = getParents.call(this.backend);
      for (const start of [ev.ppid, ev.claudePid]) {
        for (let p = start, n = 0; p && n < 16 && !chain.includes(p); p = parents.get(p), n++) chain.push(p);
      }
    }
    // The nearest terminal process on the way up is the window Claude runs in; the walk ends
    // there. Above it are only whatever started that terminal — possibly another terminal
    // Satchel tracks (a terminal opened from a terminal), which must not get this window's events.
    const adopt = new Set((this.config.adoptExecutables || []).map((s) => s.toLowerCase()));
    const cut = chain.findIndex((pid) => { const img = this.backend.processImage(pid); return !!img && adopt.has(path.basename(img).toLowerCase()); });
    ctx.terminal = cut >= 0 ? chain[cut] : null;
    ctx.chain = cut >= 0 ? chain.slice(0, cut + 1) : chain;
    return ctx.chain;
  }

  /**
   * The terminal an adoption sweep could still turn into a match for this event: the nearest one
   * on its chain, unless adoption is off or the user told Satchel to forget that window. Null for
   * Claude sessions without a terminal (the Agent SDK inside another app).
   */
  _pendingTerminal(ev, ctx) {
    this._hookChain(ev, ctx);
    const t = ctx.terminal;
    if (!t || this.config.adoptForeign === false) return null;
    return [...this.ignored].some((k) => Number(k.split(':')[0]) === t) ? null : t;
  }

  /**
   * An adoption sweep on behalf of a hook event, right now — at most once per HOOK_SWEEP_MS. Inside
   * that window one trailing sweep is scheduled for whatever is still waiting by then (polling may
   * be slow: every 5 s, 25 s in the tray). Returns true if it ran now.
   */
  _hookSweep(now) {
    const run = (t) => { this._lastHookSweep = t; this._pollFull(t, { forced: true }); };
    const wait = this._lastHookSweep + HOOK_SWEEP_MS - now;
    if (wait <= 0) { run(now); return true; }
    if (!this._hookSweepTimer) {
      this._hookSweepTimer = setTimeout(() => {
        this._hookSweepTimer = null;
        if (!this._hookQueue.length) return; // a regular sweep got there first
        try { run(Date.now()); } catch (e) { this.emit('error', e); }
      }, wait);
      if (typeof this._hookSweepTimer.unref === 'function') this._hookSweepTimer.unref();
    }
    return false;
  }

  /** Retry the waiting hook events (after every full sweep); expired ones go away silently. */
  _retryHooks(now) {
    if (!this._hookQueue.length) return;
    const queue = this._hookQueue;
    this._hookQueue = [];
    for (const item of queue) {
      if (now - item.at > HOOK_WAIT_MS) continue;
      const s = this._sessionForHook(item.ev, item.ctx);
      if (!s) { this._hookQueue.push(item); continue; }
      this._applyHook(s, item.ev);
      this.emit('hookLate', item.ev, now - item.at);
    }
  }

  /**
   * Refresh each window's live shell cwd (adopted shells, and launched ones after a `cd`).
   * Sessions with a running Claude keep the hook-reported directory — that is the project dir.
   * Costs two helper processes, so it runs on a slow cadence plus on demand (context menu).
   */
  refreshCwds() {
    if (typeof this.backend.shellCwds !== 'function') return;
    const targets = [...this.sessions.values()].filter((s) => s.hwnd != null && s.pid && !s.claudeSessionId);
    if (!targets.length) return;
    let cwds;
    try { cwds = this.backend.shellCwds(targets.map((s) => s.pid)); } catch { return; }
    let changed = false;
    for (const s of targets) {
      const cwd = cwds.get(s.pid);
      if (cwd && cwd !== s.cwd) { s.cwd = cwd; changed = true; }
    }
    if (changed) this._changed();
  }

  /** Bring back what the user gave this Claude session last time it was in a window (label, group). */
  _applyRemembered(s, sessionId) {
    const rec = sessionId ? this.names[sessionId] : null;
    if (!rec) return;
    if (!s.label && rec.label) s.label = rec.label;
    if (!s.groupLocked && rec.groupLocked && rec.group) { s.group = rec.group; s.groupLocked = true; }
    if (!s.sessionTitle && rec.sessionTitle) s.sessionTitle = rec.sessionTitle;
  }

  /**
   * Event shape: see hooks/claude-code-hook.js. Returns true if a session matched (now). An event
   * whose process chain leads to a terminal Satchel has not adopted yet forces an adoption sweep;
   * if that does not find the window either, it waits (HOOK_WAIT_MS) and is retried after later
   * sweeps. A newer event of the same Claude session replaces a waiting one.
   */
  applyHookEvent(ev) {
    if (!ev || typeof ev !== 'object') return false;
    if (ev.sessionId) this._hookQueue = this._hookQueue.filter((x) => x.ev.sessionId !== ev.sessionId);
    const ctx = {};
    let s = this._sessionForHook(ev, ctx);
    if (!s) {
      const terminal = this._pendingTerminal(ev, ctx);
      if (!terminal) return false; // no terminal to wait for (e.g. an Agent SDK session)
      // From here on only that terminal can match by tree: the hook's shell is gone, and a new
      // terminal that reuses its pid must not pick up this event.
      ctx.chain = [terminal];
      const now = Date.now();
      if (this._hookSweep(now)) s = this._sessionForHook(ev, ctx);
      if (!s) {
        this._hookQueue = this._hookQueue.filter((x) => now - x.at <= HOOK_WAIT_MS);
        this._hookQueue.push({ ev, ctx, at: now });
        if (this._hookQueue.length > HOOK_QUEUE_MAX) this._hookQueue.splice(0, this._hookQueue.length - HOOK_QUEUE_MAX);
        return false;
      }
    }
    this._applyHook(s, ev);
    return true;
  }

  _applyHook(s, ev) {
    if (ev.event === 'SessionStart' && ev.sessionId && ev.sessionId !== s.claudeSessionId) {
      // Another Claude session took over this window (`/clear`, a fresh `claude`, `--resume` of a
      // different conversation): drop the previous conversation's automatic name.
      s.sessionTitle = null;
      // A resumed/forked/compacted conversation has content; a fresh one has nothing yet — Claude
      // only writes a transcript once something is said, so its id is not resumable until then.
      s.hadPrompt = ['resume', 'fork', 'compact'].includes(ev.source);
      // The conversation now lives here — no other window may still answer to its id.
      for (const o of this.sessions.values()) {
        if (o === s) continue;
        if (o.claudeSessionId === ev.sessionId) o.claudeSessionId = null;
        if (o.lastClaudeSessionId === ev.sessionId) o.lastClaudeSessionId = null;
      }
    }
    if (ev.sessionId) s.claudeSessionId = ev.sessionId;
    if (ev.cwd) s.cwd = ev.cwd;
    // Sort adopted windows into the group of the account they run under (the profile is tracked
    // even when the user pinned the group: "+ New" offers the account of the active window).
    if (ev.configDir) {
      const prof = (this.config.profiles || []).find((p) => p.env && sameDir(p.env.CLAUDE_CONFIG_DIR, ev.configDir));
      if (prof) { s.profile = prof.name; if (!s.groupLocked) s.group = prof.group || s.group; }
    }
    this._applyRemembered(s, ev.sessionId);
    // Claude's own session name (/rename, --name, or the generated topic) — the row's automatic name.
    if (typeof ev.sessionTitle === 'string' && ev.sessionTitle.trim()) s.sessionTitle = ev.sessionTitle.trim();
    const fg = this.backend.foreground();
    const onHook = (this.config.attention || {}).onHook !== false;
    const away = s.hwnd == null || s.hwnd !== fg;
    switch (ev.event) {
      case 'UserPromptSubmit': s.attention = false; s.note = null; s.hadPrompt = true; break;
      case 'Stop': s.hadPrompt = true; if (onHook && away) this._flag(s, 'Finished'); break;
      case 'Notification': if (onHook && away) this._flag(s, ev.message || 'Needs your attention'); break;
      case 'SessionEnd':
        // Claude exited (or /clear'ed): the id no longer identifies this window, so a later --resume
        // elsewhere is not misattributed to it. The name stays — it is still what ran here last.
        if (!ev.sessionId || ev.sessionId === s.claudeSessionId) s.claudeSessionId = null;
        break;
      default: break;
    }
    // Remember the window's latest conversation with content: a reopen resumes it even after Claude
    // exited here, or after a /clear started a new conversation nobody has typed into yet.
    if (s.claudeSessionId && (s.hadPrompt || s.sessionTitle)) s.lastClaudeSessionId = s.claudeSessionId;
    this._changed(true);
  }

  /** The session whose window is in the foreground, else the one focused most recently. */
  _lastActive() {
    let best = null;
    for (const s of this.sessions.values()) {
      if (s.hwnd == null) continue;
      if (s.hwnd === this.fg) return s;
      if (s.lastFocusedAt && (!best || s.lastFocusedAt > best.lastFocusedAt)) best = s;
    }
    return best;
  }

  /** The session whose window is in the foreground; while Satchel itself is focused, the last one. */
  _focusedId() {
    const fg = this.fg;
    if (fg == null) return null;
    const s = this._lastActive();
    if (!s) return null;
    return s.hwnd === fg || this.isOwnWindow(fg) ? s.id : null;
  }

  /** "+ New" preselects the profile (Claude account) of the terminal the user was just working in. */
  activeProfile() {
    const s = this._lastActive();
    return s && s.profile && (this.config.profiles || []).some((p) => p.name === s.profile) ? s.profile : null;
  }

  // ---- snapshots / persistence ----------------------------------------------------------

  _view(s, focusedId = this._focusedId()) {
    const group = (this.config.groups || []).find((g) => g.name === s.group);
    const profile = s.profile ? (this.config.profiles || []).find((p) => p.name === s.profile) : null;
    return {
      id: s.id, label: s.label, profile: s.profile, group: s.group,
      color: (group && group.color) || (profile && profile.color) || '#8b95a5',
      pid: s.pid, hwnd: s.hwnd, exe: s.exe, title: s.title,
      cleanTitle: cleanTitle(s.title, this.config.statusGlyphs),
      sessionTitle: s.sessionTitle,
      status: s.status, statusSince: s.statusSince, attention: s.attention, note: s.note,
      cwd: s.cwd, createdAt: s.createdAt, launched: s.launched, minimized: s.minimized, pending: s.pending,
      claudeSessionId: s.claudeSessionId, focused: s.id === focusedId,
    };
  }

  snapshot() { const f = this._focusedId(); return this._ordered().map((s) => this._view(s, f)); }

  _changed(force = false) {
    const snap = this.snapshot();
    // Compare without the raw title: it carries Claude's spinner glyph, which rotates every tick
    // while a session works — repainting the UI for that would keep the renderer busy for nothing
    // visible (the topic lives in cleanTitle, the animation is CSS).
    const key = JSON.stringify(snap.map(({ title, ...rest }) => rest));
    if (force || key !== this.lastEmitted) {
      this.lastEmitted = key;
      this.emit('update', snap);
    }
    this.persist();
  }

  persist() {
    const list = this._ordered().map((s) => Object.fromEntries(PERSIST_FIELDS.map((k) => [k, s[k]])));
    const json = JSON.stringify(list);
    if (json !== this.lastPersisted) {
      this.lastPersisted = json;
      try { this.store.saveSessions(list); } catch (e) { this.emit('error', e); }
    }
    this._persistNames();
  }

  /** Remember label/group/title per Claude session id, so they come back with `claude --resume`. */
  _persistNames() {
    if (typeof this.store.saveNames !== 'function') return;
    let changed = false;
    for (const s of this.sessions.values()) {
      if (!s.claudeSessionId) continue;
      // A fresh session nobody has prompted yet has no transcript — remembering its id would
      // later resolve a resume-by-name to an id Claude does not recognize.
      if (!s.hadPrompt && !s.sessionTitle && !this.names[s.claudeSessionId]) continue;
      const prev = this.names[s.claudeSessionId];
      const rec = { label: s.label || '', group: s.group, groupLocked: !!s.groupLocked, sessionTitle: s.sessionTitle || null, cwd: s.cwd || null, updatedAt: prev ? prev.updatedAt : Date.now() };
      const same = prev && prev.label === rec.label && prev.group === rec.group && prev.groupLocked === rec.groupLocked && prev.sessionTitle === rec.sessionTitle && prev.cwd === rec.cwd;
      if (same) continue;
      rec.updatedAt = Date.now();
      this.names[s.claudeSessionId] = rec;
      changed = true;
    }
    if (!changed) return;
    const ids = Object.keys(this.names);
    if (ids.length > MAX_NAMES) {
      ids.sort((a, b) => (this.names[b].updatedAt || 0) - (this.names[a].updatedAt || 0));
      for (const id of ids.slice(MAX_NAMES)) delete this.names[id];
    }
    try { this.store.saveNames(this.names); } catch (e) { this.emit('error', e); }
  }
}

module.exports = { SessionManager, withSessionName, withResume, shellQuote };
