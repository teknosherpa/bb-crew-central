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
      setTimeout(function () { once.disabled = true; once.textContent = 'Saving…'; }, 0);
    }
  });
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
  if (clear && store) store.removeItem('draft:' + clear.dataset.clearDraft);
  const auto = document.querySelector('form[data-autosave]');
  if (auto && store) {
    const key = 'draft:' + auto.dataset.autosave;
    const skip = function (i) { return !i.name || i.type === 'file' || i.type === 'hidden' || i.name === '_csrf'; };
    try {
      const saved = JSON.parse(store.getItem(key) || 'null');
      if (saved) {
        auto.querySelectorAll('input,select,textarea').forEach(function (i) {
          if (skip(i) || !(i.name in saved)) return;
          const v = saved[i.name];
          if (i.type === 'radio' || i.type === 'checkbox') i.checked = [].concat(v).indexOf(i.value) >= 0;
          else i.value = v;
        });
        const note = document.createElement('p'); note.className = 'small muted'; note.textContent = 'Restored your unsent answers from this device.';
        auto.insertBefore(note, auto.firstChild);
        auto.dispatchEvent(new Event('change', { bubbles: true }));
      }
    } catch (e) { /* ignore a damaged draft */ }
    const save = function () {
      const out = {};
      auto.querySelectorAll('input,select,textarea').forEach(function (i) {
        if (skip(i)) return;
        if (i.type === 'radio') { if (i.checked) out[i.name] = i.value; return; }
        if (i.type === 'checkbox') { out[i.name] = (out[i.name] || []).concat(i.checked ? [i.value] : []); return; }
        out[i.name] = i.value;
      });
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
})();
