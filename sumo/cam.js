/* Junk Pile Sumo: camera controls.
   Body tracking (MediaPipe Pose Landmarker, Apache 2.0) runs on this device.
   No camera picture leaves the browser.
   Every move is made on the player's own spot and aimed at nobody: run in place to push,
   clap to bump, squat to brace, jump to bounce. Each bug's power has a move of its own: hold a squat (stone),
   jump and run on (charge), arms up and then down (web), flap the elbows (flutter); and waving the arms over
   the head climbs back from the edge. Two players who come close together pause the game. */
(function (root) {
'use strict';

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, v: Math.min(a.v, b.v) });

/* Tuning. U = the player's shoulder width in camera pixels, so every
   threshold holds at any distance from the camera. Times are seconds. */
const TUNE = {
  shoulderVis: 0.5, hipVis: 0.3, kneeVis: 0.45, ankleVis: 0.45, wristVis: 0.35,
  calibHold: 0.9,          // stand still this long to be measured
  stillSpeed: 0.6,         // U per second that still counts as standing still
  stepOn: 0.25,            // run in place: one leg's knee and foot this much higher than the other's (U) is a step
  stepOff: 0.1,            // ...and the legs back level within this before the same foot counts again
  stepHold: 0.03,          // ...and still up this much later, past stepKeep
  stepKeep: 0.18,
  stepGap: 0.12,           // two steps closer together than this are one
  runFull: 2.6,            // steps a second for a full push: a jog in place
  runOne: 0.35,            // the push from a first step: a nudge until the next one shows it is a run
  runStop: 0.45,           // no step for this long, or 1.6 steps' time, and the push starts to fade
  braceOn: 0.84, braceOff: 0.9,      // standing height ratio (shoulders to feet)
  dropOn: 0.32, dropOff: 0.22,       // fallback without feet: shoulder drop / torso
  jumpLift: 0.2,           // both feet this far above the floor (U)
  jumpLevel: 0.5,          // ...the lower foot at least half as high as the higher: a running stride is no jump
  jumpHip: 0.12,           // and the hips risen at least this much (U)
  jumpHipOnly: 0.38,       // fallback without feet
  land: 0.1,
  clapOpen: 0.8,           // clap: the hands this far apart (U)...
  clapShut: 0.45,          // ...come this close...
  clapWin: 0.35,           // ...within this many seconds
  clapSpeed: 2.5,          // ...closing at least this fast (U a second): a clap, not hands put together
  clapLevel: 0.4,          // at about the same height (U)
  clapDepth: 0.2,          // and the same distance from the camera (metres): a running arm swing is no clap
  clapRearm: 0.7,          // part the hands this far to clap again
  clapWait: 0.06,          // wait this long before calling it, so the start of a jump or a squat can cancel it
  moveQuiet: 1.5,          // hips rising faster than this (U/s) are a jump on its way
  upHold: 0.5,             // hands over the head this long = start
  stoneHold: 0.7,          // termite: a squat held this long turns the bug to stone
  chargeWin: 1.5,          // beetle: a jump, and then two steps within this many seconds of it
  chargeSteps: 2,
  webUp: 0.12,             // spider: both hands over the head, feet on the floor, for this long...
  webDown: 0.4,            // ...and both brought down past the shoulders within this many seconds
  webLow: 0.3,             //    (U below the shoulders)
  flapHigh: 0.4,           // butterfly: both elbows up within this of the shoulders (U)...
  flapLow: 0.6,            // ...and down past this again is one flap
  flapCount: 3, flapWin: 1.8,
  waveSwing: 0.5,          // a raised hand that turns back after moving this far (U) is one stroke of a wave
  powerWin: 0.6,           // a power move counts for this long: a bug still landing from a jump can use it
  closeOn: 1.7,            // two players: hips nearer than this many shoulder widths are too close...
  closeOff: 2.1,           // ...and this far apart is fine again
  closeHold: 0.2,          // too close for this long pauses the game
  apartHold: 0.6,          // apart again for this long lets it go on
  smoothMin: 1.7,          // landmark smoothing: cutoff (Hz) for a body at rest...
  smoothBeta: 3,           // ...rising this much (Hz) for every U a second it moves
  smoothD: 2.5,            // ...with its speed read at this cutoff (Hz)
  visSmooth: 0.25,         // visibility is averaged over about this long, so a flicker does not count
  lostAfter: 0.35, forgetAfter: 4
};

