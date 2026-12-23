import { describe, expect, it } from "vitest";
import { pitchSettings } from "./pitch";

describe("variable delay pitch", () => {
  it.each([-12, -3, 0, 3, 12])("maps %i semitones to the requested frequency ratio", steps => {
    const { descending, cyclesPerSecond } = pitchSettings(steps);
    const slope = (descending ? -1 : 1) * cyclesPerSecond * 0.1;
    expect(1 - slope).toBeCloseTo(2 ** (steps / 12), 8);
  });

  it.each([-13, 13, 0.5, NaN])("rejects out-of-range or invalid steps", value => {
    expect(() => pitchSettings(value)).toThrow(RangeError);
  });
});
