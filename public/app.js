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
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(function () {});
})();
