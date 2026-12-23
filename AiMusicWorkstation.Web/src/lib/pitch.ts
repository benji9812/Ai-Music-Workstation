// A variable delay reads the input at 1 - d(delay)/dt. Two delay taps
// half a cycle apart let the silent tap wrap while the other carries the mix.
const windowSeconds = 0.1;

export function pitchSettings(semitones: number) {
  if (!Number.isInteger(semitones) || Math.abs(semitones) > 12) {
    throw new RangeError("Pitch must be within one octave");
  }
  const slope = 1 - 2 ** (semitones / 12);
  return {
    descending: slope < 0, // A falling delay raises the pitch.
    cyclesPerSecond: Math.abs(slope) / windowSeconds,
  };
}

export function createPitchBus(context: AudioContext) {
  const input = context.createGain();
  const dry = context.createGain();
  const wet = context.createGain();
  wet.gain.value = 0;
  input.connect(dry).connect(context.destination);
  wet.connect(context.destination);

  // The stereo control buffer holds a one-second ramp and a Hann envelope.
  // Both are rendered by the audio clock independently of UI scheduling.
  const length = context.sampleRate;
  const control = context.createBuffer(2, length, length);
  const ramp = control.getChannelData(0);
  const envelope = control.getChannelData(1);
  for (let i = 0; i < length; i++) {
    ramp[i] = i / length;
    envelope[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / length);
  }

  const start = context.currentTime + 0.01;
  const taps = [0, 0.5].map(offset => {
    const source = context.createBufferSource();
    source.buffer = control;
    source.loop = true;
    const split = context.createChannelSplitter(2);
    const depth = context.createGain();
    const delay = context.createDelay(0.25);
    const fade = context.createGain();
    fade.gain.value = 0;
    source.connect(split);
    split.connect(depth, 0);
    depth.connect(delay.delayTime);
    split.connect(fade.gain, 1);
    input.connect(delay).connect(fade).connect(wet);
    source.start(start, offset);
    return { source, split, depth, delay, fade };
  });

  function setPitch(steps: number) {
    const { descending, cyclesPerSecond } = pitchSettings(steps);
    const now = context.currentTime;
    for (const { source, delay, depth } of taps) {
      source.playbackRate.setValueAtTime(cyclesPerSecond, now);
      delay.delayTime.setValueAtTime(descending ? windowSeconds : 0, now);
      depth.gain.setValueAtTime(descending ? -windowSeconds : windowSeconds, now);
    }
    dry.gain.setTargetAtTime(steps === 0 ? 1 : 0, now, 0.005);
    wet.gain.setTargetAtTime(steps === 0 ? 0 : 1, now, 0.005);
  }

  return {
    input, setPitch, resume: () => context.resume(),
    dispose() {
      for (const tap of taps) {
        tap.source.stop();
        Object.values(tap).forEach(node => node.disconnect());
      }
      input.disconnect();
      dry.disconnect();
      wet.disconnect();
      void context.close();
    },
  };
}
