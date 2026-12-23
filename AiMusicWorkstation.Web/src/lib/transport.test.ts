import { describe, expect, it, vi } from "vitest";
import { activeChannels, alignChannels, playChannels, setSpeed } from "./transport";

function channel(time: number, src = "test.wav") {
  return {
    currentTime: time, readyState: 4, paused: false, seeking: false,
    getAttribute: () => src, play: vi.fn().mockResolvedValue(undefined), pause: vi.fn(),
  } as unknown as HTMLAudioElement;
}

describe("shared playback controls", () => {
  it("only starts loaded channels and preserves pitch at the selected speed", async () => {
    const vocals = channel(0), bass = channel(0), other = channel(0, "");
    await playChannels(activeChannels({ vocals, bass, other }), 0.75);
    for (const track of [vocals, bass]) {
      expect(track.playbackRate).toBe(0.75);
      expect(track.preservesPitch).toBe(true);
      expect(track.play).toHaveBeenCalledOnce();
    }
    expect(other.play).not.toHaveBeenCalled();
    expect(() => setSpeed([bass], NaN)).toThrow();
  });

  it("corrects drift in source seconds without seeking a buffering track", () => {
    const lead = channel(52), behind = channel(51.93), close = channel(52.005);
    const loading = Object.assign(channel(0), { readyState: 1 });
    alignChannels([lead, behind, close, loading]);
    expect([behind.currentTime, close.currentTime, loading.currentTime]).toEqual([52, 52.005, 0]);
  });

  it("pauses the whole mix if one media element rejects playback", async () => {
    const vocals = channel(0), bass = channel(0);
    vi.mocked(bass.play).mockRejectedValueOnce(new Error("expired"));
    await expect(playChannels([vocals, bass], 1)).rejects.toThrow("expired");
    expect(vocals.pause).toHaveBeenCalledOnce();
    expect(bass.pause).toHaveBeenCalledOnce();
  });
});
