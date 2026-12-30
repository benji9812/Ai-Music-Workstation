import { calculateStemGain } from "../mixerGain";
import { createPitchGraph } from "./pitch";

export type ExportChannel = { name: string; url: string; gain: number };

export function exportChannels(
  elements: Record<string, HTMLAudioElement>,
  volumes: Record<string, number>,
  mutes: Record<string, boolean>,
  solos: Record<string, boolean>,
  masterVolume: number,
): ExportChannel[] {
  const active = Object.entries(elements).filter(([, audio]) => Boolean(audio.getAttribute("src")));
  const hasSolo = active.some(([name]) => Boolean(solos[name]));
  return active.map(([name, audio]) => ({
    name, url: audio.src,
    gain: calculateStemGain(volumes[name] ?? 80, masterVolume, Boolean(mutes[name]), Boolean(solos[name]), hasSolo),
  }));
}

type FetchAudio = (url: string) => Promise<Response>;

export async function renderExportMix(
  channels: ExportChannel[],
  transpose: number,
  fetchAudio: FetchAudio,
): Promise<ArrayBuffer> {
  if (!channels.length) throw new Error("No active audio to export.");
  const decoder = new AudioContext();
  let buffers: AudioBuffer[];
  try {
    buffers = await Promise.all(channels.map(async ({ url }) => {
      const response = await fetchAudio(url);
      if (!response.ok) throw new Error("A selected audio track could not be loaded.");
      return decoder.decodeAudioData(await response.arrayBuffer());
    }));
  } finally {
    await decoder.close();
  }
  const sampleRate = buffers[0].sampleRate;
  const length = Math.max(...buffers.map(buffer => buffer.length));
  const offline = new OfflineAudioContext(2, length, sampleRate);
  // Reuse the live pitch effect in the offline graph. Pitch changes do not
  // alter the duration, and the export deliberately uses the original tempo.
  const destination = transpose === 0 ? offline.destination : (() => {
    const pitch = createPitchGraph(offline);
    pitch.setPitch(transpose, true);
    return pitch.input;
  })();
  buffers.forEach((buffer, index) => {
    const source = offline.createBufferSource();
    source.buffer = buffer;
    const gain = offline.createGain();
    gain.gain.value = channels[index].gain;
    source.connect(gain).connect(destination);
    source.start(0);
  });
  return encodeWav(await offline.startRendering());
}

// ── WAV encoder ──────────────────────────────────────────────────────────
// Converts a rendered AudioBuffer into a 16-bit PCM WAV ArrayBuffer.
export function encodeWav(buffer: AudioBuffer): ArrayBuffer {
  const numChannels = buffer.numberOfChannels;
  const sampleRate = buffer.sampleRate;
  const numFrames = buffer.length;
  const bytesPerSample = 2; // 16-bit
  const dataLength = numFrames * numChannels * bytesPerSample;
  const wavBuf = new ArrayBuffer(44 + dataLength);
  const view = new DataView(wavBuf);

  const str = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++)
      view.setUint8(offset + i, s.charCodeAt(i));
  };

  str(0, "RIFF");
  view.setUint32(4, 36 + dataLength, true);
  str(8, "WAVE");
  str(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * bytesPerSample, true);
  view.setUint16(32, numChannels * bytesPerSample, true);
  view.setUint16(34, 16, true);
  str(36, "data");
  view.setUint32(40, dataLength, true);

  const channels = Array.from({ length: numChannels }, (_, i) => buffer.getChannelData(i));
  let offset = 44;
  for (let i = 0; i < numFrames; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const sample = Math.max(-1, Math.min(1, channels[ch][i]));
      view.setInt16(
        offset,
        sample < 0 ? sample * 0x8000 : sample * 0x7fff,
        true,
      );
      offset += 2;
    }
  }
  return wavBuf;
}
// ─────────────────────────────────────────────────────────────────────────

