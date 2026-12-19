import { describe, it, expect } from "vitest";
import { diffVersions, syncPeriodFilter } from "./sync";

describe("diffVersions", () => {
  it("fetches new and changed ids, archives removed ones, skips unchanged", () => {
    const { changed, removed } = diffVersions(
      [
        { id: "1", version: 10 }, // ongewijzigd
        { id: "2", version: 21 }, // gewijzigd (was 20)
        { id: "3", version: 1 }, // nieuw
      ],
      { "1": 10, "2": 20, "4": 5 },
    );
    expect(changed).toEqual(["2", "3"]);
    expect(removed).toEqual(["4"]);
  });

  it("treats everything as new on the first sync", () => {
    const { changed, removed } = diffVersions([{ id: "a", version: 1 }, { id: "b", version: 1 }], {});
    expect(changed).toEqual(["a", "b"]);
    expect(removed).toEqual([]);
  });
});

describe("syncPeriodFilter", () => {
  it("covers the previous and current fiscal year", () => {
    expect(syncPeriodFilter(new Date("2026-12-19T10:00:00Z"))).toBe("period:20250101..20261231");
  });
});
