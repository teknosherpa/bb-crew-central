// Small progressive enhancements. Every page also works without JavaScript.
(function () {
  'use strict';
  // Confirmation prompts for significant actions
  document.addEventListener('submit', function (e) {
    const btn = e.submitter || e.target.querySelector('[data-confirm]');
    const msg = (btn && btn.getAttribute('data-confirm')) || e.target.getAttribute('data-confirm');
    if (msg && !window.confirm(msg)) { e.preventDefault(); return; }
    // Prevent duplicate submissions
    const once = e.target.querySelector('[data-once]');
    if (once) {
      if (e.target.dataset.submitted) { e.preventDefault(); return; }
      e.target.dataset.submitted = '1';
      once.dataset.label = once.textContent;
      setTimeout(function () { once.disabled = true; once.textContent = 'Saving…'; }, 0);
    }
    remember(e.target);
  });

  // When something was entered wrong, "Go back and fix it" returns to the form with everything still filled in (Kris, 2026-12-30).
  // The entries stay in this tab only, never include passwords, and are dropped as soon as any other page opens.
  const LAST = 'lastForm';
  const here = function () { return location.pathname + location.search; };
  const readLast = function () { try { return JSON.parse(sessionStorage.getItem(LAST) || 'null'); } catch (e) { return null; } };
  const writeLast = function (v) { try { if (v) sessionStorage.setItem(LAST, JSON.stringify(v)); else sessionStorage.removeItem(LAST); } catch (e) { /* storage off or full */ } };
  const editable = function (form) { return Array.prototype.filter.call(form.elements, function (i) { return i.name && ['hidden', 'file', 'password', 'submit', 'button'].indexOf(i.type) < 0; }); };
  const formsHere = function () { return Array.prototype.slice.call(document.forms); };
  function remember(form) {
    if (String(form.getAttribute('method')).toLowerCase() !== 'post' || form.matches('[data-pretrip]')) return;
    writeLast({ page: here(), form: formsHere().indexOf(form), action: form.getAttribute('action'),
      files: !!Array.prototype.find.call(form.elements, function (i) { return i.type === 'file' && i.files.length; }),
      v: editable(form).map(function (i) { return [i.name, i.value, i.type === 'radio' || i.type === 'checkbox' ? i.checked : null]; }) });
  }
  // Fills the form again. "kept" means the browser brought back the page as it was, so only the message is needed.
  const giveBack = function (kept) {
    const last = readLast();
    if (!last || !last.err) return;
    writeLast(null);
    if (last.page !== here()) return;
    const form = formsHere()[last.form];
    if (!form || form.getAttribute('action') !== last.action) return;
    if (!kept) {
      const left = last.v.slice();
      editable(form).forEach(function (i) {
        const box = i.type === 'radio' || i.type === 'checkbox';
        const n = left.findIndex(function (x) { return x[0] === i.name && (box ? x[1] === i.value : x[2] === null); });
        if (n < 0) return;
        const x = left.splice(n, 1)[0];
        if (box) i.checked = x[2]; else i.value = x[1];
      });
      form.dispatchEvent(new Event('change', { bubbles: true }));
    }
    for (let d = form.closest('details'); d; d = d.parentElement.closest('details')) d.open = true;
    const old = form.querySelector('[data-fix-note]'); if (old) old.remove();
    const note = document.createElement('div'); note.className = 'flash flash-error'; note.setAttribute('data-fix-note', ''); note.setAttribute('role', 'alert');
    note.textContent = last.err + (last.files && !kept ? ' Please choose your photos or files again.' : '');
    form.insertBefore(note, form.firstChild);
    note.scrollIntoView({ block: 'center' });
  };
  const problem = document.querySelector('[data-go-back]');
  if (problem) {
    const last = readLast();
    if (last) { last.err = problem.dataset.goBack; last.reload = problem.dataset.status !== '400'; writeLast(last); }
    problem.addEventListener('click', function (e) { if (history.length > 1) { e.preventDefault(); history.back(); } });
  } else window.addEventListener('load', function () { const last = readLast(); if (last && last.err) giveBack(false); else writeLast(null); });
  window.addEventListener('pageshow', function (e) {
    if (!e.persisted) return;
    document.querySelectorAll('[data-once]').forEach(function (b) { if (b.dataset.label) { b.disabled = false; b.textContent = b.dataset.label; } });
    formsHere().forEach(function (f) { delete f.dataset.submitted; });
    const last = readLast();
    if (last && last.err && last.reload) { location.reload(); return; } // for example an expired form: it needs a fresh page
    giveBack(true);
  });
  // Some browsers bring back a saved copy of the page on Back; the notifications list must be current.
  window.addEventListener('pageshow', function (e) { if (e.persisted && location.pathname === '/notifications') location.reload(); });
  document.addEventListener('click', function (e) {
    const ex = e.target.closest('[data-expand-all], [data-collapse-all]');
    if (ex) { const open = ex.hasAttribute('data-expand-all'); document.querySelectorAll('details.cat-group').forEach(function (d) { d.open = open; }); return; }
    const p = e.target.closest('[data-print]');
    if (p) { window.print(); return; }
    const c = e.target.closest('[data-copy]');
    if (c) {
      const input = document.querySelector(c.getAttribute('data-copy'));
      input.select();
      (navigator.clipboard ? navigator.clipboard.writeText(input.value) : Promise.reject()).then(
        function () { c.textContent = 'Copied'; }, function () { document.execCommand('copy'); c.textContent = 'Copied'; });
    }
  });
  // A required answer inside a closed category opens that category so the person can see it.
  document.addEventListener('invalid', function (e) { const d = e.target.closest && e.target.closest('details'); if (d) d.open = true; }, true);
  document.addEventListener('change', function (e) {
    if (e.target.matches('[data-autosubmit]')) e.target.form.submit();
  });
  // Announcement audience pickers
  const aud = document.querySelector('[data-audience]');
  if (aud) {
    const sync = function () {
      const v = (aud.querySelector('input:checked') || {}).value;
      document.querySelectorAll('.aud-pick').forEach(function (el) { el.hidden = el.dataset.for !== v; });
    };
    aud.addEventListener('change', sync); sync();
  }
  // Forms: show a question only when an earlier answer matches (hidden questions are disabled so they are not required)
  const conds = document.querySelectorAll('[data-show-field]');
  if (conds.length) {
    const valueOf = function (form, name) {
      return Array.prototype.filter.call(form.querySelectorAll('[name="' + name + '"]'), function (i) {
        return (i.type === 'radio' || i.type === 'checkbox') ? i.checked : true;
      }).map(function (i) { return String(i.value).toLowerCase(); });
    };
    const apply = function () {
      conds.forEach(function (el) {
        const form = el.closest('form');
        const show = valueOf(form, el.dataset.showField).indexOf(String(el.dataset.showValue).toLowerCase()) >= 0;
        el.hidden = !show;
        el.querySelectorAll('input,select,textarea').forEach(function (i) { i.disabled = !show; });
      });
    };
    document.addEventListener('change', apply); apply();
  }
  // Forms: keep a draft on this device (not files) in case signal drops; cleared after a successful submit
  const store = (function () { try { const k = '__t'; localStorage.setItem(k, k); localStorage.removeItem(k); return localStorage; } catch (e) { return null; } })();
  const clear = document.querySelector('[data-clear-draft]');
  if (clear && store) { store.removeItem('draft:' + clear.dataset.clearDraft); if (clear.dataset.clearPretrip) store.removeItem('pretrip:' + clear.dataset.clearPretrip); }
  const auto = document.querySelector('form[data-autosave]');
  if (auto && store) {
    const key = 'draft:' + auto.dataset.autosave;
    const skip = function (i) { return !i.name || i.type === 'file' || i.type === 'hidden' || i.name === '_csrf'; };
    // What the blank form looks like, so opening a form and backing out leaves nothing behind (Kris, 2026-12-12).
    const snap = function () {
      const out = {};
      auto.querySelectorAll('input,select,textarea').forEach(function (i) {
        if (skip(i)) return;
        if (i.type === 'radio') { if (i.checked) out[i.name] = i.value; return; }
        if (i.type === 'checkbox') { out[i.name] = (out[i.name] || []).concat(i.checked ? [i.value] : []); return; }
        out[i.name] = i.value;
      });
      return out;
    };
    const blank = JSON.stringify(snap());
    try {
      const saved = JSON.parse(store.getItem(key) || 'null');
      if (saved) {
        auto.querySelectorAll('input,select,textarea').forEach(function (i) {
          if (skip(i) || !(i.name in saved)) return;
          const v = saved[i.name];
          if (i.type === 'radio' || i.type === 'checkbox') i.checked = [].concat(v).indexOf(i.value) >= 0;
          else i.value = v;
        });
        const note = document.createElement('p'); note.className = 'small muted'; note.textContent = 'Restored your unfinished answers from this device. ';
        const discard = document.createElement('button'); discard.type = 'button'; discard.className = 'btn btn-sm btn-quiet'; discard.textContent = 'Start over';
        discard.addEventListener('click', function () { store.removeItem(key); window.location.reload(); });
        note.appendChild(discard);
        auto.insertBefore(note, auto.firstChild);
        auto.dispatchEvent(new Event('change', { bubbles: true }));
      }
    } catch (e) { /* ignore a damaged draft */ }
    const save = function () {
      const out = snap();
      // Nothing entered yet (or everything cleared): keep no draft.
      if (JSON.stringify(out) === blank) { store.removeItem(key); return; }
      try { store.setItem(key, JSON.stringify(out)); } catch (e) { /* storage full */ }
    };
    auto.addEventListener('input', save); auto.addEventListener('change', save);
  }
  // Drag to reorder rows (mouse, touch and pen), or focus the handle and use the arrow keys. Saves to the URL in data-sortable.
  document.querySelectorAll('tbody[data-sortable]').forEach(function (body) {
    const status = document.querySelector('.drag-status');
    const say = function (t) { if (status) status.textContent = t; };
    const save = function () {
      const tokenEl = document.querySelector('input[name="_csrf"]');
      const ids = Array.prototype.map.call(body.querySelectorAll('tr[data-id]'), function (tr) { return tr.getAttribute('data-id'); });
      const data = new URLSearchParams({ category: body.getAttribute('data-category') || '', ids: ids.join(',') });
      say('Saving order…');
      fetch(body.getAttribute('data-sortable'), { method: 'POST', credentials: 'same-origin', headers: { 'x-csrf-token': tokenEl ? tokenEl.value : '', 'content-type': 'application/x-www-form-urlencoded' }, body: data.toString() })
        .then(function (r) { if (!r.ok) throw new Error(); say('Order saved.'); })
        .catch(function () { say('Could not save the new order. Reload the page and try again.'); });
    };
    let row = null; let moved = false;
    body.addEventListener('pointerdown', function (e) {
      const h = e.target.closest('[data-drag-handle]');
      if (!h || (e.pointerType === 'mouse' && e.button !== 0)) return;
      e.preventDefault();
      row = h.closest('tr'); moved = false;
      row.classList.add('dragging');
      h.setPointerCapture(e.pointerId);
    });
    body.addEventListener('pointermove', function (e) {
      if (!row) return;
      const rows = Array.prototype.slice.call(body.querySelectorAll('tr[data-id]'));
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]; if (r === row) continue;
        const box = r.getBoundingClientRect();
        if (e.clientY > box.top && e.clientY < box.bottom) {
          const after = e.clientY > box.top + box.height / 2;
          const idx = rows.indexOf(row);
          if (after && i > idx) { r.after(row); moved = true; } else if (!after && i < idx) { r.before(row); moved = true; }
          break;
        }
      }
    });
    const end = function () { if (!row) return; row.classList.remove('dragging'); row = null; if (moved) save(); };
    body.addEventListener('pointerup', end);
    body.addEventListener('pointercancel', end);
    body.addEventListener('keydown', function (e) {
      const h = e.target.closest('[data-drag-handle]');
      if (!h || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
      e.preventDefault();
      const tr = h.closest('tr');
      const sib = e.key === 'ArrowUp' ? tr.previousElementSibling : tr.nextElementSibling;
      if (!sib) return;
      if (e.key === 'ArrowUp') sib.before(tr); else sib.after(tr);
      h.focus();
      save();
    });
  });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(function () {});
  // "Install app" button on the install help page (Android/Chrome offer a prompt; iPhone uses Share > Add to Home Screen)
  const installBtn = document.querySelector('[data-install]');
  if (installBtn) {
    let deferred = null;
    window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); deferred = e; installBtn.hidden = false; });
    installBtn.addEventListener('click', function () { if (deferred) { deferred.prompt(); deferred = null; installBtn.hidden = true; } });
    if (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) {
      const done = document.querySelector('[data-installed]'); if (done) done.hidden = false;
    }
  }
  // Formatting buttons above message and description boxes: bold, italic, underline, bullet and numbered lists.
  // They type simple marks (**bold**, *italic*, __underline__, "- " and "1. ") that the server turns into formatting.
  const TOOLS = [
    ['bold', 'B', 'Bold', '**'], ['italic', 'I', 'Italic', '*'], ['underline', 'U', 'Underline', '__'],
    ['ul', '•', 'Bulleted list'], ['ol', '1.', 'Numbered list'],
  ];
  function changed(ta) { ta.dispatchEvent(new Event('input', { bubbles: true })); ta.focus(); }
  function wrap(ta, mark) {
    const a = ta.selectionStart; const b = ta.selectionEnd; const v = ta.value; const sel = v.slice(a, b);
    if (sel && v.slice(a - mark.length, a) === mark && v.slice(b, b + mark.length) === mark) {
      ta.setRangeText(sel, a - mark.length, b + mark.length, 'select');
    } else if (sel) {
      const lead = sel.match(/^\s*/)[0]; const trail = sel.match(/\s*$/)[0]; const core = sel.trim();
      ta.setRangeText(lead + mark + core + mark + trail, a, b, 'end');
      ta.setSelectionRange(a + lead.length + mark.length, a + lead.length + mark.length + core.length);
    } else {
      ta.setRangeText(mark + mark, a, b, 'end'); ta.setSelectionRange(a + mark.length, a + mark.length);
    }
    changed(ta);
  }
  function list(ta, kind) {
    const v = ta.value; const start = v.lastIndexOf('\n', ta.selectionStart - 1) + 1;
    let end = v.indexOf('\n', ta.selectionEnd); if (end < 0) end = v.length;
    const lines = v.slice(start, end).split('\n');
    const re = kind === 'ul' ? /^\s*[-*•]\s+/ : /^\s*\d{1,3}[.)]\s+/;
    const all = lines.every(function (l) { return !l.trim() || re.test(l); });
    let n = 0;
    const out = lines.map(function (l) {
      const bare = l.replace(/^\s*([-*•]|\d{1,3}[.)])\s+/, '');
      if (all) return l.replace(re, '');
      if (!l.trim() && lines.length > 1) return l;
      n += 1; return (kind === 'ul' ? '- ' : n + '. ') + bare;
    });
    ta.setRangeText(out.join('\n'), start, end, 'end');
    changed(ta);
  }
  function act(ta, t) { if (t[0] === 'ul' || t[0] === 'ol') list(ta, t[0]); else wrap(ta, t[3]); }
  document.querySelectorAll('textarea[data-rich]').forEach(function (ta) {
    const bar = document.createElement('div'); bar.className = 'fmt-bar'; bar.setAttribute('role', 'toolbar'); bar.setAttribute('aria-label', 'Text formatting');
    TOOLS.forEach(function (t) {
      const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'fmt-btn fmt-' + t[0]; btn.textContent = t[1];
      btn.title = t[2]; btn.setAttribute('aria-label', t[2]);
      btn.addEventListener('mousedown', function (e) { e.preventDefault(); });
      btn.addEventListener('click', function (e) { e.preventDefault(); act(ta, t); });
      bar.appendChild(btn);
    });
    ta.parentNode.insertBefore(bar, ta);
    ta.addEventListener('keydown', function (e) {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase(); const t = k === 'b' ? TOOLS[0] : k === 'i' ? TOOLS[1] : k === 'u' ? TOOLS[2] : null;
      if (t) { e.preventDefault(); act(ta, t); }
    });
  });
  // Signature pad: draw with a finger or mouse; the drawing is saved as a PNG in the hidden field named by data-sign.
  document.querySelectorAll('canvas[data-sign]').forEach(function (cv) {
    const out = document.getElementById(cv.getAttribute('data-sign')); if (!out) return;
    const ctx = cv.getContext('2d'); let drawing = false; let marks = 0;
    function reset() { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height); ctx.lineWidth = 3; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#111'; marks = 0; out.value = ''; }
    function pos(e) { const r = cv.getBoundingClientRect(); return [(e.clientX - r.left) * cv.width / r.width, (e.clientY - r.top) * cv.height / r.height]; }
    reset();
    cv.addEventListener('pointerdown', function (e) { e.preventDefault(); drawing = true; cv.setPointerCapture(e.pointerId); const p = pos(e); ctx.beginPath(); ctx.moveTo(p[0], p[1]); });
    cv.addEventListener('pointermove', function (e) { if (!drawing) return; e.preventDefault(); const p = pos(e); ctx.lineTo(p[0], p[1]); ctx.stroke(); marks += 1; });
    function end() { if (!drawing) return; drawing = false; if (marks > 5) { out.value = cv.toDataURL('image/png'); cv.classList.remove('sig-missing'); } }
    cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end); cv.addEventListener('pointerleave', end);
    const clr = document.querySelector('[data-sign-clear="' + cv.getAttribute('data-sign') + '"]');
    if (clr) clr.addEventListener('click', function (e) { e.preventDefault(); reset(); });
    const form = cv.closest('form');
    if (form) form.addEventListener('submit', function (e) { if (!out.value) { e.preventDefault(); e.stopImmediatePropagation(); cv.classList.add('sig-missing'); cv.scrollIntoView({ block: 'center' }); const b = form.querySelector('[data-once]'); if (b) b.disabled = false; } }, true);
  });
  // Choosing a truck on the road test form fills in the power unit type when it's empty.
  document.querySelectorAll('select[data-fill-unit]').forEach(function (sel) {
    sel.addEventListener('change', function () { const f = sel.form && sel.form.querySelector('[name="power_unit"]'); const o = sel.options[sel.selectedIndex]; if (f && !f.value && sel.value) f.value = o.text.replace(/^Unit [^·]*·\s*/, ''); });
  });
  // Phone alerts (web push) on My Profile.
  const pushBox = document.querySelector('[data-push-key]');
  if (pushBox) {
    const st = pushBox.querySelector('[data-push-status]'); const on = pushBox.querySelector('[data-push-on]');
    const off = pushBox.querySelector('[data-push-off]'); const test = pushBox.querySelector('[data-push-test]');
    const tokenEl = document.querySelector('input[name="_csrf"]'); const token = tokenEl ? tokenEl.value : '';
    const post = function (url, data) { return fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'x-csrf-token': token, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data || {}).toString() }); };
    const key = function (b64) { const p = '='.repeat((4 - b64.length % 4) % 4); const raw = atob((b64 + p).replace(/-/g, '+').replace(/_/g, '/')); const out = new Uint8Array(raw.length); for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i); return out; };
    const show = function (msg, isOn) { st.textContent = msg; on.hidden = !!isOn; off.hidden = !isOn; test.hidden = !isOn; };
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      st.textContent = /iPhone|iPad/.test(navigator.userAgent) ? 'To get alerts on this iPhone, add Crew Central to your Home Screen (Share button, then Add to Home Screen), open it from there, and come back to this page.' : 'This browser cannot show phone alerts.';
    } else {
      navigator.serviceWorker.ready.then(function (reg) {
        reg.pushManager.getSubscription().then(function (sub) {
          if (Notification.permission === 'denied') show('Alerts are blocked for Crew Central in this phone’s settings. Allow notifications for Crew Central there, then reload this page.', false), on.hidden = true;
          else show(sub ? 'Alerts are on for this phone.' : 'Alerts are off for this phone.', !!sub);
        });
        on.addEventListener('click', function () {
          st.textContent = 'Turning on…';
          Notification.requestPermission().then(function (p) {
            if (p !== 'granted') { show('Alerts were not allowed. You can allow them in your phone’s settings for Crew Central.', false); return null; }
            return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key(pushBox.getAttribute('data-push-key')) });
          }).then(function (sub) {
            if (!sub) return;
            const j = sub.toJSON();
            return post('/push/subscribe', { endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth }).then(function (r) {
              show(r.ok ? 'Alerts are on for this phone.' : 'Something went wrong. Please try again.', r.ok);
            });
          }).catch(function () { show('Something went wrong. Please try again.', false); });
        });
        off.addEventListener('click', function () {
          reg.pushManager.getSubscription().then(function (sub) {
            if (!sub) return show('Alerts are off for this phone.', false);
            return post('/push/unsubscribe', { endpoint: sub.endpoint }).then(function () { return sub.unsubscribe(); }).then(function () { show('Alerts are off for this phone.', false); });
          });
        });
        test.addEventListener('click', function () { post('/push/test').then(function () { st.textContent = 'Test alert sent. It should arrive in a few seconds.'; }); });
      });
    }
  }
  // Training: remember which lesson section the reader reached, for "Save and finish later".
  (function () {
    const spot = document.querySelector('[data-lesson-spot]');
    const lessons = document.querySelectorAll('.lesson[id^="lesson-"]');
    if (!spot || !lessons.length) return;
    let t = null;
    window.addEventListener('scroll', function () {
      if (t) return;
      t = setTimeout(function () {
        t = null; let n = 0;
        lessons.forEach(function (el, i) { if (el.getBoundingClientRect().top < window.innerHeight / 2) n = i + 1; });
        if (n) spot.value = String(n);
      }, 200);
    }, { passive: true });
  })();
  // "Select all" boxes: <input type="checkbox" data-check-all="name"> toggles every checkbox with that name.
  document.addEventListener('change', function (e) {
    const name = e.target.getAttribute && e.target.getAttribute('data-check-all');
    if (!name) return;
    document.querySelectorAll('input[type="checkbox"][name="' + name + '"]').forEach(function (b) { b.checked = e.target.checked; });
  });
  // Easter egg: tap the logo 5 times quickly to open Crew Games.
  document.addEventListener('click', function (e) {
    const a = e.target.closest && e.target.closest('a.brand, a.brand-m');
    if (!a) return;
    let st = { n: 0, t: 0 };
    try { st = JSON.parse(sessionStorage.getItem('egg') || '{"n":0,"t":0}'); } catch (x) { /* ignore */ }
    const now = Date.now();
    st.n = now - st.t < 1500 ? st.n + 1 : 1; st.t = now;
    try { sessionStorage.setItem('egg', JSON.stringify(st)); } catch (x) { /* ignore */ }
    if (st.n >= 2 && st.n < 5 && a.firstElementChild) { const w = a.firstElementChild; w.classList.remove('egg-wiggle'); void w.offsetWidth; w.classList.add('egg-wiggle'); }
    if (st.n >= 5) { e.preventDefault(); try { sessionStorage.removeItem('egg'); } catch (x) { /* ignore */ } window.location.href = '/games'; return; }
    if (window.location.pathname === '/') e.preventDefault();
  });
})();
