// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PEDREA, spol. s r. o.
'use strict';
// The shared "New session" dialog, opened by "+ New" (and Ctrl+N) in both panel and docked mode.
(() => {
  const api = window.satchel;
  const $ = (s) => document.querySelector(s);
  let profiles = [];
  let candidates = []; // closed-but-remembered Claude sessions, for "Resume"

  const showErr = (msg) => { const e = $('#err'); e.textContent = msg; e.hidden = !msg; };
  const cleanMsg = (e) => (e && e.message ? e.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : String(e));

  // Each profile remembers the folder it was last launched in.
  const lastCwd = (name) => { try { return localStorage.getItem(`lastCwd:${name}`); } catch { return null; } };
  function syncCwd() {
    const p = profiles.find((x) => x.name === $('#profile').value);
    $('#cwd').value = p ? (lastCwd(p.name) || p.cwd || '~') : '';
  }

  // Resume mode: the label becomes "which session to continue" — suggest the remembered ones,
  // and when a suggestion is picked, bring its folder along.
  function syncResume() {
    const on = $('#resume').checked;
    if (on) $('#label').setAttribute('list', 'known'); else $('#label').removeAttribute('list');
    $('#label').placeholder = on ? 'session to resume (empty = choose in the window)' : 'what is this session about?';
    $('#launch').textContent = on ? 'Resume' : 'Launch';
  }
  async function labelInput() {
    if (!$('#resume').checked) return;
    const v = $('#label').value.trim().toLowerCase();
    const c = candidates.find((x) => x.name.toLowerCase() === v);
    if (!c) return;
    if (c.cwd) $('#cwd').value = c.cwd;
    // The remembered folder may be gone; show the one the session would really resume in, unless
    // the field was changed in the meantime.
    const shown = $('#cwd').value;
    let dir = null;
    try { dir = await api.resumeFolder(c.sessionId); } catch { /* keep the remembered one */ }
    if (dir && $('#cwd').value === shown) $('#cwd').value = dir;
  }
  function fillKnown() {
    const dl = $('#known');
    dl.textContent = '';
    for (const c of candidates) {
      const o = document.createElement('option');
      o.value = c.name;
      if (c.group) o.label = c.group;
      dl.appendChild(o);
    }
  }

  async function launch() {
    const req = { profileName: $('#profile').value, cwd: $('#cwd').value.trim(), label: $('#label').value.trim(), resume: $('#resume').checked };
    if (!req.profileName) return showErr('No profiles configured — edit config.json');
    $('#launch').disabled = true;
    showErr('');
    try {
      const started = await api.launch(req);
      try {
        localStorage.setItem('lastProfile', req.profileName);
        // Where it really started: a resume may have replaced a folder that is gone.
        if (req.cwd) localStorage.setItem(`lastCwd:${req.profileName}`, started.cwd);
      } catch { /* ignore */ }
      api.newSessionDone();
    } catch (e) {
      showErr(cleanMsg(e));
      $('#launch').disabled = false;
    }
  }

  async function init() {
    bind(); // first, so that Cancel and Escape work while the rest is loading
    let cfg = { profiles: [] };
    try { cfg = await api.getConfig(); } catch (e) { showErr(cleanMsg(e)); }
    profiles = cfg.profiles || [];
    $('#profile').innerHTML = profiles.map((p) => `<option value="${p.name}">${p.name}${p.group ? ` (${p.group})` : ''}</option>`).join('');
    // Preselect the account of the terminal the user was just in; else the one used last.
    let pre = null;
    try { pre = await api.activeProfile(); } catch { /* ignore */ }
    if (!pre) try { pre = localStorage.getItem('lastProfile'); } catch { /* ignore */ }
    if (pre && profiles.some((p) => p.name === pre)) $('#profile').value = pre;
    if (!profiles.length) { $('#launch').disabled = true; showErr('No profiles configured — edit config.json'); }
    syncCwd();

    try { candidates = await api.resumeCandidates(); } catch { candidates = []; }
    fillKnown();
  }

  function bind() {
    $('#profile').addEventListener('change', syncCwd);
    $('#resume').addEventListener('change', syncResume);
    $('#label').addEventListener('input', labelInput);
    $('#browse').addEventListener('click', async () => { const d = await api.pickDir($('#cwd').value); if (d) $('#cwd').value = d; });
    $('#f').addEventListener('submit', (e) => { e.preventDefault(); launch(); });
    $('#cancel').addEventListener('click', () => api.newSessionDone());
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') api.newSessionDone(); });
    // The window follows the form's height, so an error message never covers or pushes out the buttons.
    const fit = () => {
      const pad = parseFloat(getComputedStyle(document.body).paddingTop) + parseFloat(getComputedStyle(document.body).paddingBottom);
      api.newSessionSize($('#f').getBoundingClientRect().height + pad).catch(() => {});
    };
    new ResizeObserver(fit).observe($('#f'));
    $('#label').focus();
  }

  init();
})();
