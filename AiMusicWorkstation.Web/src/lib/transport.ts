// All media clocks are in source seconds, including after a speed change.
export function activeChannels(channels: Record<string, HTMLAudioElement>) {
  return Object.values(channels).filter(audio => Boolean(audio.getAttribute("src")));
}

export function setSpeed(channels: HTMLAudioElement[], rate: number) {
  if (!Number.isFinite(rate) || rate < 0.5 || rate > 1.5) throw new RangeError("Invalid speed");
  for (const audio of channels) {
    audio.preservesPitch = true;
    audio.defaultPlaybackRate = rate;
    audio.playbackRate = rate;
  }
}

export function alignChannels(channels: HTMLAudioElement[]) {
  const [lead, ...rest] = channels;
  if (!lead || lead.paused || lead.seeking || lead.readyState < 3) return;
  const time = lead.currentTime;
  for (const audio of rest) {
    if (!audio.paused && !audio.seeking && audio.readyState >= 3 &&
        Math.abs(audio.currentTime - time) > 0.04) audio.currentTime = time;
  }
}

export async function playChannels(channels: HTMLAudioElement[], rate: number) {
  if (!channels.length) throw new Error("Missing audio");
  setSpeed(channels, rate);
  try {
    await Promise.all(channels.map(audio => audio.play()));
  } catch (error) {
    for (const audio of channels) audio.pause();
    throw error;
  }
}
