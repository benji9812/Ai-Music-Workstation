import { describe, expect, it } from "vitest";
import { exportChannels, encodeWav } from "./exportMix";

const track = (src: string): HTMLAudioElement => ({
  src, getAttribute: (name: string) => name === "src" ? src || null : null,
} as HTMLAudioElement);

describe("selected mix export", () => {
  const tracks = { vocals: track("blob:voice"), bass: track("blob:bass"), drums: track("") };
  it("only includes loaded tracks and ignores a solo flag from an inactive track", () => {
    expect(exportChannels(tracks, {vocals: 50, bass: 80}, {}, {drums: true}, 50)).toEqual([
      {name: "vocals", url: "blob:voice", gain: 0.25},
      {name: "bass", url: "blob:bass", gain: 0.4},
    ]);
  });
  it("honors solo and mute together", () => {
    expect(exportChannels(tracks, {}, {vocals: true}, {vocals: true, bass: true}, 100)
      .map(channel => channel.gain)).toEqual([0, 0.8]);
    expect(exportChannels(tracks, {}, {}, {vocals: true}, 100)
      .map(channel => channel.gain)).toEqual([0.8, 0]);
  });
  it("writes a valid interleaved stereo PCM16 WAV", () => {
    const buffer = {
      numberOfChannels: 2, sampleRate: 44100, length: 2,
      getChannelData: (index: number) => index ? new Float32Array([0.5, 0]) : new Float32Array([-1, 1]),
    } as AudioBuffer;
    const wav = new DataView(encodeWav(buffer));
    expect(wav.byteLength).toBe(52);
    expect(wav.getUint16(22, true)).toBe(2);
    expect(wav.getUint32(24, true)).toBe(44100);
    expect(wav.getUint32(40, true)).toBe(8);
    expect([44,46,48,50].map(offset => wav.getInt16(offset,true))).toEqual([-32768,16383,32767,0]);
  });
});
