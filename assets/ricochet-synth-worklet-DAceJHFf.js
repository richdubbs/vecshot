/*
 * VEC SHOT audio worklet. Plain JavaScript with no imports so it loads unchanged
 * from the Vite dev server and from a production asset URL.
 *
 * 'vecshot-ricochet' (outputs: [0] ricochet pings, [1] glass)
 *   - Laser-strike ricochet voice: a fast downward zap (two detuned, waveshaped
 *     oscillators) that lands on the ladder note one octave down, a deep sub body
 *     and thump, a short dull metal clank and a noise crack, all through a
 *     low-pass that closes. No bell partials and no ring: about 0.2 s long.
 *     Every tuning constant is in VOICE and SURFACES below.
 *     Fixed voice pool with same-note coalescing and quietest-voice stealing.
 *   - Ballistic glass grain engine: damped two-pole resonators (crystalline
 *     micro-chimes), a broadband crack, a pane thump and floor-settle chimes.
 *
 * 'vecshot-limiter'
 *   - Stereo look-ahead brickwall limiter. The gain applied to a delayed sample is
 *     the mean of N released window minima that all include that sample, so the
 *     output can never exceed the ceiling.
 *
 * Messages carry absolute context times in seconds; late messages start at once.
 */
/* global AudioWorkletProcessor, registerProcessor, currentFrame, sampleRate */

const TAU = Math.PI * 2;
const VOICE_SLOTS = 24;
const VOICE_SOFT_LIMIT = 16;
const GRAIN_SLOTS = 360;
const BURST_SLOTS = 16;
const PING_LEVEL = 0.3;

/**
 * THE RICOCHET SOUND: change the character here.
 * Each bounce is a laser zap that falls quickly onto the ladder note, with a deep
 * body and thump under it, a dull metal clank and a short noise crack on top.
 * The ladder (RicochetLadder.ts) still decides WHICH note rings, so the pitch
 * still climbs with every bounce; these numbers only decide how it sounds.
 *   deeper            -> lower `register`, raise `subLevel` and `thumpLevel`
 *   more laser        -> raise `sweepDepth` and `sweepFloor`, shorten `sweepTime`
 *   harsher / grittier-> raise `gritStart` and `saturation`; smoother: lower them
 *   shorter / tighter -> lower `decay`
 *   louder / quieter  -> raise / lower `level`
 * Loudness is matched to the old voice by ear-weighted measurement (see stepTrim), not by peak level.
 */
const VOICE = {
  level: 2.75,        // overall loudness of every bounce (the master limiter still caps the peak)
  register: 0.5,      // octave scale on the ladder note: 0.5 = one octave lower (deeper); 1 = the old chime pitch
  sweepDepth: 3.6,    // the zap starts this many times above the note: more = a bigger "pew"
  sweepFloor: 2200,   // ...but never below this many Hz, so even the deepest bounce starts with a bright strike
  sweepTime: 0.03,    // seconds for the zap to fall most of the way: shorter = snappier
  gritStart: 7,       // waveshaper drive at the strike: more = buzzier and harsher
  gritEnd: 1.4,       // drive once the strike has passed: how rounded the tail is
  gritTime: 0.05,     // seconds for the grit to fade
  decay: 0.052,       // seconds: how fast the body fades (the main length control)
  decayPerStep: 0.003, // extra seconds for each higher bounce, so a climb rings a little longer
  detune: 1.006,      // second zap oscillator, as a ratio: thickness
  subLevel: 0.4,      // the octave-down body under the zap
  thumpLevel: 0.5,    // the deep drop at the impact
  thumpHz: 78,        // where the thump starts; it falls to about half of that
  clankLevel: 0.22,   // the dull metal clank
  crackLevel: 0.9,    // the noise crack at the strike
  crackHz: 2400,      // centre of the crack
  filterStart: 9000,  // low-pass cutoff at the strike (Hz)
  filterEnd: 2200,    // low-pass cutoff once it has closed (Hz)
  filterTime: 0.05,   // seconds for the filter to close
  saturation: 2.0,    // soft clipping of the whole hit: more = a denser, thicker thud with lower peaks
  // loudness trim for bounce 1..8 (measured, B-weighted): deep notes sound quieter than high ones at the
  // same level, so this keeps the climb from getting much louder as it rises
  stepTrim: [1.1, 1.05, 1.02, 1, 0.99, 0.99, 0.86, 1.04],
};

