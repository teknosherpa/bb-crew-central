// Truck Hop: a single-player jumping game for the hidden Crew Games page (BackBreakersNW, original artwork drawn in code).
(function () {
  'use strict';
  var cv = document.getElementById('truck-hop'); if (!cv) return;
  var ctx = cv.getContext('2d'); var W = 600, H = 250, GROUND = 200;
  var best = Number(cv.getAttribute('data-best')) || 0; var csrf = cv.getAttribute('data-csrf') || '';
  var state, truck, obs, clouds, trees, speed, dist, nextGap, holding, lastT, flash;
  function reset() {
    truck = { x: 70, y: GROUND, vy: 0, w: 74, h: 44, onGround: true };
    obs = []; speed = 6; dist = 0; nextGap = 60; holding = false; flash = 0;
    clouds = [0, 1, 2].map(function (i) { return { x: 100 + i * 230, y: 30 + (i % 2) * 30 }; });
    trees = [0, 1, 2, 3, 4, 5].map(function (i) { return { x: i * 160, h: 50 + (i * 37) % 40 }; });
  }
  var score = function () { return Math.floor(dist / 10); };
  function jump() {
    if (state !== 'play') { start(); return; }
    if (truck.onGround) { truck.vy = -13.5; truck.onGround = false; }
    holding = true;
  }
  function start() { reset(); state = 'play'; lastT = performance.now(); requestAnimationFrame(loop); }
  function spawn() {
    var kind = Math.random(); var o;
    if (kind < 0.4) o = { type: 'cone', w: 22, h: 34 };
    else if (kind < 0.75) o = { type: 'box', w: 34, h: 30 };
    else if (kind < 0.92) o = { type: 'stack', w: 38, h: 56 };
    else o = { type: 'boxes', w: 72, h: 30 };
    o.x = W + 10; obs.push(o);
    nextGap = 45 + Math.random() * 70 + speed * 3;
  }
  function hit(o) {
    var tx = truck.x + 6, ty = truck.y - truck.h + 6, tw = truck.w - 12, th = truck.h - 8;
    var ox = o.x + 3, oy = GROUND - o.h + 3, ow = o.w - 6, oh = o.h - 3;
    return tx < ox + ow && tx + tw > ox && ty < oy + oh && ty + th > oy;
  }
  function loop(t) {
    if (state !== 'play') return;
    var k = Math.min(2, (t - lastT) / 16.67); lastT = t;
    // physics: holding the jump makes it floatier
    truck.vy += (holding && truck.vy < 0 ? 0.5 : 0.95) * k; truck.y += truck.vy * k;
    if (truck.y >= GROUND) { truck.y = GROUND; truck.vy = 0; truck.onGround = true; }
    speed = Math.min(16, 6 + dist / 2500);
    dist += speed * k;
    nextGap -= speed * k / 6; if (nextGap <= 0) spawn();
    obs.forEach(function (o) { o.x -= speed * k; }); obs = obs.filter(function (o) { return o.x + o.w > -10; });
    clouds.forEach(function (c) { c.x -= speed * 0.15 * k; if (c.x < -100) c.x = W + 60; });
    trees.forEach(function (tr) { tr.x -= speed * 0.4 * k; if (tr.x < -60) tr.x += 6 * 160; });
    if (score() > 0 && score() % 100 === 0) flash = 20;
    if (flash > 0) flash -= k;
    for (var i = 0; i < obs.length; i++) if (hit(obs[i])) { over(); break; }
    draw();
    if (state === 'play') requestAnimationFrame(loop);
  }
  function over() {
    state = 'over'; var s = score(); var newBest = s > best; if (newBest) best = s;
    draw(); banner(newBest ? 'New best! ' + s : 'Crash! Score ' + s, 'Tap to try again');
    var body = new URLSearchParams({ score: String(s), _csrf: csrf });
    fetch('/games/truck-hop/score', { method: 'POST', body: body, credentials: 'same-origin', headers: { 'x-csrf-token': csrf } })
      .then(function (r) { return r.ok ? r.json() : null; }).then(function (j) { if (j && j.best > best) best = j.best; }).catch(function () {});
  }
  function rr(x, y, w, h, r, fill) { ctx.fillStyle = fill; ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.fill(); }
  function drawTruck() {
    var x = truck.x, y = truck.y - truck.h;
    rr(x, y, 50, 36, 4, '#f4f6f8'); ctx.strokeStyle = '#23272b'; ctx.lineWidth = 2; ctx.strokeRect(x + 1, y + 1, 48, 34);
    ctx.fillStyle = '#8cc63f'; ctx.fillRect(x + 4, y + 14, 42, 7); // brand stripe
    rr(x + 50, y + 12, 24, 24, 5, '#8cc63f');
    ctx.fillStyle = '#bfe3f5'; ctx.fillRect(x + 58, y + 16, 12, 9);
    ctx.fillStyle = '#23272b'; ctx.fillRect(x, y + 34, 74, 4);
    [x + 14, x + 60].forEach(function (cx) { ctx.fillStyle = '#23272b'; ctx.beginPath(); ctx.arc(cx, truck.y - 2, 8, 0, 7); ctx.fill(); ctx.fillStyle = '#9aa3ab'; ctx.beginPath(); ctx.arc(cx, truck.y - 2, 3, 0, 7); ctx.fill(); });
  }
  function drawObs(o) {
    var x = o.x, top = GROUND - o.h;
    if (o.type === 'cone') {
      ctx.fillStyle = '#f26b1d'; ctx.beginPath(); ctx.moveTo(x + o.w / 2, top); ctx.lineTo(x + o.w, GROUND - 4); ctx.lineTo(x, GROUND - 4); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.fillRect(x + 6, top + 16, o.w - 12, 5); ctx.fillStyle = '#23272b'; ctx.fillRect(x - 3, GROUND - 4, o.w + 6, 4);
      return;
    }
    var boxes = o.type === 'stack' ? [[0, 26, 38, 30], [4, 0, 30, 26]] : o.type === 'boxes' ? [[0, 0, 34, 30], [38, 0, 34, 30]] : [[0, 0, 34, 30]];
    boxes.forEach(function (b) {
      var bx = x + b[0], by = o.type === 'stack' ? top + b[1] : top, bw = b[2], bh = b[3];
      ctx.fillStyle = '#c8955a'; ctx.fillRect(bx, by, bw, bh); ctx.strokeStyle = '#8a5a2b'; ctx.lineWidth = 2; ctx.strokeRect(bx + 1, by + 1, bw - 2, bh - 2);
      ctx.fillStyle = '#e8c89a'; ctx.fillRect(bx + bw / 2 - 3, by, 6, bh);
    });
  }
  function draw() {
    var sky = ctx.createLinearGradient(0, 0, 0, GROUND); sky.addColorStop(0, '#cfe8f7'); sky.addColorStop(1, '#eef7fb');
    ctx.fillStyle = sky; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#fff'; clouds.forEach(function (c) { ctx.beginPath(); ctx.arc(c.x, c.y + 10, 14, 0, 7); ctx.arc(c.x + 18, c.y, 18, 0, 7); ctx.arc(c.x + 38, c.y + 10, 13, 0, 7); ctx.fill(); });
    trees.forEach(function (tr) { ctx.fillStyle = '#3f7a4a'; ctx.beginPath(); ctx.moveTo(tr.x + 20, GROUND - 10 - tr.h); ctx.lineTo(tr.x + 42, GROUND - 10); ctx.lineTo(tr.x - 2, GROUND - 10); ctx.fill(); });
    ctx.fillStyle = '#6aa84f'; ctx.fillRect(0, GROUND - 12, W, 12);
    ctx.fillStyle = '#4a4f55'; ctx.fillRect(0, GROUND, W, H - GROUND);
    ctx.fillStyle = '#f2d24b'; var off = (dist % 60); for (var x = -off; x < W; x += 60) ctx.fillRect(x, GROUND + 26, 30, 4);
    obs.forEach(drawObs); drawTruck();
    ctx.fillStyle = flash > 0 && Math.floor(flash / 4) % 2 ? '#8cc63f' : '#23272b'; ctx.font = 'bold 20px system-ui, sans-serif'; ctx.textAlign = 'right';
    ctx.fillText('Score ' + score() + '   Best ' + best, W - 16, 30);
  }
  function banner(a, b) {
    ctx.fillStyle = 'rgba(35,39,43,.78)'; rr(W / 2 - 170, 60, 340, 96, 12, 'rgba(35,39,43,.82)');
    ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.font = 'bold 28px system-ui, sans-serif'; ctx.fillText(a, W / 2, 102);
    ctx.font = '18px system-ui, sans-serif'; ctx.fillStyle = '#c9e86b'; ctx.fillText(b, W / 2, 134);
  }
  var release = function () { holding = false; };
  cv.addEventListener('pointerdown', function (e) { e.preventDefault(); jump(); });
  cv.addEventListener('pointerup', release); cv.addEventListener('pointerleave', release);
  document.addEventListener('keydown', function (e) { if (e.code === 'Space' || e.code === 'ArrowUp') { e.preventDefault(); if (!e.repeat) jump(); } });
  document.addEventListener('keyup', function (e) { if (e.code === 'Space' || e.code === 'ArrowUp') release(); });
  reset(); state = 'ready'; draw(); banner('Truck Hop', 'Tap or press space to start');
}());
