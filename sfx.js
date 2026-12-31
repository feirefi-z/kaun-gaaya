// Tiny synthesized sound effects, so there is nothing to download.

let ctx;
export const sound = { muted: false };

function tone(freq, at, length, type = "triangle", level = 0.12) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(level, ctx.currentTime + at);
  gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + at + length);
  osc.connect(gain).connect(ctx.destination);
  osc.start(ctx.currentTime + at);
  osc.stop(ctx.currentTime + at + length);
}

const TUNES = {
  right: [[660, 0, 0.12], [880, 0.1, 0.12], [1320, 0.2, 0.25]],
  wrong: [[220, 0, 0.18, "sawtooth", 0.06]],
  tick: [[1000, 0, 0.05, "square", 0.04]],
  out: [[330, 0, 0.2], [247, 0.18, 0.2], [165, 0.36, 0.4]],
  win: [[523, 0, 0.15], [659, 0.14, 0.15], [784, 0.28, 0.15], [1047, 0.42, 0.5]],
  join: [[880, 0, 0.08]],
};

export function play(name) {
  if (sound.muted) return;
  try {
    ctx ??= new AudioContext();
    if (ctx.state === "suspended") ctx.resume();
    for (const note of TUNES[name]) tone(...note);
  } catch {
    // no audio available: the game is still playable
  }
}
