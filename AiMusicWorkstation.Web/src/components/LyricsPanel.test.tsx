// @vitest-environment jsdom
import {act, cleanup, fireEvent, render, screen} from "@testing-library/react";
import {afterEach, describe, expect, it, vi} from "vitest";
import {activeLyricIndex, formatTimestamp, LyricsPanel} from "./LyricsPanel";
const lines=[{start:1.125,end:2.5,text:"Synthetic first line"},{start:2.5,end:4,text:"Synthetic second line"}];
afterEach(()=>{cleanup();vi.useRealTimers();vi.restoreAllMocks();});
describe("timed lyric panel",()=>{
  it("formats millisecond timestamps and uses half-open timed lines",()=>{
    expect(formatTimestamp(61.125)).toBe("01:01.125");
    expect(activeLyricIndex(lines,2.5)).toBe(1);
    expect(activeLyricIndex(lines,4)).toBe(-1);
  });
  it("seeks while paused or playing and temporarily respects manual scroll",()=>{
    vi.useFakeTimers();
    const seek=vi.fn();
    const props={lines, songKey:"fixture",emptyMessage:"Unavailable",onSeek:seek};
    const view=render(<LyricsPanel {...props} time={1.2} playing={false}/>);
    const first=screen.getByRole("button",{name:/Synthetic first line/});
    const second=screen.getByRole("button",{name:/Synthetic second line/});
    expect(first.getAttribute("aria-current")).toBe("true");
    fireEvent.click(second);expect(seek).toHaveBeenLastCalledWith(2.5);
    view.rerender(<LyricsPanel {...props} time={2.6} playing={true}/>);
    expect(second.getAttribute("aria-current")).toBe("true");
    fireEvent.wheel(screen.getByLabelText("Timed lyrics"),{deltaY:-90});
    expect(screen.getByRole("button",{name:"Follow playback"})).toBeTruthy();
    act(()=>{vi.advanceTimersByTime(5000);});
    expect(screen.queryByRole("button",{name:"Follow playback"})).toBeNull();
    fireEvent.click(first);expect(seek).toHaveBeenLastCalledWith(1.125);
  });
});
