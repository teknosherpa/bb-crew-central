// Pre-trip form: nothing is recorded until the first answer. After that, answers are saved as they are entered
// and the person is asked to finish before going to other pages.
(function () {
  'use strict';
  const form = document.querySelector('form[data-pretrip]');
  if (!form) return;
  const KEY = 'pretrip:' + form.dataset.pretrip;
  const allow = form.dataset.allow.split(',');
  const token = form.querySelector('input[name="_csrf"]').value;
  const note = document.querySelector('[data-pretrip-note]'); const cancel = document.querySelector('[data-pretrip-cancel]');
  const store = (function () { try { localStorage.setItem('t', '1'); localStorage.removeItem('t'); return localStorage; } catch (e) { return null; } })();
  const server = form.dataset.draft ? { id: Number(form.dataset.draft), rev: Number(form.dataset.rev), v: JSON.parse(form.dataset.answers || '{}') } : null;
  let id = server ? server.id : null; let rev = server ? server.rev : 0;
  let busy = false; let dirty = false; let timer = null; let sending = false; let started = false;

  const fields = function () { return Array.prototype.filter.call(form.elements, function (i) { return i.name && i.type !== 'file' && i.type !== 'hidden'; }); };
  const snap = function () {
    const out = {};
    fields().forEach(function (i) {
      if (i.type === 'radio' || i.type === 'checkbox') { if (i.checked) out[i.name] = i.value; } else if (i.value.trim()) out[i.name] = i.value;
    });
    return out;
  };
  const show = function () {
    started = Object.keys(snap()).length > 0 || id !== null;
    if (note) note.hidden = !started;
    if (cancel) cancel.hidden = !started;
  };
  const keep = function () {
    if (!store) return;
    const v = snap();
    try { if (Object.keys(v).length) store.setItem(KEY, JSON.stringify({ id: id, rev: rev, ver: form.dataset.version, v: v })); else store.removeItem(KEY); } catch (e) { /* storage full */ }
  };
  const send = function (last) {
    if (sending || (busy && !last)) return;
    busy = true; dirty = false;
    const body = new URLSearchParams({ vehicle_id: form.elements.vehicle_id.value, checklist_version_id: form.dataset.version, client_token: form.elements.client_token.value, draft_id: id === null ? '' : id, answers: JSON.stringify(snap()) });
    fetch('/inspections/draft', { method: 'POST', credentials: 'same-origin', keepalive: true, headers: { 'x-csrf-token': token, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: body.toString() })
      .then(function (r) { if (!r.ok) throw new Error(); return r.json(); })
      .then(function (d) {
        busy = false;
        if (sending) return;
        if (d.other) { if (store) store.removeItem(KEY); window.location.href = d.other; return; }
        if (d.done) { if (store) store.removeItem(KEY); window.location.href = d.done; return; }
        id = d.id; rev = d.rev; keep(); show();
        if (dirty) send();
      })
      .catch(function () { busy = false; dirty = true; }); // no signal: answers stay on this device and are sent with the next change
  };
  const changed = function () {
    dirty = true; keep(); show();
    clearTimeout(timer); timer = setTimeout(send, id === null ? 0 : 500);
  };

  // Bring back unfinished answers: from the server, or from this device when it has newer ones that never got sent.
  let local = null; try { local = JSON.parse((store && store.getItem(KEY)) || 'null'); } catch (e) { /* damaged */ }
  let use = server ? server.v : null; let unsent = false;
  if (local && local.ver === form.dataset.version && (server ? local.id === server.id && local.rev >= server.rev : local.id === null)) {
    use = local.v; unsent = !server || JSON.stringify(local.v) !== JSON.stringify(server.v);
  } else if (local && store) store.removeItem(KEY);
  if (use) {
    fields().forEach(function (i) {
      if (i.type === 'radio' || i.type === 'checkbox') i.checked = use[i.name] === i.value;
      else if (i.name in use) i.value = use[i.name];
    });
    form.dispatchEvent(new Event('change', { bubbles: true })); // open the defect boxes
  }
  show();
  if (unsent) changed();

  form.addEventListener('input', changed); form.addEventListener('change', changed);
  window.addEventListener('online', function () { if (dirty) send(); });
  window.addEventListener('pagehide', function () { clearTimeout(timer); if (dirty) send(true); });
  form.addEventListener('submit', function (e) { if (e.defaultPrevented) return; sending = true; clearTimeout(timer); });
  window.addEventListener('pageshow', function (e) { if (e.persisted) window.location.reload(); });

  document.addEventListener('click', function (e) {
    const a = e.target.closest('a[href]');
    if (!a || !started || a.origin !== window.location.origin || a.target === '_blank') return;
    const p = a.pathname;
    if (allow.some(function (x) { return p === x || p.indexOf(x.slice(-1) === '/' ? x : x + '/') === 0; })) return;
    e.preventDefault();
    note.classList.add('nudge'); note.scrollIntoView({ block: 'center' });
  });
  // First item that still needs an answer
  const go = document.querySelector('[data-pretrip-next]');
  if (go) go.addEventListener('click', function () { form.reportValidity(); });
}());
