// Ringtone, ringback and busy tones generated with the Web Audio API, so the app needs no
// audio files. Browsers only allow audio after a user gesture, so unlockAudio() is called
// on the first click/keypress (see app.js).

let ctx = null;
let current = null;

function audioCtx() {
  if (!ctx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    ctx = new Ctx();
  }
  return ctx;
}

export function unlockAudio() {
  const c = audioCtx();
  if (c && c.state === 'suspended') c.resume().catch(() => {});
}

/** Plays one burst of the given frequencies starting at `at` (AudioContext time). */
function burst(c, freqs, at, duration, volume, nodes) {
  const gain = c.createGain();
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(volume, at + 0.02);
  gain.gain.setValueAtTime(volume, at + duration - 0.03);
  gain.gain.linearRampToValueAtTime(0, at + duration);
  gain.connect(c.destination);
  for (const f of freqs) {
    const osc = c.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = f;
    osc.connect(gain);
    osc.start(at);
    osc.stop(at + duration + 0.01);
    nodes.push(osc);
  }
  nodes.push(gain);
}

/**
 * Repeats `pattern` (list of [freqs, onSeconds, offSeconds]) every cycle until stopped,
 * or `repeat` times.
 */
function play(pattern, volume, repeat = Infinity) {
  stopTone();
  const c = audioCtx();
  if (!c) return;
  if (c.state === 'suspended') c.resume().catch(() => {});
  const nodes = [];
  const cycle = pattern.reduce((s, [, on, off]) => s + on + off, 0);
  let count = 0;
  const schedule = () => {
    if (count >= repeat) {
      stopTone();
      return;
    }
    count += 1;
    let t = c.currentTime + 0.05;
    for (const [freqs, on, off] of pattern) {
      burst(c, freqs, t, on, volume, nodes);
      t += on + off;
    }
    // Drop references to nodes that have finished.
    if (nodes.length > 60) nodes.splice(0, nodes.length - 30);
  };
  schedule();
  const timer = setInterval(schedule, cycle * 1000);
  current = { timer, nodes };
}

export function stopTone() {
  if (!current) return;
  clearInterval(current.timer);
  const c = audioCtx();
  for (const n of current.nodes) {
    try {
      if (n.stop) n.stop(c ? c.currentTime : 0);
      n.disconnect();
    } catch { /* already stopped */ }
  }
  current = null;
}

export const tones = {
  /** Incoming call: two quick chirps, then a pause. */
  ring: () => play([[[659, 880], 0.35, 0.15], [[659, 880], 0.35, 2.0]], 0.18),
  /** Outgoing call waiting for answer (classic ringback). */
  ringback: () => play([[[440, 480], 1.6, 3.4]], 0.06),
  /** Busy / failed. */
  busy: () => play([[[480, 620], 0.35, 0.35]], 0.08, 4),
  /** Short beep when the call ends. */
  ended: () => play([[[425], 0.18, 0.12], [[350], 0.25, 0.1]], 0.08, 1),
  stop: stopTone,
};
