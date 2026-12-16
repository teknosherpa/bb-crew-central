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
    I: { name: 'Rolled rug', cells: [[0, 1], [1, 1], [2, 1], [3, 1]], size: 4, fill: '#8cc63f', edge: '#5e8f22', style: 'rug' },
    O: { name: 'Big moving box', cells: [[0, 0], [1, 0], [0, 1], [1, 1]], size: 2, fill: '#f7f8f9', edge: '#23272b', style: 'box' },
    T: { name: 'Kitchen table', cells: [[0, 1], [1, 1], [2, 1], [1, 0]], size: 3, fill: '#3a4046', edge: '#15181b', style: 'wood' },
    S: { name: 'Sectional couch', cells: [[1, 0], [2, 0], [0, 1], [1, 1]], size: 3, fill: '#4d8a1b', edge: '#2f5a0e', style: 'couch' },
    Z: { name: 'Loveseat', cells: [[0, 0], [1, 0], [1, 1], [2, 1]], size: 3, fill: '#c9e86b', edge: '#7fa63a', style: 'couch' },
    J: { name: 'Bookcase', cells: [[0, 0], [0, 1], [1, 1], [2, 1]], size: 3, fill: '#6b737b', edge: '#3a4046', style: 'wood' },
    L: { name: 'Dresser', cells: [[2, 0], [0, 1], [1, 1], [2, 1]], size: 3, fill: '#a9b0b6', edge: '#5b636b', style: 'wood' },
  };
  var KEYS = Object.keys(LOADS);
  var grid, cur, next, bag, score, rows, level, dropMs, acc, last, state, lockFlash, endedAt = 0;
  function newBag() { var b = KEYS.slice(); for (var i = b.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)); var t = b[i]; b[i] = b[j]; b[j] = t; } return b; }
  function take() { if (!bag.length) bag = newBag(); return bag.pop(); }
  function piece(k) { var L = LOADS[k]; return { k: k, cells: L.cells.map(function (c) { return c.slice(); }), x: Math.floor((COLS - L.size) / 2), y: k === 'I' ? -1 : 0 }; }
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
  function turn() { var c = rotated(cur); var kicks = [0, -1, 1, -2, 2]; for (var i = 0; i < kicks.length; i++) if (fits(c, cur.x + kicks[i], cur.y)) { cur.cells = c; cur.x += kicks[i]; return; } }
  function lock() {
    var over = false;
    cur.cells.forEach(function (c) { var y = cur.y + c[1]; if (y < 0) over = true; else grid[y][cur.x + c[0]] = cur.k; });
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
    L.cells.forEach(function (c) { cell(nctx, (96 - w) / 2 + c[0] * s, oy + c[1] * s, s, L); });
  }
  function cell(g, x, y, s, L) {
    g.fillStyle = L.fill; g.fillRect(x + 1, y + 1, s - 2, s - 2);
    g.strokeStyle = L.edge; g.lineWidth = 2; g.strokeRect(x + 2, y + 2, s - 4, s - 4);
    if (L.style === 'box') { g.fillStyle = '#8cc63f'; g.fillRect(x + s / 2 - 2, y + 2, 4, s - 4); }
    else if (L.style === 'wood') { g.strokeStyle = 'rgba(0,0,0,.18)'; g.lineWidth = 1; g.beginPath(); g.moveTo(x + 4, y + s / 3); g.lineTo(x + s - 4, y + s / 3); g.moveTo(x + 4, y + 2 * s / 3); g.lineTo(x + s - 4, y + 2 * s / 3); g.stroke(); }
    else if (L.style === 'couch') { g.fillStyle = 'rgba(255,255,255,.18)'; g.fillRect(x + 4, y + 4, s - 8, s / 2 - 4); }
    else if (L.style === 'rug') { g.strokeStyle = 'rgba(255,255,255,.3)'; g.lineWidth = 1; g.beginPath(); g.arc(x + s / 2, y + s / 2, s / 4, 0, 7); g.stroke(); }
  }
  // Company colors: charcoal, lime green, white and grays.
  var C = { char: '#23272b', char2: '#3a4046', lime: '#8cc63f', limeD: '#5e8f22', white: '#f7f8f9', floor: '#d9dde1', line: '#c3c9ce', glass: '#2c3e4f', amber: '#f2b632' };
  var OX = 20, OY = 26, BW = COLS * S, BH = ROWS * S, CAB = 112;
  function truckBody() {
    ctx.clearRect(0, 0, cv.width, cv.height);
    // tires peeking out from under the box (rear tandem) and the cab (steer axle)
    ctx.fillStyle = '#111'; [[OY + 40], [OY + 100], [OY + BH + 58]].forEach(function (t) { ctx.fillRect(OX - 12, t[0], 8, 40); ctx.fillRect(OX + BW + 4, t[0], 8, 40); });
    // cargo box walls (white with a lime stripe) and the rear bumper / open doors at the top
    ctx.fillStyle = C.white; ctx.fillRect(OX - 8, OY - 8, BW + 16, BH + 16);
    ctx.fillStyle = C.lime; ctx.fillRect(OX - 8, OY + 20, 4, BH - 40); ctx.fillRect(OX + BW + 4, OY + 20, 4, BH - 40);
    ctx.fillStyle = C.char; ctx.fillRect(OX - 14, 2, BW + 28, OY - 14);
    ctx.fillStyle = C.amber; ctx.fillRect(OX - 12, 4, 10, 6); ctx.fillRect(OX + BW + 2, 4, 10, 6);
    ctx.fillStyle = '#9aa3ab'; ctx.font = 'bold 9px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.fillText('REAR DOORS · LOAD HERE', OX + BW / 2, 11);
    // cabover cab: flat-faced roof, marker lights, windshield at the very front, mirrors out the sides
    var cy = OY + BH + 12;
    ctx.fillStyle = C.char2; ctx.fillRect(OX + 10, cy - 4, BW - 20, 6);
    ctx.fillStyle = C.white; roundRect(ctx, OX - 4, cy, BW + 8, CAB - 26, 10); ctx.fill();
    ctx.fillStyle = C.char; roundRect(ctx, OX + 10, cy + 12, BW - 20, 34, 6); ctx.fill();
    ctx.font = 'bold 15px system-ui, sans-serif'; ctx.textAlign = 'center';
    ctx.textAlign = 'left'; var w1 = ctx.measureText('BackBreakers').width, w2 = ctx.measureText('NW').width, tx0 = OX + (BW - w1 - w2) / 2;
    ctx.fillStyle = '#fff'; ctx.fillText('BackBreakers', tx0, cy + 35); ctx.fillStyle = C.lime; ctx.fillText('NW', tx0 + w1, cy + 35);
    ctx.fillStyle = C.amber; [-36, -12, 12, 36].forEach(function (d) { ctx.fillRect(OX + BW / 2 + d - 4, cy + 4, 8, 4); });
    ctx.fillStyle = C.glass; ctx.beginPath(); ctx.moveTo(OX + 6, cy + CAB - 40); ctx.lineTo(OX + BW - 6, cy + CAB - 40); ctx.lineTo(OX + BW - 16, cy + CAB - 28); ctx.lineTo(OX + 16, cy + CAB - 28); ctx.fill();
    ctx.fillStyle = C.char; ctx.fillRect(OX - 2, cy + CAB - 26, BW + 4, 10);
    ctx.fillStyle = C.lime; ctx.fillRect(OX + 30, cy + CAB - 23, BW - 60, 4);
    ctx.fillStyle = C.char; ctx.fillRect(OX - 18, cy + CAB - 52, 14, 4); ctx.fillRect(OX + BW + 4, cy + CAB - 52, 14, 4);
    ctx.fillStyle = C.char2; ctx.fillRect(OX - 20, cy + CAB - 62, 6, 20); ctx.fillRect(OX + BW + 14, cy + CAB - 62, 6, 20);
  }
  function roundRect(g, x, y, w, h, r) { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); }
  function draw() {
    truckBody();
    ctx.save(); ctx.translate(OX, OY);
    // the cargo floor seen from above: aluminum floor boards and tie-down rails
    ctx.fillStyle = C.floor; ctx.fillRect(0, 0, BW, BH);
    ctx.strokeStyle = C.line; ctx.lineWidth = 1;
    for (var x = 0; x <= COLS; x++) { ctx.beginPath(); ctx.moveTo(x * S + 0.5, 0); ctx.lineTo(x * S + 0.5, BH); ctx.stroke(); }
    for (var y = 3; y < ROWS; y += 3) { ctx.fillStyle = 'rgba(35,39,43,.10)'; ctx.fillRect(0, y * S - 1, BW, 2); }
    for (var r = 0; r < ROWS; r++) for (var c = 0; c < COLS; c++) if (grid[r][c]) cell(ctx, c * S, r * S, S, LOADS[grid[r][c]]);
    if (state === 'play' || state === 'pause') {
      var gy = cur.y; while (fits(cur.cells, cur.x, gy + 1)) gy++;
      ctx.strokeStyle = 'rgba(35,39,43,.45)'; ctx.setLineDash([4, 3]); ctx.lineWidth = 2;
      cur.cells.forEach(function (p) { if (gy + p[1] >= 0) ctx.strokeRect((cur.x + p[0]) * S + 3, (gy + p[1]) * S + 3, S - 6, S - 6); });
      ctx.setLineDash([]);
      cur.cells.forEach(function (p) { if (cur.y + p[1] >= 0) cell(ctx, (cur.x + p[0]) * S, (cur.y + p[1]) * S, S, LOADS[cur.k]); });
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