/* One Euro filter (Casiez, Roussel and Vogel, 2012): steady while a point rests, quick to follow when it moves. */
class Euro {
  constructor() { this.x = null; this.dx = 0; this.t = 0; }
  f(x, t, minCut, beta, scale) {
    if (this.x == null || t - this.t > 0.5) { this.x = x; this.dx = 0; this.t = t; return x; }
    const dt = t - this.t;
    if (dt <= 0) return this.x;
    const al = fc => { const r = 2 * Math.PI * fc * dt; return r / (r + 1); };
    this.t = t;
    this.dx += al(TUNE.smoothD) * ((x - this.x) / dt - this.dx);
    this.x += al(minCut + beta * Math.abs(this.dx) / scale) * (x - this.x);
    return this.x;
  }
}
/* Smooths one player's 33 landmarks, and their visibility, from frame to frame. */
class Smooth {
  constructor() { this.fx = []; this.fy = []; this.v = []; this.t = null; for (let i = 0; i < 33; i++) { this.fx.push(new Euro()); this.fy.push(new Euro()); this.v.push(null); } }
  run(lm, t, ux, uy) {
    const fresh = this.t == null || t - this.t > 0.5, k = fresh ? 1 : Math.min(1, Math.max(0, t - this.t) / TUNE.visSmooth), out = [];
    this.t = t;
    for (let i = 0; i < lm.length && i < 33; i++) {
      const p = lm[i], v = p.visibility == null ? 1 : p.visibility;
      this.v[i] = fresh || this.v[i] == null ? v : this.v[i] + (v - this.v[i]) * k;
      out.push({ x: this.fx[i].f(p.x, t, TUNE.smoothMin, TUNE.smoothBeta, ux), y: this.fy[i].f(p.y, t, TUNE.smoothMin, TUNE.smoothBeta, uy), z: p.z, visibility: this.v[i] });
    }
    return out;
  }
}

/* Pose landmark numbers (MediaPipe's 33-point body model) */
const BONES = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24], [23, 25], [25, 27], [24, 26], [26, 28]];

/* One body in mirrored camera pixels (x grows to the viewer's right). */
function feats(lm, wl, vw, vh) {
  if (!lm || lm.length < 29) return null;
  const P = i => { const p = lm[i]; return { x: (1 - p.x) * vw, y: p.y * vh, v: p.visibility == null ? 1 : p.visibility }; };
  const ls = P(11), rs = P(12);
  if (Math.min(ls.v, rs.v) < TUNE.shoulderVis) return null;
  const sw = dist(ls, rs);
  if (sw < 4) return null;
  const lh = P(23), rh = P(24), hipOk = Math.min(lh.v, rh.v) >= TUNE.hipVis;
  const lk = P(25), rk = P(26), kneesOk = Math.min(lk.v, rk.v) >= TUNE.kneeVis;
  const la = P(27), ra = P(28), feetOk = Math.min(la.v, ra.v) >= TUNE.ankleVis;
  const lw = P(15), rw = P(16), le = P(13), re = P(14), nose = P(0);
  const f = {
    sh: mid(ls, rs), ls, rs, sw, hip: hipOk ? mid(lh, rh) : null, hipOk, lk, rk, kneesOk, la, ra, feetOk, nose, lw, rw, le, re,
    wristVis: Math.min(lw.v, rw.v), wz: null, lm, wl, vw, vh
  };
  f.x = hipOk ? f.hip.x : f.sh.x;
  // the trunk's box in the picture: another player's hand inside it is a hand on this player
  const xs = hipOk ? [ls.x, rs.x, lh.x, rh.x] : [ls.x, rs.x];
  f.box = {
    x0: Math.min(...xs) - 0.15 * sw, x1: Math.max(...xs) + 0.15 * sw, y0: Math.min(ls.y, rs.y) - 0.3 * sw,
    y1: (hipOk ? Math.max(lh.y, rh.y) : Math.max(ls.y, rs.y) + 1.3 * sw) + 0.15 * sw
  };
  // World landmarks are metres around the hips; a smaller z is nearer the camera.
  if (wl && wl.length >= 17) f.wz = [wl[15].z, wl[16].z];
  return f;
}

/* Running in place lifts one leg, then the other: how much higher the left leg is than the right, in U. */
function legDiff(f, U) {
  if (f.kneesOk && f.feetOk) return ((f.rk.y - f.lk.y) + (f.ra.y - f.la.y)) / U;
  if (f.kneesOk) return 2 * (f.rk.y - f.lk.y) / U;
  if (f.feetOk) return 1.4 * (f.ra.y - f.la.y) / U;
  return null;
}

