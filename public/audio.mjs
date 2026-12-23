/**
 * TCQ Original Web Audio API Synthesizer
 * Zero copyrighted audio files. Pure procedural Web Audio tones.
 */

const STORAGE_KEY = "tcq_audio_muted";
let audioCtx = null;
let muted = readStoredMute();

function readStoredMute() {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function getAudioContext() {
  if (typeof window === "undefined") return null;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) {
    audioCtx = new Ctx();
  }
  if (audioCtx.state === "suspended") {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

export function isMuted() {
  return muted;
}

export function setMuted(nextMuted) {
  muted = Boolean(nextMuted);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(STORAGE_KEY, muted ? "1" : "0");
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
  return muted;
}

export function toggleMuted() {
  return setMuted(!muted);
}

export function unlockAudio() {
  const ctx = getAudioContext();
  if (ctx && ctx.state === "suspended") {
    ctx.resume().catch(() => {});
  }
}

/**
 * Crisp "friend online" chime: warm ascending fifth (D5 -> A5) with soft bell decay.
 */
export function playOnlineChime() {
  if (muted) return;
  const ctx = getAudioContext();
  if (!ctx) return;

  const now = ctx.currentTime;
  const notes = [
    { freq: 587.33, start: 0, dur: 0.19, peak: 0.085 },
    { freq: 880.0, start: 0.095, dur: 0.28, peak: 0.095 }
  ];

  for (const n of notes) {
    const osc = ctx.createOscillator();
    const harm = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = "sine";
    osc.frequency.setValueAtTime(n.freq, now + n.start);

    harm.type = "triangle";
    harm.frequency.setValueAtTime(n.freq * 2, now + n.start);

    const harmGain = ctx.createGain();
    harmGain.gain.setValueAtTime(0.18, now + n.start);

    gain.gain.setValueAtTime(0.0001, now + n.start);
    gain.gain.exponentialRampToValueAtTime(n.peak, now + n.start + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);

    osc.connect(gain);
    harm.connect(harmGain);
    harmGain.connect(gain);
    gain.connect(ctx.destination);

    osc.start(now + n.start);
    harm.start(now + n.start);
    osc.stop(now + n.start + n.dur + 0.02);
    harm.stop(now + n.start + n.dur + 0.02);
  }
}

/**
 * Original two-tone "CQ knock" radio pulse chime:
 * Two crisp percussive knocks paired with warm amber radio resonance.
 */
export function playKnockChime() {
  if (muted) return;
  const ctx = getAudioContext();
  if (!ctx) return;

  const now = ctx.currentTime;
  const pulses = [
    { base: 523.25, over: 1046.5, start: 0.0, dur: 0.12, peak: 0.12 },
    { base: 659.25, over: 1318.5, start: 0.135, dur: 0.22, peak: 0.14 }
  ];

  for (const p of pulses) {
    const osc = ctx.createOscillator();
    const overOsc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = "triangle";
    osc.frequency.setValueAtTime(p.base * 1.04, now + p.start);
    osc.frequency.exponentialRampToValueAtTime(p.base, now + p.start + 0.022);

    overOsc.type = "sine";
    overOsc.frequency.setValueAtTime(p.over, now + p.start);

    filter.type = "lowpass";
    filter.frequency.setValueAtTime(2400, now + p.start);
    filter.frequency.exponentialRampToValueAtTime(950, now + p.start + p.dur);

    const overGain = ctx.createGain();
    overGain.gain.setValueAtTime(0.32, now + p.start);

    gain.gain.setValueAtTime(0.0001, now + p.start);
    gain.gain.exponentialRampToValueAtTime(p.peak, now + p.start + 0.006);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + p.start + p.dur);

    osc.connect(filter);
    overOsc.connect(overGain);
    overGain.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);

    osc.start(now + p.start);
    overOsc.start(now + p.start);
    osc.stop(now + p.start + p.dur + 0.02);
    overOsc.stop(now + p.start + p.dur + 0.02);
  }
}

/**
 * Subtle paper-note send tick: soft low-volume tactile click for silent notes.
 */
export function playNoteTick() {
  if (muted) return;
  const ctx = getAudioContext();
  if (!ctx) return;

  const now = ctx.currentTime;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();

  osc.type = "sine";
  osc.frequency.setValueAtTime(420, now);
  osc.frequency.exponentialRampToValueAtTime(240, now + 0.038);

  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(0.045, now + 0.004);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.042);

  osc.connect(gain);
  gain.connect(ctx.destination);

  osc.start(now);
  osc.stop(now + 0.05);
}
