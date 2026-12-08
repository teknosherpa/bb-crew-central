'use strict';
const crypto = require('crypto');

// ---------- HTML templating with automatic escaping ----------
class Safe {
  constructor(s) { this.s = String(s); }
  toString() { return this.s; }
}
const raw = (s) => new Safe(s);

function esc(v) {
  if (v === null || v === undefined || v === false) return '';
  if (v instanceof Safe) return v.s;
  if (Array.isArray(v)) return v.map(esc).join('');
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function html(strings, ...vals) {
  let out = '';
  strings.forEach((s, i) => {
    out += s;
    if (i < vals.length) out += esc(vals[i]);
  });
  return new Safe(out);
}

// ---------- Time: store UTC ISO, display Pacific ----------
const TZ = 'America/Los_Angeles';
const nowIso = () => new Date().toISOString();

function fmtDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d)) return '';
  return d.toLocaleString('en-US', {
    timeZone: TZ, year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  });
}
function fmtDate(isoOrDate) {
  if (!isoOrDate) return '';
  // Plain YYYY-MM-DD dates are calendar dates, not instants: show as-is.
  if (/^\d{4}-\d{2}-\d{2}$/.test(isoOrDate)) {
    const [y, m, d] = isoOrDate.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' });
  }
  const d = new Date(isoOrDate);
  if (isNaN(d)) return '';
  return d.toLocaleDateString('en-US', { timeZone: TZ, year: 'numeric', month: 'short', day: 'numeric' });
}
// Today's calendar date in Pacific time, YYYY-MM-DD
function pacificToday(date = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  return p; // en-CA gives YYYY-MM-DD
}
function longPacificDate(date = new Date()) {
  return date.toLocaleDateString('en-US', { timeZone: TZ, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
}
// Offset (minutes) of Pacific time from UTC at a given instant
function pacificOffsetMinutes(instant) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(instant);
  const g = (t) => Number(parts.find((p) => p.type === t).value);
  const asUtc = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second'));
  return Math.round((asUtc - instant.getTime()) / 60000);
}
// "2026-12-01T08:00" (Pacific wall clock) -> UTC ISO string
function pacificLocalToUtc(local) {
  if (!local) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(local);
  if (!m) return null;
  const [, y, mo, d, h = '00', mi = '00'] = m;
  const guess = new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi));
  let off = pacificOffsetMinutes(guess);
  let utc = new Date(guess.getTime() - off * 60000);
  off = pacificOffsetMinutes(utc);
  utc = new Date(guess.getTime() - off * 60000);
  return utc.toISOString();
}
// UTC ISO -> "YYYY-MM-DDTHH:MM" Pacific wall clock (for datetime-local inputs)
function utcToPacificLocal(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const off = pacificOffsetMinutes(d);
  return new Date(d.getTime() + off * 60000).toISOString().slice(0, 16);
}
// Start / end of a Pacific calendar day as UTC ISO (for date-range filters)
const pacificDayStartUtc = (ymd) => (ymd ? pacificLocalToUtc(`${ymd}T00:00`) : null);
function pacificDayEndUtc(ymd) {
  if (!ymd) return null;
  const [y, m, d] = ymd.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  return pacificLocalToUtc(`${next}T00:00`);
}

// ---------- Ids, tokens, hashing ----------
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function pad(n, w = 4) { return String(n).padStart(w, '0'); }

// ---------- Misc ----------
function displayName(u) {
  if (!u) return '';
  return u.preferred_name ? `${u.preferred_name} (${u.legal_name})` : u.legal_name;
}
function firstName(u) {
  if (!u) return '';
  return u.preferred_name || String(u.legal_name || '').split(' ')[0];
}
const toArray = (v) => (v === undefined || v === null || v === '' ? [] : Array.isArray(v) ? v : [v]);
const intOrNull = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : null; };
const str = (v, max = 5000) => (v === undefined || v === null ? '' : String(v).trim().slice(0, max));
const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
const isYmd = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s));

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// Employee numbers can be hidden on screens (Company Settings). They are always kept in the record, exports and
// record packages. The current choice is refreshed on every request.
let SHOW_EMP_NO = true;
const setShowEmpNo = (v) => { SHOW_EMP_NO = !!v; };
const empNo = (num, before = '', after = '') => (SHOW_EMP_NO && num ? `${before}${num}${after}` : '');

// Basic text formatting typed with the formatting buttons (Kris, 2026-12-04):
// **bold**, *italic*, __underline__, lines starting "- " (bullets) or "1. " (numbered). Everything is escaped first,
// so only these few tags can ever appear. Blank lines separate paragraphs; single line breaks are kept.
function richInline(s) {
  return esc(s)
    .replace(/\*\*(?=\S)(.+?)\*\*/g, '<b>$1</b>')
    .replace(/__(?=\S)(.+?)__/g, '<u>$1</u>')
    .replace(/(^|[^*\w])\*(?=[^\s*])(.+?)\*(?![*\w])/g, '$1<i>$2</i>');
}
const BULLET = /^\s*[-*•]\s+(.*)$/; const NUMBER = /^\s*\d{1,3}[.)]\s+(.*)$/;
function rich(text) {
  if (text === null || text === undefined || text === '') return raw('');
  const out = []; let list = null; let para = [];
  const flush = () => { if (para.length) { out.push(`<p>${para.map(richInline).join('<br>')}</p>`); para = []; } };
  const close = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const line of String(text).replace(/\r/g, '').split('\n')) {
    let m;
    if ((m = line.match(BULLET)) || (m = line.match(NUMBER))) {
      flush(); const kind = BULLET.test(line) ? 'ul' : 'ol';
      if (list !== kind) { close(); out.push(`<${kind}>`); list = kind; }
      out.push(`<li>${richInline(m[1])}</li>`);
    } else if (!line.trim()) { flush(); close(); } else { close(); para.push(line); }
  }
  flush(); close();
  return raw(`<div class="rich">${out.join('')}</div>`);
}
// The same text without the formatting marks, for emails, notifications, snippets and search.
const plain = (text) => String(text ?? '').replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1').replace(/(^|[^*\w])\*(?=[^\s*])(.+?)\*(?![*\w])/g, '$1$2');

// Phone numbers as XXX-XXX-XXXX (Kris, 2026-12-07). An 11-digit number starting with 1 drops the 1. An extension
// ("x12" or "ext 12") is kept. Anything else (short codes like 911, international numbers) is left as typed.
function fmtPhone(v) {
  if (v === null || v === undefined) return v;
  const s = String(v).trim(); if (!s) return s;
  const m = s.match(/^(.*?)(?:\s*(?:,|;)?\s*(?:ext\.?|extension|x|#)\s*(\d{1,6}))?$/i);
  const main = m ? m[1] : s; const ext = m && m[2] ? ` ext. ${m[2]}` : '';
  if (/[a-wyz]/i.test(main)) return s;
  let d = main.replace(/\D/g, '');
  if (d.length === 11 && d[0] === '1') d = d.slice(1);
  if (d.length !== 10) return s;
  return `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}${ext}`;
}

module.exports = {
  rich, plain, fmtPhone,
  setShowEmpNo, empNo,
  html, raw, esc, Safe, TZ, nowIso, fmtDateTime, fmtDate, pacificToday, longPacificDate,
  pacificLocalToUtc, utcToPacificLocal, pacificDayStartUtc, pacificDayEndUtc,
  randomToken, sha256, pad, displayName, firstName, toArray, intOrNull, str, isEmail, isYmd, HttpError,
};