/**
 * Each surface bends VOICE: reg (register), depth (sweep depth), decay, grit, sub,
 * thump, clank, crack, bright (filter and crack brightness). Ids are core/types.ts Mat.
 */
const STEEL = { reg: 1, depth: 1, floor: 1, decay: 1, grit: 1, sub: 1, thump: 1, clank: 1, crack: 1, bright: 1 };
const SURFACES = {
  0: STEEL,
  1: { reg: 0.85, depth: 0.55, floor: 0.9, decay: 0.75, grit: 0.55, sub: 0.9, thump: 1.1, clank: 0.3, crack: 1.7, bright: 0.9 },    // concrete: a dull thud
  2: { reg: 1.3, depth: 1, floor: 1.2, decay: 0.85, grit: 0.55, sub: 0.3, thump: 0.25, clank: 0.15, crack: 1, bright: 1.5 },        // glass: thin and bright
  3: { reg: 1, depth: 1.15, floor: 1, decay: 1.35, grit: 0.85, sub: 0.7, thump: 0.75, clank: 0.65, crack: 0.75, bright: 1.15 },     // titanium baffle: the cleanest, longest zap
  4: { reg: 0.85, depth: 0.8, floor: 0.85, decay: 1, grit: 0.6, sub: 1, thump: 1, clank: 0.9, crack: 0.7, bright: 0.9 },            // cryo pipe: hollow
  6: { reg: 0.85, depth: 0.65, floor: 0.85, decay: 0.8, grit: 0.9, sub: 1, thump: 1, clank: 1.8, crack: 1, bright: 1 },             // riot shield: heavy clang
  8: { reg: 1, depth: 1.45, floor: 1.3, decay: 0.9, grit: 1.5, sub: 0.55, thump: 0.6, clank: 0.3, crack: 0.8, bright: 1.3 },        // laser emitter: electric
  12: { reg: 0.75, depth: 0.4, floor: 0.6, decay: 0.6, grit: 0.3, sub: 1, thump: 1.2, clank: 0.3, crack: 1.5, bright: 0.8 },       // floor: soft thud
};
/** hostile rounds: a short, dull tock that never competes with the player's ladder */
const TOCK = { reg: 1, depth: 0.45, floor: 0.45, decay: 0.5, grit: 0.4, sub: 0.35, thump: 0, clank: 0, crack: 1.8, bright: 1 };

const decayPerSample = (tau) => Math.exp(-1 / (Math.max(0.001, tau) * sampleRate));

function makeVoice() {
  return {
    active: false, start: 0, f0: 0, att: 0, attInc: 0, kill: 1, killDec: 1,
    // zap pair and sub: frequency is fEnd plus an offset that decays, drive likewise
    phA: 0, phB: 0, phS: 0, fEnd: 0, fOff: 0, dSweep: 1, detune: 1, gEnd: 1, gOff: 0, dGrit: 1,
    eA: 0, dA: 1, eS: 0, dS: 1,
    // thump: a sine that falls
    phT: 0, fT: 0, fTEnd: 0, dFT: 1, eT: 0, dT: 1,
    // clank: two inharmonic partials that die quickly
    phK1: 0, phK2: 0, incK1: 0, incK2: 0, eK1: 0, dK1: 1, eK2: 0, dK2: 1,
    // crack: band-passed noise
    ne: 0, nd: 1, a1: 0, a2: 0, a3: 0, nk: 0, ic1: 0, ic2: 0,
    // closing low-pass on the body
    lp: 0, fcEnd: 0, fcOff: 0, dFc: 1,
    panL: 0.7, panR: 0.7, boost: 1,
  };
}

class RicochetSynthProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.alive = true;
    this.voices = [];
    for (let i = 0; i < VOICE_SLOTS; i++) this.voices.push(makeVoice());
    this.seed = 0x2f6e2b1;
    this.peakVoices = 0;
    this.peakGrains = 0;
    this.stolen = 0;
    this.coalesced = 0;
    this.pings = 0;

    // grains: two damped resonators each
    const n = GRAIN_SLOTS;
    this.gOn = new Uint8Array(n);
    this.gStart = new Float64Array(n);
    this.gLife = new Int32Array(n);
    this.gC = new Float64Array(n);
    this.gR2 = new Float64Array(n);
    this.gY1 = new Float64Array(n);
    this.gY2 = new Float64Array(n);
    this.hC = new Float64Array(n);
    this.hR2 = new Float64Array(n);
    this.hY1 = new Float64Array(n);
    this.hY2 = new Float64Array(n);
    this.gL = new Float32Array(n);
    this.gR = new Float32Array(n);
    this.gAmp = new Float32Array(n);
    this.grainCount = 0;

    this.bursts = [];
    for (let i = 0; i < BURST_SLOTS; i++) {
      this.bursts.push({ on: false, start: 0, env: 0, dec: 1, att: 0, attInc: 1, a1: 0, a2: 0, a3: 0, k: 1, mode: 0, ic1: 0, ic2: 0, panL: 0.7, panR: 0.7, ph: 0, f: 0, fTo: 0, fDec: 1 });
    }

    this.port.onmessage = (ev) => this.receive(ev.data);
    const initial = options && options.processorOptions && options.processorOptions.events;
    if (initial) for (let i = 0; i < initial.length; i++) this.receive(initial[i]);
  }

  rand() {
    let s = this.seed;
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    this.seed = s | 0;
    return (s >>> 0) / 4294967296;
  }

  receive(m) {
    if (!m) return;
    if (m.k === 'ping') this.ping(m);
    else if (m.k === 'shatter') this.shatter(m);
    else if (m.k === 'grains') this.sprinkle(m);
    else if (m.k === 'hush') this.hush();
    else if (m.k === 'stats') {
      this.port.postMessage({ k: 'stats', pings: this.pings, coalesced: this.coalesced, stolen: this.stolen, peakVoices: this.peakVoices, peakGrains: this.peakGrains });
    } else if (m.k === 'dispose') this.alive = false;
  }

  hush() {
    const fast = decayPerSample(0.004);
    for (const v of this.voices) if (v.active) v.killDec = fast;
    this.gOn.fill(0);
    this.grainCount = 0;
    for (const b of this.bursts) b.on = false;
  }

  startFrame(t) {
    const f = Math.round((t || 0) * sampleRate);
    return f > currentFrame ? f : currentFrame;
  }

  /** { t, f, step, pan, gain, mat, dull } */
  ping(m) {
    this.pings++;
    const start = this.startFrame(m.t);
    const pan = Math.max(-1, Math.min(1, m.pan || 0));
    const angle = ((pan + 1) * Math.PI) / 4;
    const level = Math.max(0, Math.min(1.5, m.gain === undefined ? 1 : m.gain));

    // Same note at (almost) the same instant: thicken the voice instead of stacking another.
    const window = 0.03 * sampleRate;
    let active = 0;
    let quietest = null;
    let quietLevel = Infinity;
    let free = null;
    for (const v of this.voices) {
      if (!v.active) {
        if (!free) free = v;
        continue;
      }
      if (Math.abs(v.f0 - m.f) < 0.5 && Math.abs(v.start - start) <= window && v.killDec === 1) {
        if (v.boost < 1.22) {
          const g = 1.055;
          v.boost *= g;
          v.eA *= g; v.eS *= g; v.eT *= g; v.eK1 *= g; v.eK2 *= g; v.ne *= g;
        }
        v.panL = (v.panL * 3 + Math.cos(angle)) / 4;
        v.panR = (v.panR * 3 + Math.sin(angle)) / 4;
        this.coalesced++;
        return;
      }
      if (v.killDec === 1) {
        active++;
        const lv = (v.eA + v.eS * 0.5 + v.ne * 0.5) * (v.start > currentFrame ? 4 : 1);
        if (lv < quietLevel) {
          quietLevel = lv;
          quietest = v;
        }
      }
    }
    if (active >= VOICE_SOFT_LIMIT && quietest) {
      quietest.killDec = decayPerSample(0.003);
      this.stolen++;
    }
    const v = free || quietest;
    if (!v) return;

    const dull = !!m.dull;
    const surface = dull ? TOCK : SURFACES[m.mat] || STEEL;
    const step = Math.max(0, Math.min(7, m.step | 0));
    const apex = !dull && step >= 6;
    const f0 = Math.max(60, Math.min(6000, m.f || 587.33));
    // the note the zap lands on: the ladder note, dropped by the register
    const fEnd = Math.max(60, Math.min(3500, f0 * (dull ? 1 : VOICE.register) * surface.reg));
    // polyphony headroom: dense barrages get quieter per voice, not louder overall
    // (the deep body of this voice adds up faster than the old bell did, so it backs off a little sooner)
    const headroom = 1 / Math.sqrt(1 + active * 0.22);
    const amp = PING_LEVEL * VOICE.level * level * headroom * (1 - step * 0.018) * (dull ? 1 : VOICE.stepTrim[step]);
    const tau = (VOICE.decay + step * VOICE.decayPerStep) * surface.decay * (apex ? 1.1 : 1);
    // high notes keep less grit, so the top of the climb stays clean instead of fizzy
    const grit = surface.grit * (1 - step * 0.045);
    const bright = surface.bright * (1 + step * 0.05);

    v.active = true;
    v.start = start;
    v.f0 = f0;
    v.att = 0;
    v.attInc = 1 / (0.0006 * sampleRate);
    v.kill = 1;
    v.killDec = 1;
    v.boost = 1;
    // zap pair (detuned) and the sub that follows an octave down
    v.phA = 0; v.phB = 0.31; v.phS = 0;
    v.fEnd = fEnd;
    // where the zap starts: a multiple of the note, but never below the floor (never rising: at least the note)
    const fStart = Math.min(sampleRate * 0.4, Math.max(fEnd * VOICE.sweepDepth * surface.depth * (apex ? 1.15 : 1), VOICE.sweepFloor * surface.floor, fEnd));
    v.fOff = fStart - fEnd;
    v.dSweep = decayPerSample(VOICE.sweepTime);
    v.detune = VOICE.detune;
    v.gEnd = Math.max(0.2, VOICE.gritEnd * grit);
    v.gOff = Math.max(0, (VOICE.gritStart - VOICE.gritEnd) * grit);
    v.dGrit = decayPerSample(VOICE.gritTime);
    v.eA = amp;
    v.dA = decayPerSample(tau);
    v.eS = amp * VOICE.subLevel * surface.sub;
    v.dS = decayPerSample(tau * 0.8);
    // thump
    v.phT = 0;
    v.fT = VOICE.thumpHz * (1 + step * 0.03);
    v.fTEnd = v.fT * 0.55;
    v.dFT = decayPerSample(0.02);
    v.eT = amp * VOICE.thumpLevel * surface.thump;
    v.dT = decayPerSample(0.075);
    // clank: two inharmonic partials, a dull metal plate rather than a bell
    const fk = 330 * (1 + step * 0.055);
    v.phK1 = 0; v.phK2 = 0.2;
    v.incK1 = fk / sampleRate;
    v.incK2 = (fk * 1.59) / sampleRate;
    v.eK1 = amp * VOICE.clankLevel * surface.clank;
    v.dK1 = decayPerSample(0.032);
    v.eK2 = v.eK1 * 0.7;
    v.dK2 = decayPerSample(0.021);
    // crack: a short band-passed noise burst (trapezoidal state-variable filter, unity peak gain)
    const fc = Math.min(sampleRate * 0.45, VOICE.crackHz * bright * (1 + step * 0.08));
    const q = 1.8;
    const g = Math.tan((Math.PI * fc) / sampleRate);
    const k = 1 / q;
    v.a1 = 1 / (1 + g * (g + k));
    v.a2 = g * v.a1;
    v.a3 = g * v.a2;
    // a wide band keeps little of the noise's level: make it up so the crack is heard
    v.nk = k * 3.2;
    v.ne = amp * VOICE.crackLevel * surface.crack;
    v.nd = decayPerSample(0.007 + step * 0.0004);
    v.ic1 = 0;
    v.ic2 = 0;
    // low-pass that closes over the strike
    v.lp = 0;
    v.fcEnd = Math.min(sampleRate * 0.45, VOICE.filterEnd * bright);
    v.fcOff = Math.max(0, Math.min(sampleRate * 0.45, VOICE.filterStart * bright) - v.fcEnd);
    v.dFc = decayPerSample(VOICE.filterTime);
    v.panL = Math.cos(angle);
    v.panR = Math.sin(angle);
  }

  addGrain(start, hz, amp, tau, pan, partialRatio) {
    const nyq = sampleRate * 0.46;
    let slot = -1;
    if (this.grainCount < GRAIN_SLOTS) {
      for (let i = 0; i < GRAIN_SLOTS; i++) {
        if (!this.gOn[i]) { slot = i; break; }
      }
    }
    if (slot < 0) {
      // pool full: replace the quietest grain, but only if the new one is louder
      let best = Infinity;
      for (let i = 0; i < GRAIN_SLOTS; i++) {
        if (this.gAmp[i] < best) { best = this.gAmp[i]; slot = i; }
      }
      if (best >= amp) return;
    } else {
      this.grainCount++;
    }
    const w = (TAU * Math.min(nyq, hz)) / sampleRate;
    const r = decayPerSample(tau);
    this.gOn[slot] = 1;
    this.gStart[slot] = start;
    this.gLife[slot] = Math.ceil(tau * 6.5 * sampleRate);
    this.gC[slot] = 2 * r * Math.cos(w);
    this.gR2[slot] = r * r;
    this.gY1[slot] = amp * r * Math.sin(w);
    this.gY2[slot] = 0;
    const hz2 = hz * partialRatio;
    const w2 = (TAU * Math.min(nyq, hz2)) / sampleRate;
    const r2 = decayPerSample(tau * 0.55);
    this.hC[slot] = 2 * r2 * Math.cos(w2);
    this.hR2[slot] = r2 * r2;
    this.hY1[slot] = hz2 < nyq ? amp * 0.42 * r2 * Math.sin(w2) : 0;
    this.hY2[slot] = 0;
    const a = ((Math.max(-1, Math.min(1, pan)) + 1) * Math.PI) / 4;
    this.gL[slot] = Math.cos(a);
    this.gR[slot] = Math.sin(a);
    this.gAmp[slot] = amp;
  }

  /** mode: 0 highpass noise, 1 bandpass noise, 2 pitch-dropping sine thump */
  addBurst(start, mode, hz, q, amp, attack, tau, pan, hzTo) {
    let b = null;
    let quiet = Infinity;
    for (const c of this.bursts) {
      if (!c.on) { b = c; break; }
      if (c.env < quiet) { quiet = c.env; b = c; }
    }
    const g = Math.tan((Math.PI * Math.min(hz, sampleRate * 0.45)) / sampleRate);
    const k = 1 / q;
    b.on = true;
    b.start = start;
    b.mode = mode;
    b.env = amp;
    b.dec = decayPerSample(tau);
    b.att = 0;
    b.attInc = 1 / Math.max(1, attack * sampleRate);
    b.a1 = 1 / (1 + g * (g + k));
    b.a2 = g * b.a1;
    b.a3 = g * b.a2;
    b.k = k;
    b.ic1 = 0;
    b.ic2 = 0;
    const a = ((Math.max(-1, Math.min(1, pan)) + 1) * Math.PI) / 4;
    b.panL = Math.cos(a);
    b.panR = Math.sin(a);
    b.ph = 0;
    b.f = hz / sampleRate;
    b.fTo = (hzTo || hz) / sampleRate;
    b.fDec = decayPerSample(0.018);
  }

  /**
   * Ballistic glass break. { t, pan, width, shards, energy, settle }
   * One micro-chime per shard (2.5-11 kHz, random decay tail) plus clustered
   * floor-settle chimes as the pieces land and skip.
   */
  shatter(m) {
    const t0 = this.startFrame(m.t);
    const sr = sampleRate;
    const pan = m.pan || 0;
    const width = m.width === undefined ? 0.35 : m.width;
    const energy = Math.max(0.1, Math.min(1.5, m.energy === undefined ? 1 : m.energy));
    const shards = Math.max(4, Math.min(150, m.shards | 0 || 48));

    this.addBurst(t0, 0, 2600, 0.8, 0.27 * energy, 0.0003, 0.014, pan, 0);
    this.addBurst(t0 + 24, 1, 5600, 0.9, 0.19 * energy, 0.002, 0.075, pan - width * 0.4, 0);
    this.addBurst(t0 + 150, 1, 7800, 1.1, 0.135 * energy, 0.004, 0.11, pan + width * 0.4, 0);
    this.addBurst(t0, 2, 330, 1, 0.13 * energy, 0.001, 0.028, pan, 95);

    const grainAmp = 0.082 * energy / Math.sqrt(1 + shards / 40);
    for (let i = 0; i < shards; i++) {
      // dense at the impact, thinning out over about 300 ms
      const u = this.rand();
      const onset = u * u * 0.3;
      const hz = 2500 * Math.pow(4.4, this.rand());
      const tau = 0.006 + Math.pow(this.rand(), 2.2) * 0.075;
      const amp = grainAmp * (0.35 + this.rand() * 0.9) * (1 - onset * 1.8);
      this.addGrain(t0 + Math.floor(onset * sr), hz, amp, tau, pan + (this.rand() - 0.5) * 2 * width, 1.31 + this.rand() * 0.9);
    }
    const settle = m.settle === undefined ? Math.round(shards * 0.45) : m.settle | 0;
    let left = settle;
    while (left > 0) {
      let when = 0.34 + Math.pow(this.rand(), 1.4) * 0.95;
      let hz = 3300 * Math.pow(2.7, this.rand());
      let amp = grainAmp * (0.16 + this.rand() * 0.3) * (1.45 - when * 0.7);
      const where = pan + (this.rand() - 0.5) * 2.4 * width;
      const hops = Math.min(left, 1 + ((this.rand() * 3) | 0));
      for (let h = 0; h < hops; h++) {
        this.addGrain(t0 + Math.floor(when * sr), hz, amp, 0.018 + this.rand() * 0.085, where, 1.52 + this.rand() * 0.3);
        when += 0.028 + this.rand() * 0.055 / (h + 1);
        hz *= 1.01 + this.rand() * 0.04;
        amp *= 0.62;
      }
      left -= hops;
    }
  }

  /** Free-form grain shower for loose debris. { t, pan, width, count, lo, hi, span, tau, gain } */
  sprinkle(m) {
    const t0 = this.startFrame(m.t);
    const count = Math.max(1, Math.min(90, m.count | 0));
    const lo = m.lo || 3000;
    const ratio = (m.hi || 9000) / lo;
    for (let i = 0; i < count; i++) {
      const onset = this.rand() * (m.span || 0.25);
      const hz = lo * Math.pow(ratio, this.rand());
      const amp = (m.gain || 0.05) * (0.4 + this.rand() * 0.8);
      const tau = (m.tau || 0.03) * (0.3 + this.rand() * 1.4);
      this.addGrain(t0 + Math.floor(onset * sampleRate), hz, amp, tau, (m.pan || 0) + (this.rand() - 0.5) * 2 * (m.width || 0.3), 1.35 + this.rand() * 0.8);
    }
  }

  renderVoices(L, R, frames) {
    let live = 0;
    for (let i = 0; i < VOICE_SLOTS; i++) {
      const v = this.voices[i];
      if (!v.active) continue;
      live++;
      let offset = v.start - currentFrame;
      if (offset >= frames) continue;
      if (offset < 0) offset = 0;
      let { phA, phB, phS, fOff, gOff, eA, eS, phT, fT, eT, phK1, phK2, eK1, eK2, ne, lp, fcOff, att, kill, ic1, ic2 } = v;
      const { fEnd, dSweep, detune, gEnd, dGrit, dA, dS, fTEnd, dFT, dT, incK1, incK2, dK1, dK2, fcEnd, dFc } = v;
      const { a1, a2, a3, nk, panL, panR, nd, killDec, attInc } = v;
      const sat = VOICE.saturation;
      for (let n = offset; n < frames; n++) {
        if (att < 1) att = Math.min(1, att + attInc);
        // the zap: frequency and grit both start high and fall onto the note
        const fz = fEnd + fOff;
        fOff *= dSweep;
        const drive = gEnd + gOff;
        gOff *= dGrit;
        // soft-clipped sines, scaled so the peak stays at 1 whatever the drive
        const sa = Math.sin(TAU * phA);
        const sb = Math.sin(TAU * phB);
        const sub = Math.sin(TAU * phS);
        const gain = 1 + drive;
        let body = (sa * gain / (1 + drive * Math.abs(sa)) + 0.55 * sb * gain / (1 + drive * Math.abs(sb))) * (eA / 1.55)
          + sub * 3 / (1 + 2 * Math.abs(sub)) * eS;
        if (eK1 > 1e-5) {
          body += Math.sin(TAU * phK1) * eK1 + Math.sin(TAU * phK2) * eK2;
          phK1 += incK1;
          phK2 += incK2;
          eK1 *= dK1;
          eK2 *= dK2;
        }
        // a low-pass that closes over the strike (one pole; the coefficient is the usual 2*pi*fc/sr, capped)
        const alpha = (fcEnd + fcOff) * (TAU / sampleRate);
        fcOff *= dFc;
        lp += (alpha > 0.95 ? 0.95 : alpha) * (body - lp);
        let s = lp;
        if (eT > 1e-5) {
          s += Math.sin(TAU * phT) * eT;
          phT += fT / sampleRate;
          fT = fTEnd + (fT - fTEnd) * dFT;
          eT *= dT;
        }
        if (ne > 1e-5) {
          const x = this.rand() * 2 - 1;
          const v3 = x - ic2;
          const v1 = a1 * ic1 + a2 * v3;
          const v2 = ic2 + a2 * ic1 + a3 * v3;
          ic1 = 2 * v1 - ic1;
          ic2 = 2 * v2 - ic2;
          s += v1 * nk * ne;
          ne *= nd;
        }
        // soft clip: rounds off the strike's peaks so the body can be louder without eating headroom
        s /= 1 + sat * Math.abs(s);
        s *= att * kill;
        kill *= killDec;
        L[n] += s * panL;
        R[n] += s * panR;
        phA += fz / sampleRate;
        phB += (fz * detune) / sampleRate;
        phS += (fz * 0.5) / sampleRate;
        eA *= dA;
        eS *= dS;
      }
      v.phA = phA % 1; v.phB = phB % 1; v.phS = phS % 1; v.phT = phT % 1; v.phK1 = phK1 % 1; v.phK2 = phK2 % 1;
      v.fOff = fOff; v.gOff = gOff; v.eA = eA; v.eS = eS; v.fT = fT; v.eT = eT; v.eK1 = eK1; v.eK2 = eK2; v.ne = ne;
      v.lp = lp; v.fcOff = fcOff; v.att = att; v.kill = kill;
      v.ic1 = ic1; v.ic2 = ic2;
      if ((eA < 6e-5 && eS < 6e-5 && eT < 6e-5 && ne < 6e-5) || kill < 1e-3) v.active = false;
    }
    if (live > this.peakVoices) this.peakVoices = live;
  }

  renderGlass(L, R, frames) {
    if (this.grainCount > this.peakGrains) this.peakGrains = this.grainCount;
    if (this.grainCount > 0) {
      for (let i = 0; i < GRAIN_SLOTS; i++) {
        if (!this.gOn[i]) continue;
        let offset = this.gStart[i] - currentFrame;
        if (offset >= frames) continue;
        if (offset < 0) offset = 0;
        const c = this.gC[i];
        const r2 = this.gR2[i];
        const c2 = this.hC[i];
        const s2 = this.hR2[i];
        let y1 = this.gY1[i];
        let y2 = this.gY2[i];
        let z1 = this.hY1[i];
        let z2 = this.hY2[i];
        const gl = this.gL[i];
        const gr = this.gR[i];
        for (let n = offset; n < frames; n++) {
          const y = c * y1 - r2 * y2;
          const z = c2 * z1 - s2 * z2;
          y2 = y1; y1 = y;
          z2 = z1; z1 = z;
          const s = y + z;
          L[n] += s * gl;
          R[n] += s * gr;
        }
        this.gY1[i] = y1; this.gY2[i] = y2; this.hY1[i] = z1; this.hY2[i] = z2;
        this.gLife[i] -= frames - offset;
        if (this.gLife[i] <= 0) {
          this.gOn[i] = 0;
          this.gAmp[i] = 0;
          this.grainCount--;
        }
      }
    }
    for (let i = 0; i < BURST_SLOTS; i++) {
      const b = this.bursts[i];
      if (!b.on) continue;
      let offset = b.start - currentFrame;
      if (offset >= frames) continue;
      if (offset < 0) offset = 0;
      for (let n = offset; n < frames; n++) {
        if (b.att < 1) b.att = Math.min(1, b.att + b.attInc);
        let s;
        if (b.mode === 2) {
          s = Math.sin(TAU * b.ph);
          b.ph += b.f;
          b.f = b.fTo + (b.f - b.fTo) * b.fDec;
        } else {
          const x = this.rand() * 2 - 1;
          const v3 = x - b.ic2;
          const v1 = b.a1 * b.ic1 + b.a2 * v3;
          const v2 = b.ic2 + b.a2 * b.ic1 + b.a3 * v3;
          b.ic1 = 2 * v1 - b.ic1;
          b.ic2 = 2 * v2 - b.ic2;
          s = b.mode === 0 ? x - b.k * v1 - v2 : v1 * b.k * 1.8;
        }
        s *= b.env * b.att;
        b.env *= b.dec;
        L[n] += s * b.panL;
        R[n] += s * b.panR;
      }
      if (b.env < 5e-5) b.on = false;
    }
  }

  process(_inputs, outputs) {
    const ric = outputs[0];
    const glass = outputs[1];
    if (ric && ric.length) this.renderVoices(ric[0], ric[1] || ric[0], ric[0].length);
    if (glass && glass.length) this.renderGlass(glass[0], glass[1] || glass[0], glass[0].length);
    return this.alive;
  }
}

class BrickwallLimiterProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.ceiling = o.ceiling || 0.891;
    this.n = Math.max(8, Math.round((o.lookahead || 0.003) * sampleRate));
    this.releaseCoef = 1 - Math.exp(-1 / ((o.release || 0.13) * sampleRate));
    this.delayL = new Float32Array(this.n);
    this.delayR = new Float32Array(this.n);
    this.box = new Float64Array(this.n).fill(1);
    this.boxSum = this.n;
    this.pos = 0;
    this.index = 0;
    this.released = 1;
    // monotonic deque for the sliding-window minimum
    this.cap = this.n + 2;
    this.qVal = new Float64Array(this.cap);
    this.qIdx = new Float64Array(this.cap);
    this.head = 0;
    this.size = 0;
    this.meterIn = 0;
    this.meterGain = 1;
    this.meterFrames = 0;
    this.alive = true;
    this.port.onmessage = (ev) => {
      if (ev.data && ev.data.k === 'dispose') this.alive = false;
    };
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const out = outputs[0];
    if (!out || !out.length) return this.alive;
    const outL = out[0];
    const outR = out[1] || out[0];
    const inL = input && input[0];
    const inR = input && (input[1] || input[0]);
    const n = this.n;
    const cap = this.cap;
    const ceiling = this.ceiling;
    for (let i = 0; i < outL.length; i++) {
      let l = inL ? inL[i] : 0;
      let r = inR ? inR[i] : 0;
      if (!Number.isFinite(l)) l = 0;
      if (!Number.isFinite(r)) r = 0;
      const peak = Math.max(Math.abs(l), Math.abs(r));
      if (peak > this.meterIn) this.meterIn = peak;
      const need = peak > ceiling ? ceiling / peak : 1;

      while (this.size > 0 && this.qVal[(this.head + this.size - 1) % cap] >= need) this.size--;
      const tail = (this.head + this.size) % cap;
      this.qVal[tail] = need;
      this.qIdx[tail] = this.index;
      this.size++;
      while (this.qIdx[this.head] <= this.index - n) {
        this.head = (this.head + 1) % cap;
        this.size--;
      }
      const floor = this.qVal[this.head];
      this.released = Math.min(floor, this.released + (1 - this.released) * this.releaseCoef);

      const pos = this.pos;
      this.boxSum += this.released - this.box[pos];
      this.box[pos] = this.released;
      this.delayL[pos] = l;
      this.delayR[pos] = r;
      const next = pos + 1 === n ? 0 : pos + 1;
      let gain = this.boxSum / n;
      if (gain > 1) gain = 1;
      if (gain < this.meterGain) this.meterGain = gain;
      let yl = this.delayL[next] * gain;
      let yr = this.delayR[next] * gain;
      yl = yl > ceiling ? ceiling : yl < -ceiling ? -ceiling : yl;
      yr = yr > ceiling ? ceiling : yr < -ceiling ? -ceiling : yr;
      outL[i] = yl;
      outR[i] = yr;
      this.pos = next;
      this.index++;
      if (next === 0) {
        // shed accumulated floating-point drift once per window
        let sum = 0;
        for (let k = 0; k < n; k++) sum += this.box[k];
        this.boxSum = sum;
      }
    }
    this.meterFrames += outL.length;
    if (this.meterFrames >= sampleRate * 0.25) {
      this.port.postMessage({ k: 'meter', inPeak: this.meterIn, minGain: this.meterGain });
      this.meterFrames = 0;
      this.meterIn = 0;
      this.meterGain = 1;
    }
    return this.alive;
  }
}

registerProcessor('vecshot-ricochet', RicochetSynthProcessor);
registerProcessor('vecshot-limiter', BrickwallLimiterProcessor);