/* One player's moves, worked out frame by frame. */
class Player {
  constructor(slot) { this.slot = slot; this.reset(); }
  reset() {
    this.cal = null; this.still = 0; this.quietT = 0; this.seen = false; this.lost = 99; this.f = null; this.x = null;
    this.U = 0; this.drive = 0; this.brace = false; this.air = false;
    this.hipBase = 0; this.shBase = 0; this.floor = null; this.Hn = 0; this.vyHip = 0; this.hb = [];
    this.leg0 = 0; this.legVar = 0.0036; this.cs = { n: 0, mean: 0, m2: 0 }; this.legUp = 0; this.stepCand = 0; this.stepCandT = 0; this.steps = []; this.lastStep = -9;
    this.gaps = []; this.clapArmed = true; this.pend = null;
    this.upT = 0; this.upP = 0; this.calP = 0; this.calWhy = ''; this.legsOk = false;
    this.events = []; this.lit = { clap: -9, jump: -9, step: -9, charge: -9, web: -9, flutter: -9, wave: -9 }; this.t = 0;
    this.braceT = 0; this.pw = { charge: -9, web: -9, flutter: -9 }; this.chargeUsed = -9;
    this.upHeld = 0; this.upAt = -9; this.upSpoilt = false; this.flapUp = false; this.flaps = []; this.wv = [null, null]; this.waves = 0;
  }
  emit(type, power) {
    this.events.push({ type, power: power || 1, t: this.t });
    if (this.events.length > 8) this.events.shift();
    if (type in this.lit) this.lit[type] = this.t;
  }
  calibrate(f) {
    const U = this.U, torso = dist(f.sh, f.hip);
    this.cal = { torso: torso / U };
    this.hipBase = f.hip.y; this.shBase = f.sh.y;
    if (f.feetOk) { const foot = Math.max(f.la.y, f.ra.y); this.floor = foot; this.Hn = (foot - f.sh.y) / U; }
    else { this.floor = null; this.Hn = 0; }
    const d = legDiff(f, U), cs = this.cs;
    this.leg0 = clamp(cs.n >= 8 ? cs.mean : d == null ? 0 : d, -0.15, 0.15);
    if (cs.n >= 8) this.legVar = clamp(cs.m2 / (cs.n - 1), 0.0016, 0.04);
    this.brace = false; this.air = false; this.drive = 0; this.steps.length = 0; this.legUp = 0;
    this.gaps.length = 0; this.clapArmed = true; this.pend = null; this.calm();
  }
  /* Forget power moves begun or made: before a round, and whenever the game is not reading them. */
  calm() {
    this.braceT = 0; this.pw.charge = this.pw.web = this.pw.flutter = -9; this.chargeUsed = this.lit.jump;
    this.upHeld = 0; this.upAt = -9; this.upSpoilt = false; this.flapUp = false; this.flaps.length = 0; this.wv[0] = this.wv[1] = null; this.waves = 0;
  }
  /* The power moves and the wave, from this frame's body. All of them are made on the player's own spot. */
  powers(f, t, dt, U) {
    // termite: a squat held (the game reads it while it lasts)
    this.braceT = this.brace ? this.braceT + dt : 0;
    // beetle: a jump, then running on
    const jt = this.lit.jump;
    if (jt > this.chargeUsed && !this.air && t - jt <= TUNE.chargeWin) {
      let n = 0; for (const s of this.steps) if (s > jt) n++;
      if (n >= TUNE.chargeSteps) { this.chargeUsed = jt; this.pw.charge = this.lit.charge = t; }
    }
    // spider: both hands up over the head, then both brought down
    const handsOk = f.wristVis > TUNE.wristVis, over = this.overhead(f, U);
    // (hands that were up through a jump do not count: a jump often swings the arms up)
    if (over) { if (this.air) this.upSpoilt = true; this.upHeld += dt; if (!this.upSpoilt && this.upHeld >= TUNE.webUp) this.upAt = t; }
    else { this.upHeld = 0; this.upSpoilt = false; }
    if (handsOk && this.upAt > 0 && f.lw.y > f.sh.y + TUNE.webLow * U && f.rw.y > f.sh.y + TUNE.webLow * U) {
      if (t - this.upAt <= TUNE.webDown) this.pw.web = this.lit.web = t;
      this.upAt = -9;
    }
    // butterfly: both elbows flapped up to the shoulders and down again, the hands below the head
    if (Math.min(f.le.v, f.re.v) > 0.4 && f.ls.v > 0.4 && f.rs.v > 0.4) {
      const hl = (f.le.y - f.ls.y) / U, hr = (f.re.y - f.rs.y) / U;   // each elbow's drop below its shoulder
      const fl = this.flaps;
      if (!this.flapUp && Math.max(hl, hr) < TUNE.flapHigh && !(handsOk && (f.lw.y < f.nose.y || f.rw.y < f.nose.y))) {
        this.flapUp = true; fl.push(t);
        while (fl.length && fl[0] < t - TUNE.flapWin) fl.shift();
        if (fl.length >= TUNE.flapCount) { this.pw.flutter = this.lit.flutter = t; fl.length = 0; }
      } else if (this.flapUp && Math.min(hl, hr) > TUNE.flapLow) this.flapUp = false;
    }
    // the wave: a raised hand swung one way and back is a stroke, side to side or up and down
    for (let k = 0; k < 2; k++) {
      const w = k ? f.rw : f.lw;
      if (w.v < TUNE.wristVis || w.y > f.sh.y) { this.wv[k] = null; continue; }
      let q = this.wv[k];
      if (!q) { this.wv[k] = { x: w.x, y: w.y, dx: 0, dy: 0 }; continue; }
      const sw = TUNE.waveSwing * U;
      for (const a of ['x', 'y']) {
        const d = a === 'x' ? 'dx' : 'dy', v = w[a];
        if (!q[d]) { if (Math.abs(v - q[a]) >= sw) { q[d] = Math.sign(v - q[a]); q[a] = v; } }
        else if ((v - q[a]) * q[d] > 0) q[a] = v;                                  // still going the same way: the far end moves on
        else if (Math.abs(v - q[a]) >= sw) { q[d] = -q[d]; q[a] = v; this.waves++; this.lit.wave = t; }   // turned back: a stroke
      }
    }
  }
  /* How far along each power move is, 0..1, for the lights under the player's plate. */
  progress() {
    const t = this.t, jt = this.lit.jump;
    let n = 0; if (jt > this.chargeUsed && t - jt <= TUNE.chargeWin) { n = 0.34; for (const s of this.steps) if (s > jt) n += 0.33; }
    let fl = 0; for (const x of this.flaps) if (x >= t - TUNE.flapWin) fl++;
    return {
      stone: this.brace ? clamp(this.braceT / TUNE.stoneHold, 0, 1) : 0, charge: Math.min(n, 1),
      web: this.upAt > 0 && t - this.upAt <= TUNE.webDown ? 0.5 : this.upHeld > 0 ? 0.3 : 0, flutter: fl / TUNE.flapCount
    };
  }
  overhead(f, U) { return f.wristVis > 0.4 && f.nose.v > 0.4 && f.lw.y < f.nose.y - 0.15 * U && f.rw.y < f.nose.y - 0.15 * U; }
  hands(f, dt, U) {
    if (this.overhead(f, U)) this.upT = Math.min(this.upT + dt, TUNE.upHold * 2);
    else this.upT = Math.max(0, this.upT - dt * 3);
    this.upP = clamp(this.upT / TUNE.upHold, 0, 1);
  }
  /* The push comes from the pace of the last few steps: a jog in place is full strength. */
  pace(t, dt) {
    const st = this.steps, k = st.length;
    let target = 0;
    if (k) {
      let iv = 0, m = 0;
      for (let i = k - 1; i > 0 && m < 3; i--) { const g = st[i] - st[i - 1]; if (g > 1) break; iv += g; m++; }
      iv = m ? iv / m : 0;
      // full strength while the steps keep coming, fading out when they stop (a step the camera missed only dips it)
      const since = t - st[k - 1], hold = Math.max(TUNE.runStop, iv * 1.6), end = Math.max(TUNE.runStop + 0.3, iv * 2.6);
      const keep = since <= hold ? 1 : clamp((end - since) / (end - hold), 0, 1);
      target = keep * (m ? clamp(1 / (iv * TUNE.runFull), 0, 1) : TUNE.runOne);
    }
    let d = this.drive + (target - this.drive) * Math.min(1, dt * (target > this.drive ? 10 : 8));
    if (target === 0 && d < 0.03) d = 0;
    return d;
  }
  update(f, t, dt) {
    const p = this.f, gap = this.lost;
    if (gap > TUNE.forgetAfter && this.cal) this.reset();    // gone a while: measure whoever stands here again
    this.t = t; this.f = f; this.x = f.x; this.seen = true; this.lost = 0;
    this.U = this.U && gap < 1 ? this.U + (f.sw - this.U) * Math.min(1, dt * 4) : f.sw;
    const U = this.U;
    // motion over a short window: a pixel or two of tracking jitter is not movement
    const hb = this.hb;
    if (!p || gap > 0.5) hb.length = 0;
    hb.push({ t, sx: f.sh.x, sy: f.sh.y, hy: f.hipOk ? f.hip.y : null });
    while (hb.length > 1 && hb[0].t < t - 0.4) hb.shift();
    const back = age => { for (let i = hb.length - 1; i >= 0; i--) if (t - hb[i].t >= age) return hb[i]; return hb[0]; };
    const o = back(0.3), span = t - o.t;
    const speed = span > 0.1 ? Math.hypot(f.sh.x - o.sx, f.sh.y - o.sy) / U / span : 0;
    const q = back(0.12), qs = t - q.t;
    this.vyHip = qs > 0.05 && f.hipOk && q.hy != null ? (f.hip.y - q.hy) / U / qs : 0;   // + is down the picture
    this.quietT = speed < TUNE.stillSpeed ? this.quietT + dt : 0;
    this.hands(f, dt, U);

    this.legsOk = f.kneesOk || f.feetOk;
    if (!this.cal) {
      // measuring needs the hips in the picture and a body standing still; a flicker slows it down, it does not start it over
      const ok = f.hipOk && speed < TUNE.stillSpeed;
      this.calWhy = !f.hipOk ? 'far' : ok ? '' : 'moving';
      this.still = ok ? this.still + dt : Math.max(0, this.still - dt * 1.5);
      this.calP = clamp(this.still / TUNE.calibHold, 0, 1);
      // while they stand still, learn how much the tracking of their legs jitters
      const d0 = legDiff(f, U), cs = this.cs;
      if (!this.still) { cs.n = 0; cs.mean = 0; cs.m2 = 0; }
      else if (ok && d0 != null) { cs.n++; const e = d0 - cs.mean; cs.mean += e / cs.n; cs.m2 += e * (d0 - cs.mean); }
      if (this.still >= TUNE.calibHold) this.calibrate(f);
      return;
    }
    this.calWhy = '';
    this.calP = 1;

    // Push: run in place. Each lift of a leg is a step; how fast they come is how hard the bug pushes.
    const d = legDiff(f, U);
    if (d != null) {
      const dd = d - this.leg0, side = dd > 0 ? 1 : -1, a = Math.abs(dd);
      // thresholds grow with this player's own tracking jitter, measured while they stand still
      const sd = Math.sqrt(this.legVar), on = Math.max(TUNE.stepOn, 3.2 * sd), keep = Math.max(TUNE.stepKeep, 2.2 * sd);
      if (a < TUNE.stepOff) this.legUp = 0;
      // a step is a leg lifted past `on` and still up in the next frame: one frame of jitter is not a step
      if (this.stepCand && (this.stepCand !== side || a < keep || this.legUp === side || this.air)) this.stepCand = 0;
      if (this.stepCand && t - this.stepCandT >= TUNE.stepHold) {
        this.legUp = side; this.stepCand = 0;
        if (t - this.lastStep >= TUNE.stepGap) { this.steps.push(t); if (this.steps.length > 4) this.steps.shift(); this.lastStep = t; this.lit.step = t; }
      } else if (!this.stepCand && a > on && this.legUp !== side && !this.air) { this.stepCand = side; this.stepCandT = t; }
      if (this.drive < 0.2 && a < 0.2 && !this.air && !this.brace) this.legVar += (dd * dd - this.legVar) * Math.min(1, dt / 3);
    }
    this.drive = this.pace(t, dt);

    // Jump: both feet leave the floor together and the hips rise
    const foot = f.feetOk ? Math.max(f.la.y, f.ra.y) : null;
    if (foot != null && this.floor != null) {
      const liftL = (this.floor - f.la.y) / U, liftR = (this.floor - f.ra.y) / U;
      const lo = Math.min(liftL, liftR), hi = Math.max(liftL, liftR);
      const hipLift = f.hipOk ? (this.hipBase - f.hip.y) / U : 0;
      if (!this.air && lo > TUNE.jumpLift && lo > TUNE.jumpLevel * hi && hipLift > TUNE.jumpHip) { this.air = true; this.brace = false; this.emit('jump'); }
      else if (this.air && hi < TUNE.land) this.air = false;
    } else if (f.hipOk) {
      const hipLift = (this.hipBase - f.hip.y) / U;
      if (!this.air && hipLift > TUNE.jumpHipOnly && this.vyHip < -1.5) { this.air = true; this.brace = false; this.emit('jump'); }
      else if (this.air && hipLift < 0.12) this.air = false;
    }
    if (this.air && t - this.lit.jump > 1.5) this.air = false;

    // Brace: squat down (the shoulders come closer to the feet)
    let low = null;
    if (foot != null && this.Hn > 0) {
      const ratio = (foot - f.sh.y) / U / this.Hn;
      low = this.brace ? ratio < TUNE.braceOff : ratio < TUNE.braceOn;
    } else if (f.hipOk) {
      const drop = (f.sh.y - this.shBase) / (this.cal.torso * U);
      low = this.brace ? drop > TUNE.dropOff : drop > TUNE.dropOn;
    }
    if (low != null) this.brace = low && !this.air;

    // Bump: clap in front of you. The hands meet fast, level and side by side, below the chin.
    const g = f.wristVis > TUNE.wristVis ? dist(f.lw, f.rw) / U : null, gs = this.gaps;
    if (g != null) gs.push({ t, g });
    while (gs.length && gs[0].t < t - TUNE.clapWin - 0.05) gs.shift();
    if (g != null && g > TUNE.clapRearm) this.clapArmed = true;
    if (this.pend) {
      // a clap in waiting is called off by a jump or a squat starting
      if (this.air || this.brace || this.vyHip < -TUNE.moveQuiet) this.pend = null;
      else if (t - this.pend.t >= TUNE.clapWait) { this.emit('clap', this.pend.power); this.pend = null; }
    } else if (g != null && this.clapArmed && g < TUNE.clapShut && !this.air && !this.brace) {
      const hy = w => (w.y - f.sh.y) / U;
      const front = hy(f.lw) > -0.5 && hy(f.rw) > -0.5 && hy(f.lw) < 1.6 && hy(f.rw) < 1.6;
      const level = Math.abs(f.lw.y - f.rw.y) / U < TUNE.clapLevel;
      const even = !f.wz || Math.abs(f.wz[0] - f.wz[1]) < TUNE.clapDepth;
      // the last moment the hands were still apart, and how fast they closed since
      let open = null, widest = 0;
      for (let i = gs.length - 1; i >= 0; i--) {
        const h = gs[i];
        if (h.t < t - TUNE.clapWin) break;
        if (h.g > widest) widest = h.g;
        if (!open && h.g >= TUNE.clapOpen) open = h;
      }
      const speed = open ? (open.g - g) / Math.max(t - open.t, 1 / 60) : 0;
      if (front && level && even && open && speed >= TUNE.clapSpeed) {
        this.pend = { t, power: clamp(0.85 + (widest - TUNE.clapOpen) * 0.5, 0.85, 1.3) };
        this.clapArmed = false;
      }
    }

    this.powers(f, t, dt, U);

    // Follow slow changes of stance while standing still and upright
    if (!this.air && !this.brace && this.quietT > 0.6 && f.hipOk) {
      const r = Math.min(1, dt * 0.5);
      if (Math.abs(f.hip.y - this.hipBase) < 0.3 * U) this.hipBase += (f.hip.y - this.hipBase) * r;
      if (Math.abs(f.sh.y - this.shBase) < 0.3 * U) this.shBase += (f.sh.y - this.shBase) * r;
      if (foot != null) {
        const Hn = (foot - f.sh.y) / U;
        if (this.floor == null || this.Hn <= 0) { this.floor = foot; this.Hn = Hn; }
        else {
          if (Math.abs(foot - this.floor) < 0.3 * U) this.floor += (foot - this.floor) * r;
          const ratio = Hn / this.Hn;
          if (ratio > 0.93 && ratio < 1.12) this.Hn += (Hn - this.Hn) * r * 0.5;
        }
      }
      if (d != null && t - this.lastStep > 1.5 && Math.abs(d - this.leg0) < 0.15) this.leg0 += (clamp(d, -0.2, 0.2) - this.leg0) * r;
    }
  }
  miss(t, dt) {
    this.t = t; this.lost += dt;
    if (this.lost > TUNE.lostAfter && this.seen) {
      this.seen = false; this.drive = 0; this.brace = false; this.steps.length = 0; this.legUp = 0;
      this.gaps.length = 0; this.clapArmed = true; this.pend = null; this.upT = 0; this.upP = 0; this.still = 0; this.calm();
    }
    if (this.lost > 1) this.air = false;
  }
}

