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
    I: { name: 'Rolled rug', cells: [[0, 1], [1, 1], [2, 1], [3, 1]], size: 4, fill: '#7b4b94', edge: '#55306a', style: 'rug' },
    O: { name: 'Big moving box', cells: [[0, 0], [1, 0], [0, 1], [1, 1]], size: 2, fill: '#c8955a', edge: '#8a5a2b', style: 'box' },
    T: { name: 'Kitchen table', cells: [[0, 1], [1, 1], [2, 1], [1, 0]], size: 3, fill: '#9a6a3a', edge: '#5e3d1d', style: 'wood' },
    S: { name: 'Sectional couch', cells: [[1, 0], [2, 0], [0, 1], [1, 1]], size: 3, fill: '#3f7fbf', edge: '#285a8a', style: 'couch' },
    Z: { name: 'Loveseat', cells: [[0, 0], [1, 0], [1, 1], [2, 1]], size: 3, fill: '#4e9a5a', edge: '#2f6b3a', style: 'couch' },
    J: { name: 'Bookcase', cells: [[0, 0], [0, 1], [1, 1], [2, 1]], size: 3, fill: '#b5651d', edge: '#7a4212', style: 'wood' },
    L: { name: 'Dresser', cells: [[2, 0], [0, 1], [1, 1], [2, 1]], size: 3, fill: '#d9b36c', edge: '#9c7a38', style: 'wood' },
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
    if (L.style === 'box') { g.fillStyle = '#e8c89a'; g.fillRect(x + s / 2 - 2, y + 2, 4, s - 4); }
    else if (L.style === 'wood') { g.strokeStyle = 'rgba(0,0,0,.18)'; g.lineWidth = 1; g.beginPath(); g.moveTo(x + 4, y + s / 3); g.lineTo(x + s - 4, y + s / 3); g.moveTo(x + 4, y + 2 * s / 3); g.lineTo(x + s - 4, y + 2 * s / 3); g.stroke(); }
    else if (L.style === 'couch') { g.fillStyle = 'rgba(255,255,255,.18)'; g.fillRect(x + 4, y + 4, s - 8, s / 2 - 4); }
    else if (L.style === 'rug') { g.strokeStyle = 'rgba(255,255,255,.3)'; g.lineWidth = 1; g.beginPath(); g.arc(x + s / 2, y + s / 2, s / 4, 0, 7); g.stroke(); }
  }
  function draw() {
    // the inside of the truck: plywood walls, tie-down rails, doors at the top
    ctx.fillStyle = '#e9dcc3'; ctx.fillRect(0, 0, COLS * S, ROWS * S);
    ctx.strokeStyle = 'rgba(120,90,50,.15)'; ctx.lineWidth = 1;
    for (var x = 0; x <= COLS; x++) { ctx.beginPath(); ctx.moveTo(x * S, 0); ctx.lineTo(x * S, ROWS * S); ctx.stroke(); }
    for (var y = 0; y <= ROWS; y += 3) { ctx.fillStyle = 'rgba(80,80,80,.12)'; ctx.fillRect(0, y * S - 1, COLS * S, 2); }
    ctx.fillStyle = 'rgba(140,198,63,.25)'; ctx.fillRect(0, 0, COLS * S, 6);
    for (var r = 0; r < ROWS; r++) for (var c = 0; c < COLS; c++) if (grid[r][c]) cell(ctx, c * S, r * S, S, LOADS[grid[r][c]]);
    if (state === 'play' || state === 'pause') {
      var gy = cur.y; while (fits(cur.cells, cur.x, gy + 1)) gy++;
      ctx.strokeStyle = 'rgba(35,39,43,.35)'; ctx.setLineDash([4, 3]); ctx.lineWidth = 2;
      cur.cells.forEach(function (p) { if (gy + p[1] >= 0) ctx.strokeRect((cur.x + p[0]) * S + 3, (gy + p[1]) * S + 3, S - 6, S - 6); });
      ctx.setLineDash([]);
      cur.cells.forEach(function (p) { if (cur.y + p[1] >= 0) cell(ctx, (cur.x + p[0]) * S, (cur.y + p[1]) * S, S, LOADS[cur.k]); });
    }
    lockFlash.forEach(function () { ctx.fillStyle = 'rgba(140,198,63,.35)'; ctx.fillRect(0, 0, COLS * S, ROWS * S); });
  }
  function banner(a, b) {
    ctx.fillStyle = 'rgba(35,39,43,.85)'; ctx.fillRect(15, 190, COLS * S - 30, 120);
    ctx.textAlign = 'center'; ctx.fillStyle = '#fff'; ctx.font = 'bold 24px system-ui, sans-serif'; ctx.fillText(a, COLS * S / 2, 238);
    ctx.fillStyle = '#c9e86b'; ctx.font = '16px system-ui, sans-serif'; ctx.fillText(b, COLS * S / 2, 274);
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
    var step = cv.getBoundingClientRect().width / COLS;
    if (Math.abs(dx) < 10 && Math.abs(dy) < 10) { act(state === 'play' ? 'rotate' : 'start'); return; }
    if (Math.abs(dy) > Math.abs(dx)) { if (dy > 40) act('drop'); return; }
    var n = Math.max(1, Math.round(Math.abs(dx) / step)); for (var i = 0; i < n; i++) act(dx > 0 ? 'right' : 'left');
  });
  reset(); state = 'ready'; draw(); banner('Load the Truck', 'Tap or press any arrow to start');
}());
