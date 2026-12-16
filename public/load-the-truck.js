// Load the Truck: a falling-block packing game for the hidden Crew Games page (BackBreakersNW; original artwork drawn in code).
(function () {
  'use strict';
  var cv = document.getElementById('load-the-truck'); if (!cv) return;
  var ctx = cv.getContext('2d'); var COLS = 10, ROWS = 18, S = 30;
  var nextCv = document.getElementById('lt-next'); var nctx = nextCv.getContext('2d');
  var $ = function (id) { return document.getElementById(id); };
  var best = Number(cv.getAttribute('data-best')) || 0; var csrf = cv.getAttribute('data-csrf') || '';
  // The seven standard four-block shapes, each dressed as something we move.
  var LOADS = {
    I: { name: 'Mattress', cells: [[0, 1], [1, 1], [2, 1], [3, 1]], size: 4, fill: '#dceafb', type: 'mattress' },
    O: { name: 'Moving boxes', cells: [[0, 0], [1, 0], [0, 1], [1, 1]], size: 2, fill: '#d89443', type: 'box' },
    T: { name: 'Coffee table', cells: [[0, 1], [1, 1], [2, 1], [1, 0]], size: 3, fill: '#a87550', type: 'table' },
    S: { name: 'Sofa', cells: [[1, 0], [2, 0], [0, 1], [1, 1]], size: 3, fill: '#388ec8', type: 'sofa', arms: [1, 2] },
    Z: { name: 'Sectional', cells: [[0, 0], [1, 0], [1, 1], [2, 1]], size: 3, fill: '#0b5cab', type: 'sofa', arms: [0, 3] },
    J: { name: 'Wardrobe', cells: [[0, 0], [0, 1], [1, 1], [2, 1]], size: 3, fill: '#6a9a3a', type: 'wardrobe' },
    L: { name: 'Dresser', cells: [[2, 0], [0, 1], [1, 1], [2, 1]], size: 3, fill: '#bc6947', type: 'dresser' },
  };
  var KEYS = Object.keys(LOADS);
  var grid, cur, next, bag, score, rows, level, dropMs, acc, last, state, lockFlash, endedAt = 0;
  function newBag() { var b = KEYS.slice(); for (var i = b.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)); var t = b[i]; b[i] = b[j]; b[j] = t; } return b; }
  function take() { if (!bag.length) bag = newBag(); return bag.pop(); }
  function piece(k) { var L = LOADS[k]; return { k: k, r: 0, cells: L.cells.map(function (c) { return c.slice(); }), x: Math.floor((COLS - L.size) / 2), y: k === 'I' ? -1 : 0 }; }
  function reset() {
    grid = []; for (var r = 0; r < ROWS; r++) grid.push(new Array(COLS).fill(null));
    bag = newBag(); cur = piece(take()); next = take(); score = 0; rows = 0; level = 1; dropMs = 800; acc = 0; lockFlash = [];
    hud();
  }
  function fits(cells, x, y) {
    for (var i = 0; i < cells.length; i++) { var cx = x + cells[i][0], cy = y + cells[i][1];
      if (cx < 0 || cx >= COLS || cy >= ROWS) return false; if (cy >= 0 && grid[cy][cx]) return false; }
    return true;
  }
  function rotated(p) { var n = LOADS[p.k].size; if (p.k === 'O') return p.cells; return p.cells.map(function (c) { return [n - 1 - c[1], c[0]]; }); }
  function move(dx, dy) { if (fits(cur.cells, cur.x + dx, cur.y + dy)) { cur.x += dx; cur.y += dy; return true; } return false; }
  function turn() { var c = rotated(cur); var kicks = [0, -1, 1, -2, 2]; for (var i = 0; i < kicks.length; i++) if (fits(c, cur.x + kicks[i], cur.y)) { if (cur.k !== 'O') cur.r = (cur.r + 1) % 4; cur.cells = c; cur.x += kicks[i]; return; } }
  function lock() {
    var over = false;
    cur.cells.forEach(function (c, i) { var y = cur.y + c[1]; if (y < 0) over = true; else grid[y][cur.x + c[0]] = { k: cur.k, i: i, r: cur.r }; });
    if (over) return end();
    var full = []; for (var r = 0; r < ROWS; r++) if (grid[r].every(Boolean)) full.push(r);
    if (full.length) {
      full.forEach(function (r) { grid.splice(r, 1); grid.unshift(new Array(COLS).fill(null)); });
      score += [0, 100, 300, 500, 800][full.length] * level; rows += full.length;
      level = 1 + Math.floor(rows / 10); dropMs = Math.max(90, 800 - (level - 1) * 70);
      lockFlash = full; setTimeout(function () { lockFlash = []; }, 250);
    }
    cur = piece(next); next = take();
    if (!fits(cur.cells, cur.x, cur.y)) return end();
    hud();
  }
  function hardDrop() { var n = 0; while (move(0, 1)) n++; score += n * 2; lock(); }
  function hud() {
    $('lt-score').textContent = score; $('lt-rows').textContent = rows; $('lt-level').textContent = level; $('lt-best').textContent = Math.max(best, score);
    $('lt-next-name').textContent = LOADS[next].name;
    nctx.clearRect(0, 0, 96, 72); var L = LOADS[next]; var s = 20; var w = L.size * s;
    var minY = Math.min.apply(null, L.cells.map(function (c) { return c[1]; })), maxY = Math.max.apply(null, L.cells.map(function (c) { return c[1]; }));
    var oy = (72 - (maxY - minY + 1) * s) / 2 - minY * s;
    L.cells.forEach(function (c, i) { item(nctx, next, i, 0, (96 - w) / 2 + c[0] * s, oy + c[1] * s, s); });
  }
  // Each square of a load is drawn on a 50 x 50 tile, turned with the load, with a raised 3D edge and its own details.
  function rr(g, x, y, w, h, r, fill, stroke, lw) { roundRect(g, x, y, w, h, r); if (fill) { g.fillStyle = fill; g.fill(); } if (stroke) { g.strokeStyle = stroke; g.lineWidth = lw || 1; g.stroke(); } }
  function ln(g, x, y, x2, y2, color, w) { g.strokeStyle = color; g.lineWidth = w || 2; g.beginPath(); g.moveTo(x, y); g.lineTo(x2, y2); g.stroke(); }
  function dot(g, x, y, r, color) { g.fillStyle = color; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill(); }
  function item(g, k, i, r, x, y, s) {
    var L = LOADS[k]; var ab = L.cells[i]; var a = ab[0], b = ab[1]; var t = L.type;
    g.save(); g.translate(x + s / 2, y + s / 2); g.rotate(r * Math.PI / 2); g.translate(-s / 2, -s / 2); g.scale(s / 50, s / 50);
    rr(g, 1, 1, 48, 48, 5, L.fill, 'rgba(8,29,48,.55)', 2);
    rr(g, 3, 3, 44, 42, 4, null, 'rgba(255,255,255,.22)', 2);
    ln(g, 5, 45, 45, 45, 'rgba(0,0,0,.16)', 3);
    if (t === 'box') {
      g.fillStyle = '#f6d291'; g.fillRect(20, 2, 10, 19); g.fillRect(20, 37, 10, 10);
      ln(g, 3, 12, 47, 12, '#865627', 1.5);
      rr(g, 6, 25, 20, 13, 1, '#f9e4bc');
      g.fillStyle = '#634123'; g.font = '900 10px Arial, sans-serif'; g.textAlign = 'center'; g.fillText('BB', 16, 35);
      g.fillStyle = '#684221'; g.font = 'bold 12px Arial, sans-serif'; g.fillText('↑↑', 37, 36);
    } else if (t === 'sofa') {
      rr(g, 5, 5, 40, 38, 8, L.fill, 'rgba(255,255,255,.33)', 2);
      rr(g, 8, 8, 34, 30, 7, 'rgba(255,255,255,.06)');
      ln(g, 10, 37, 40, 37, 'rgba(0,0,0,.19)', 2);
      dot(g, 25, 22, 3, 'rgba(0,0,0,.19)'); dot(g, 24, 21, 1.5, 'rgba(255,255,255,.46)');
      if (L.arms.indexOf(i) === 0) rr(g, 3, 9, 9, 33, 4, 'rgba(255,255,255,.2)');
      if (L.arms.indexOf(i) === 1) rr(g, 38, 9, 9, 33, 4, 'rgba(255,255,255,.2)');
    } else if (t === 'dresser') {
      for (var d = 0; d < 2; d++) { rr(g, 5, 4 + d * 21, 40, 19, 2, '#a95133', '#76371f', 1.5); rr(g, 17, 11 + d * 21, 16, 4, 2, '#f3c36b'); }
    } else if (t === 'wardrobe') {
      rr(g, 5, 4, 40, 40, 2, '#5a8a30', '#38552b', 2);
      rr(g, 9, 8, 32, 32, 2, null, 'rgba(255,255,255,.15)', 2);
      if (b === 1 && a <= 1) dot(g, a === 0 ? 37 : 13, 25, 3.5, '#f5cf7f');
    } else if (t === 'table') {
      if (b === 1) { rr(g, 3, 5, 44, 36, 3, '#bf8a61'); ln(g, 7, 14, 43, 14, '#815437', 2); ln(g, 7, 30, 43, 30, '#996947', 2); }
      else { rr(g, 14, 3, 22, 43, 3, '#865534'); ln(g, 19, 5, 19, 43, '#cf9462', 2); }
    } else if (t === 'mattress') {
      rr(g, 4, 4, 42, 41, 7, '#dceafb', '#648eb3', 2);
      for (var j = 0; j < 2; j++) for (var q = 0; q < 2; q++) dot(g, 15 + j * 20, 15 + q * 18, 2.7, '#89accd');
    }
    g.restore();
  }
  // Company colors: charcoal, lime green, white and grays.
  var C = { char: '#23272b', char2: '#3a4046', lime: '#8cc63f', limeD: '#5e8f22', white: '#f7f8f9', floor: '#d9dde1', line: '#c3c9ce', glass: '#2c3e4f', amber: '#f2b632' };
  var OX = 20, OY = 26, BW = COLS * S, BH = ROWS * S, CAB = 112;
  function truckBody() {
    ctx.clearRect(0, 0, cv.width, cv.height);
    // tires peeking out: rear duals under the box, steer tires under the cab
    ctx.fillStyle = '#111'; [OY + 36, OY + 96].forEach(function (t) { ctx.fillRect(OX - 13, t, 9, 42); ctx.fillRect(OX + BW + 4, t, 9, 42); });
    // box truck body: white panels framed by aluminum rails, like the real truck
    ctx.fillStyle = C.white; ctx.fillRect(OX - 8, OY - 8, BW + 16, BH + 16);
    var al = ctx.createLinearGradient(0, 0, 8, 0); al.addColorStop(0, '#9aa3ab'); al.addColorStop(0.5, '#e6e9ec'); al.addColorStop(1, '#9aa3ab');
    ctx.fillStyle = al; ctx.fillRect(OX - 8, OY - 8, 5, BH + 16); ctx.save(); ctx.translate(OX + BW + 3, 0); ctx.fillRect(0, OY - 8, 5, BH + 16); ctx.restore();
    ctx.fillStyle = '#b8bfc5'; ctx.fillRect(OX - 8, OY - 8, BW + 16, 4); ctx.fillRect(OX - 8, OY + BH + 4, BW + 16, 4);
    // rear doors (aluminum frame) at the top, where the loads go in
    ctx.fillStyle = '#8e979f'; ctx.fillRect(OX - 12, 2, BW + 24, OY - 12);
    ctx.fillStyle = C.char; ctx.fillRect(OX - 12, OY - 12, BW + 24, 3);
    ctx.fillStyle = '#d93a2b'; ctx.fillRect(OX - 10, 4, 10, 6); ctx.fillRect(OX + BW, 4, 10, 6);
    ctx.fillStyle = '#fff'; ctx.font = 'bold 9px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.fillText('REAR DOORS · LOAD HERE', OX + BW / 2, 11);
    // white cabover cab, a little narrower than the box: roof light, windshield and black bumper at the front
    var cy = OY + BH + 10, cx = OX + 14, cw = BW - 28;
    ctx.fillStyle = C.char2; ctx.fillRect(cx + 10, cy - 2, cw - 20, 6);
    ctx.fillStyle = C.white; roundRect(ctx, cx, cy + 2, cw, CAB - 30, 12); ctx.fill();
    ctx.strokeStyle = '#d3d8dc'; ctx.lineWidth = 2; roundRect(ctx, cx + 6, cy + 8, cw - 12, 50, 8); ctx.stroke();
    ctx.fillStyle = C.amber; ctx.fillRect(cx + cw / 2 - 8, cy + 6, 16, 5);
    ctx.font = 'bold 14px system-ui, sans-serif'; ctx.textAlign = 'left';
    var w1 = ctx.measureText('BackBreakers').width, w2 = ctx.measureText('NW').width, tx0 = OX + (BW - w1 - w2) / 2;
    ctx.fillStyle = C.char; ctx.fillText('BackBreakers', tx0, cy + 38); ctx.fillStyle = C.limeD; ctx.fillText('NW', tx0 + w1, cy + 38);
    ctx.fillStyle = C.glass; ctx.beginPath(); ctx.moveTo(cx + 4, cy + CAB - 46); ctx.lineTo(cx + cw - 4, cy + CAB - 46); ctx.lineTo(cx + cw - 12, cy + CAB - 32); ctx.lineTo(cx + 12, cy + CAB - 32); ctx.fill();
    ctx.fillStyle = C.char; ctx.fillRect(cx - 4, cy + CAB - 28, cw + 8, 12);
    ctx.fillStyle = '#9aa3ab'; ctx.fillRect(cx + 8, cy + CAB - 25, 18, 5); ctx.fillRect(cx + cw - 26, cy + CAB - 25, 18, 5);
    // mirrors on arms out each side
    ctx.fillStyle = C.char; ctx.fillRect(cx - 18, cy + 38, 18, 3); ctx.fillRect(cx + cw, cy + 38, 18, 3);
    ctx.fillRect(cx - 24, cy + 28, 7, 22); ctx.fillRect(cx + cw + 17, cy + 28, 7, 22);
    ctx.fillStyle = '#111'; ctx.fillRect(cx - 7, cy + 56, 7, 30); ctx.fillRect(cx + cw, cy + 56, 7, 30);
  }
  function roundRect(g, x, y, w, h, r) { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); }
  function draw() {
    truckBody();
    ctx.save(); ctx.translate(OX, OY);
    // the cargo floor seen from above: hardwood planks running front to back, with staggered seams
    for (var x = 0; x < COLS; x++) {
      var tone = ['#c99a62', '#bd8d55', '#d2a56d', '#c4935b'][x % 4];
      ctx.fillStyle = tone; ctx.fillRect(x * S, 0, S, BH);
      ctx.strokeStyle = 'rgba(90,55,20,.12)'; ctx.lineWidth = 1;
      for (var g = 0; g < 3; g++) { ctx.beginPath(); ctx.moveTo(x * S + 7 + g * 8, 0); ctx.lineTo(x * S + 7 + g * 8 + (g % 2 ? 2 : -2), BH); ctx.stroke(); }
      ctx.fillStyle = 'rgba(70,40,15,.35)'; ctx.fillRect(x * S, 0, 1, BH);
      for (var y = (x % 3) * 2 + 1; y < ROWS; y += 6) ctx.fillRect(x * S, y * S, S, 1);
    }
    for (var r = 0; r < ROWS; r++) for (var c = 0; c < COLS; c++) { var it = grid[r][c]; if (it) item(ctx, it.k, it.i, it.r, c * S, r * S, S); }
    if (state === 'play' || state === 'pause') {
      var gy = cur.y; while (fits(cur.cells, cur.x, gy + 1)) gy++;
      ctx.strokeStyle = 'rgba(166,237,54,.95)'; ctx.setLineDash([4, 3]); ctx.lineWidth = 2;
      cur.cells.forEach(function (p) { if (gy + p[1] >= 0) ctx.strokeRect((cur.x + p[0]) * S + 3, (gy + p[1]) * S + 3, S - 6, S - 6); });
      ctx.setLineDash([]);
      cur.cells.forEach(function (p, i) { if (cur.y + p[1] >= 0) item(ctx, cur.k, i, cur.r, (cur.x + p[0]) * S, (cur.y + p[1]) * S, S); });
    }
    if (lockFlash.length) { ctx.fillStyle = 'rgba(140,198,63,.35)'; ctx.fillRect(0, 0, BW, BH); }
    ctx.restore();
  }
  function banner(a, b) {
    ctx.save(); ctx.translate(OX, OY);
    ctx.fillStyle = 'rgba(35,39,43,.9)'; ctx.fillRect(10, 190, BW - 20, 120); ctx.fillStyle = C.lime; ctx.fillRect(10, 190, BW - 20, 4);
    ctx.textAlign = 'center'; ctx.fillStyle = '#fff'; ctx.font = 'bold 24px system-ui, sans-serif'; ctx.fillText(a, BW / 2, 240);
    ctx.fillStyle = '#c9e86b'; ctx.font = '16px system-ui, sans-serif'; ctx.fillText(b, BW / 2, 276);
    ctx.restore();
  }
  function loop(t) {
    if (state !== 'play') return;
    acc += t - last; last = t;
    if (acc >= dropMs) { acc = 0; if (!move(0, 1)) lock(); }
    if (state === 'play') { draw(); requestAnimationFrame(loop); }
  }
  function start() { reset(); state = 'play'; last = performance.now(); requestAnimationFrame(loop); }
  function pause() {
    if (state === 'play') { state = 'pause'; draw(); banner('Paused', 'Tap to keep loading'); }
    else if (state === 'pause') { state = 'play'; last = performance.now(); requestAnimationFrame(loop); }
  }
  function end() {
    state = 'over'; endedAt = Date.now(); hud(); draw(); var nb = score > best; if (nb) best = score;
    banner(nb ? 'New best! ' + score : 'Truck is full!', 'Score ' + score + ' · Tap to load again');
    var body = new URLSearchParams({ score: String(score), rows: String(rows), _csrf: csrf });
    fetch('/games/load-the-truck/score', { method: 'POST', body: body, credentials: 'same-origin', headers: { 'x-csrf-token': csrf } })
      .then(function (r) { return r.ok ? r.json() : null; }).then(function (j) { if (j && j.best > best) best = j.best; $('lt-best').textContent = best; }).catch(function () {});
  }
  function act(a) {
    if (state === 'ready' || state === 'over') { if (a !== 'pause' && Date.now() - endedAt > 1200) start(); return; }
    if (a === 'pause' || state === 'pause') { pause(); return; }
    if (a === 'left') move(-1, 0); else if (a === 'right') move(1, 0); else if (a === 'rotate') turn();
    else if (a === 'down') { if (move(0, 1)) score += 1; else lock(); acc = 0; } else if (a === 'drop') hardDrop();
    if (state === 'play') { hud(); draw(); }
  }
  document.querySelectorAll('[data-lt]').forEach(function (b) { b.addEventListener('click', function (e) { e.preventDefault(); act(b.getAttribute('data-lt')); }); });
  document.addEventListener('keydown', function (e) {
    var m = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'rotate', ArrowDown: 'down', Space: 'drop', KeyP: 'pause' }[e.code];
    if (!m) return; e.preventDefault(); act(m);
  });
  // Touch on the truck: tap to turn, swipe to slide or drop
  var tx = null, ty = null;
  cv.addEventListener('pointerdown', function (e) { tx = e.clientX; ty = e.clientY; });
  cv.addEventListener('pointerup', function (e) {
    if (tx === null) return; var dx = e.clientX - tx, dy = e.clientY - ty; tx = null;
    var step = cv.getBoundingClientRect().width * (BW / cv.width) / COLS;
    if (Math.abs(dx) < 10 && Math.abs(dy) < 10) { act(state === 'play' ? 'rotate' : 'start'); return; }
    if (Math.abs(dy) > Math.abs(dx)) { if (dy > 40) act('drop'); return; }
    var n = Math.max(1, Math.round(Math.abs(dx) / step)); for (var i = 0; i < n; i++) act(dx > 0 ? 'right' : 'left');
  });
  reset(); state = 'ready'; draw(); banner('Load the Truck', 'Tap or press any arrow to start');
}());