/* Splits the bodies the camera sees between player 1 (left) and player 2 (right). */
class Tracker {
  constructor() {
    this.p = [new Player(0), new Player(1)]; this.n = 1; this.t = null; this.poses = []; this.vw = 0; this.vh = 0; this.frames = 0;
    this.close = false; this.nearT = 0; this.farT = 0; this.apart = null; this.sm = [new Smooth(), new Smooth()];
  }
  setPlayers(n) { if (n !== this.n) { this.n = n; this.reset(); } }
  reset() { this.p[0].reset(); this.p[1].reset(); this.t = null; this.poses = []; this.close = false; this.nearT = 0; this.farT = 0; this.apart = null; this.sm = [new Smooth(), new Smooth()]; }
  frame(result, t, vw, vh) {
    const dt = this.t == null ? 1 / 30 : clamp(t - this.t, 1 / 240, 0.25);
    this.t = t; this.vw = vw; this.vh = vh; this.frames++;
    const L = (result && result.landmarks) || [], WL = (result && result.worldLandmarks) || [];
    const poses = [];
    for (let i = 0; i < L.length; i++) { const f = feats(L[i], WL[i], vw, vh); if (f) poses.push(f); }
    this.poses = poses;
    const slots = [null, null];
    if (this.n === 1) {
      // the biggest body, preferring whoever was playing a moment ago
      let best = null, bs = -1;
      const p0 = this.p[0];
      for (const f of poses) {
        const near = p0.x == null || p0.lost > 2 ? 1 : 1 / (1 + Math.abs(f.x - p0.x) / (2 * f.sw));
        const s = f.sw * (0.5 + near);
        if (s > bs) { bs = s; best = f; }
      }
      slots[0] = best;
    } else if (poses.length >= 2) {
      const two = poses.slice().sort((a, b) => b.sw - a.sw).slice(0, 2).sort((a, b) => a.x - b.x);
      slots[0] = two[0]; slots[1] = two[1];
    } else if (poses.length === 1) {
      const f = poses[0], a = this.p[0], b = this.p[1];
      const known = q => q.x != null && q.lost < 3;
      let s;
      if (known(a) && known(b)) s = Math.abs(f.x - a.x) <= Math.abs(f.x - b.x) ? 0 : 1;
      else if (known(a)) s = Math.abs(f.x - a.x) < 1.5 * f.sw ? 0 : (f.x > a.x ? 1 : 0);
      else if (known(b)) s = Math.abs(f.x - b.x) < 1.5 * f.sw ? 1 : (f.x < b.x ? 0 : 1);
      else s = f.x < vw / 2 ? 0 : 1;
      slots[s] = f;
    }
    for (let s = 0; s < 2; s++) {
      let f = slots[s];
      if (!f) { this.p[s].miss(t, dt); continue; }
      // the same body, smoothed: steadier to draw and to read
      const g = feats(this.sm[s].run(f.lm, t, f.sw / vw, f.sw / vh), f.wl, vw, vh);
      if (g) { const i = poses.indexOf(f); if (i >= 0) poses[i] = g; f = g; }
      f.slot = s; this.p[s].update(f, t, dt);
    }
    this.spacing(dt);
  }
  /* Two players keep to their own spots. Hips close together, or a hand on the other player, for a moment is too close. */
  spacing(dt) {
    const a = this.p[0], b = this.p[1];
    let near = false;
    this.apart = null;
    if (this.n === 2 && a.seen && b.seen && a.lost === 0 && b.lost === 0 && a.f && b.f) {
      const U = (a.U + b.U) / 2, fa = a.f, fb = b.f;
      this.apart = (fb.x - fa.x) / U;
      const on = (w, f) => w.v >= 0.4 && w.x > f.box.x0 && w.x < f.box.x1 && w.y > f.box.y0 && w.y < f.box.y1;
      near = this.apart < (this.close ? TUNE.closeOff : TUNE.closeOn) || on(fa.lw, fb) || on(fa.rw, fb) || on(fb.lw, fa) || on(fb.rw, fa);
    }
    if (near) { this.nearT += dt; this.farT = 0; if (this.nearT >= TUNE.closeHold) this.close = true; }
    else { this.farT += dt; this.nearT = 0; if (this.farT >= TUNE.apartHold) this.close = false; }
  }
  /* What the game reads for one player this frame: a push of 0..1, claps and jumps taken once, the power moves
     (the squat held while it lasts; the others for a moment after they are made) and the strokes of a wave since last time. */
  input(s) {
    const p = this.p[s];
    let shove = 0, jump = 0;
    for (const e of p.events) { if (e.type === 'clap') shove = Math.max(shove, e.power); else if (e.type === 'jump') jump = 1; }
    p.events.length = 0;
    const live = p.seen && !!p.cal, wave = live ? p.waves : 0, on = k => live && p.t - p.pw[k] <= TUNE.powerWin;
    p.waves = 0;
    return {
      drive: live ? p.drive : 0, brace: live ? p.brace : false, shove, jump,
      stone: live && p.brace && p.braceT >= TUNE.stoneHold, charge: on('charge'), web: on('web'), flutter: on('flutter'), wave
    };
  }
  discardMoves() { for (const p of this.p) { p.events.length = 0; p.calm(); } }
  /* Someone measured and in view is holding both hands over their head. */
  handsUp(n) { for (let s = 0; s < (n || this.n); s++) { const p = this.p[s]; if (p.seen && p.cal && p.upT >= TUNE.upHold) return true; } return false; }
  anyHandsUp() { return this.p.some(p => p.seen && p.upT > 0.05); }
  /* Everyone measured, in view, and with their legs in the picture: running in place needs them. */
  ready(n) { for (let s = 0; s < (n || this.n); s++) if (!this.p[s].cal || !this.p[s].seen || !this.p[s].legsOk) return false; return true; }
}

