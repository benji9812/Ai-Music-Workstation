import { describe, expect, it } from "vitest";
import { ENDPOINT, ISOLATED_ORIGIN, LIBRARY_ORIGIN, resolveDeployment } from "./deployment";

const base = { project: ISOLATED_ORIGIN, development: false };
const preview = { ...base, previewApi: ENDPOINT, catalog: "true" };

describe("workspace isolation before auth", () => {
  it("uses only the matching preview pair", () => {
    expect(resolveDeployment(preview)?.mode).toBe("preview");
    expect(resolveDeployment({ ...preview, catalog: "false" })?.mode).toBe("preview");
  });

  it.each([
    { ...preview, project: LIBRARY_ORIGIN },
    { ...preview, previewApi: ENDPOINT + "/" },
    { ...preview, previewApi: undefined },
    { ...preview, gateway: "https://api.example.test" },
    { ...preview, recovery: "true" },
    { ...preview, catalog: "yes" },
    { ...base, recovery: "true" },
    { ...base, project: LIBRARY_ORIGIN, development: true },
    base,
  ])("blocks invalid or mixed settings", settings => {
    expect(resolveDeployment(settings)).toBeNull();
  });

  it("keeps the explicit library view separate", () => {
    expect(resolveDeployment({ ...base, project: LIBRARY_ORIGIN, recovery: "true" })?.mode)
      .toBe("recovery");
  });

  it("allows local development and an explicit HTTPS gateway", () => {
    expect(resolveDeployment({ ...base, development: true })?.gateway).toBe("http://localhost:5082");
    expect(resolveDeployment({ ...base, gateway: "https://api.example.test/" })?.gateway)
      .toBe("https://api.example.test");
  });

  it.each(["https://retired.azurewebsites.net", "https://name@api.example.test",
    "http://api.example.test", "https://api.example.test/path", "http://localhost:5082"])(
    "blocks invalid deployed gateway %s", gateway => {
      expect(resolveDeployment({ ...base, gateway })).toBeNull();
    },
  );
});