const api = { TUNE, BONES, feats, legDiff, Player, Tracker };

/* ---------- the camera itself (browser only) ---------- */
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const script = document.currentScript;
  const BASE = script && script.src ? new URL('.', script.src).href : new URL('.', location.href).href;
  const FILES = {
    bundle: BASE + 'vendor/vision_bundle.js',
    loader: BASE + 'vendor/wasm/vision_wasm_internal.js',
    wasm: BASE + 'vendor/wasm/vision_wasm_internal.wasm',
    model: BASE + 'vendor/pose_landmarker_lite.task'
  };
  const Cam = {
    tracker: new Tracker(), state: 'off', err: '', detail: '', stream: null, video: null, lm: null,
    delegate: '', ms: 0, frames: 0, lastT: -1, lastRun: 0, errs: 0, devices: [], devIdx: 0, gen: 0, wake: null, onState: null,
    triedCpu: false, gpuMs: 0, cpuCheck: 0, switching: false, since: 0, trackErr: '', trackErrN: 0, stuckAt: 0, timeMode: false, loads: 0,
    files: FILES,
    supported() {
      if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return false;
      try {
        const pol = document.permissionsPolicy || document.featurePolicy;
        if (pol && pol.allowsFeature && !pol.allowsFeature('camera')) return false;
      } catch (e) { /* no policy API: let the browser decide */ }
      return true;
    },
    notify() { this.since = performance.now(); try { this.onState && this.onState(this.state); } catch (e) { /* ignore */ } },
    async start(n) {
      this.tracker.setPlayers(n);
      if (this.state === 'on' || this.state === 'asking' || this.state === 'loading') { this.tracker.reset(); return; }
      const gen = ++this.gen;
      this.err = ''; this.detail = ''; this.state = 'asking'; this.notify();
      try { await this.open(); } catch (e) { if (gen === this.gen) this.fail(e); return; }
      if (gen !== this.gen) { this.release(); return; }
      this.state = 'loading'; this.notify();
      // a graphics path that never finishes setting up is given up on, and the CPU tried
      try { await Promise.race([this.load('GPU'), new Promise((ok, no) => setTimeout(() => no(new Error('the GPU tracker took too long')), 25000))]); } catch (e) {
        try { await this.load('CPU'); } catch (e2) {
          if (gen !== this.gen) return;
          this.state = 'error'; this.err = 'tracker'; this.detail = String((e2 && e2.message) || e2); this.notify(); return;
        }
      }
      if (gen !== this.gen) return;
      this.tracker.reset(); this.lastT = -1; this.errs = 0;
      this.state = 'on'; this.notify(); this.keepAwake();
    },
    async open(deviceId) {
      const video = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } };
      if (deviceId) video.deviceId = { exact: deviceId }; else video.facingMode = 'user';
      const s = await navigator.mediaDevices.getUserMedia({ audio: false, video });
      this.release(); this.stream = s;
      const v = this.video;
      v.muted = true; v.playsInline = true; v.setAttribute('playsinline', ''); v.setAttribute('muted', '');
      v.srcObject = s;
      try { await v.play(); } catch (e) { /* autoplay of a muted stream is allowed; ignore */ }
      if (!v.videoWidth) await new Promise(r => { const done = () => r(); v.addEventListener('loadedmetadata', done, { once: true }); setTimeout(done, 3000); });
      try {
        const all = await navigator.mediaDevices.enumerateDevices();
        this.devices = all.filter(d => d.kind === 'videoinput');
        const tr = s.getVideoTracks()[0], id = tr && tr.getSettings ? tr.getSettings().deviceId : '';
        this.devIdx = Math.max(0, this.devices.findIndex(d => d.deviceId === id));
      } catch (e) { this.devices = []; }
      this.lastT = -1;
    },
    async load(delegate) {
      if (this.lm && this.delegate === delegate) return;
      const mine = ++this.loads;
      const vision = await import(FILES.bundle);
      const lm = await vision.PoseLandmarker.createFromOptions(
        { wasmLoaderPath: FILES.loader, wasmBinaryPath: FILES.wasm },
        { baseOptions: { modelAssetPath: FILES.model, delegate }, runningMode: 'VIDEO', numPoses: 2,
          minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5, minTrackingConfidence: 0.5, outputSegmentationMasks: false });
      if (mine !== this.loads) { try { lm.close(); } catch (e) { /* ignore */ } return; }   // a later load has taken over
      const old = this.lm; this.lm = lm; this.delegate = delegate;
      if (old) try { old.close(); } catch (e) { /* ignore */ }
    },
    /* Called once per animation frame by the game: tracks a new camera frame if there is one. */
    poll() {
      if (this.state !== 'on' || !this.lm) return;
      const v = this.video;
      if (v.readyState < 2 || !v.videoWidth) return;
      const now = performance.now();
      // A new picture is told by the video's clock. A browser whose clock stands still on a live camera
      // is tracked on a timer instead, about 20 times a second.
      if (v.currentTime === this.lastT) {
        if (!this.timeMode) {
          if (!this.stuckAt) this.stuckAt = now;
          if (now - this.stuckAt < 1500) return;
          if (v.paused) { try { const pr = v.play(); if (pr && pr.catch) pr.catch(() => {}); } catch (e) { /* ignore */ } }
          this.timeMode = true;
        }
        if (now - this.lastRun < 50) return;
      } else this.stuckAt = 0;
      // a slow device tracks less often, so the game keeps drawing between camera frames
      if (this.ms > 25 && now - this.lastRun < Math.min(250, this.ms * 1.3)) return;
      this.lastRun = now;
      this.lastT = v.currentTime;
      const t0 = performance.now();
      let res = null;
      try { res = this.lm.detectForVideo(v, t0); this.errs = 0; }
      catch (e) {
        this.errs++;
        if (this.errs === 15 && this.delegate === 'GPU') {        // the GPU path keeps failing: switch to the CPU
          const gen = this.gen;
          this.lm = null;
          this.load('CPU').then(() => { if (gen !== this.gen) return; }).catch(err => {
            if (gen !== this.gen) return;
            this.state = 'error'; this.err = 'tracker'; this.detail = String((err && err.message) || err); this.notify();
          });
          return;
        }
      }
      const t1 = performance.now();
      this.ms = this.ms ? this.ms * 0.9 + (t1 - t0) * 0.1 : t1 - t0;
      this.frames++;
      try { this.tracker.frame(res, t1 / 1000, v.videoWidth, v.videoHeight); }
      catch (e) { this.trackErrN++; if (!this.trackErr) { this.trackErr = String((e && e.message) || e).slice(0, 120); try { console.error(e); } catch (_) { /* ignore */ } } }
      // graphics that are only emulated make the GPU path slow: try the CPU once and keep the faster
      if (this.delegate === 'GPU' && !this.triedCpu && this.frames > (this.ms > 200 ? 4 : 15) && this.ms > 90 && !this.switching) {
        this.triedCpu = true; this.gpuMs = this.ms; this.switching = true;
        const gen = this.gen;
        this.load('CPU').then(() => { if (gen === this.gen) { this.ms = 0; this.cpuCheck = this.frames + 15; } })
          .catch(() => { /* keep the GPU */ }).then(() => { this.switching = false; });
      } else if (this.cpuCheck && this.frames >= this.cpuCheck && !this.switching) {
        this.cpuCheck = 0;
        if (this.ms > this.gpuMs) { this.switching = true; this.load('GPU').catch(() => {}).then(() => { this.switching = false; }); }
      }
    },
    async nextCamera() {
      if (this.devices.length < 2 || this.state !== 'on') return;
      const i = (this.devIdx + 1) % this.devices.length;
      try { await this.open(this.devices[i].deviceId); this.devIdx = i; this.tracker.reset(); }
      catch (e) { this.fail(e); }
    },
    fail(e) {
      const n = e && e.name;
      this.err = n === 'NotAllowedError' || n === 'SecurityError' || n === 'PermissionDeniedError' ? 'blocked'
        : n === 'NotFoundError' || n === 'OverconstrainedError' || n === 'DevicesNotFoundError' ? 'nocamera'
        : n === 'NotReadableError' || n === 'TrackStartError' || n === 'AbortError' ? 'busy' : 'camera';
      this.detail = String((e && e.message) || e || '');
      this.release(); this.state = 'error'; this.notify();
    },
    release() {
      if (this.stream) { for (const tr of this.stream.getTracks()) try { tr.stop(); } catch (e) { /* ignore */ } this.stream = null; }
      if (this.video) try { this.video.srcObject = null; } catch (e) { /* ignore */ }
    },
    stop() {
      this.gen++; this.release(); this.tracker.reset(); this.releaseWake();
      if (this.state !== 'off') { this.state = 'off'; this.notify(); }
    },
    async keepAwake() {
      try { if (navigator.wakeLock && !this.wake) { this.wake = await navigator.wakeLock.request('screen'); this.wake.addEventListener('release', () => { this.wake = null; }); } }
      catch (e) { this.wake = null; }
    },
    releaseWake() { try { if (this.wake) this.wake.release(); } catch (e) { /* ignore */ } this.wake = null; }
  };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && Cam.state === 'on') Cam.keepAwake(); });
  root.SumoCam = Object.assign(Cam, api);
}

if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
