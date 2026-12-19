import { describe, it, expect } from "vitest";
import { computeIbTrend } from "./ib-trend";

const now = new Date("2026-12-19T12:00:00Z");

describe("computeIbTrend", () => {
  it("returns null without snapshots", () => {
    expect(computeIbTrend([], now)).toBeNull();
  });

  it("compares the latest snapshot with the last one before this month", () => {
    const trend = computeIbTrend(
      [
        { estimated_income_tax: "9000", created_at: "2026-10-30T10:00:00Z" },
        { estimated_income_tax: "9800.50", created_at: "2026-11-28T10:00:00Z" },
        { estimated_income_tax: "10400", created_at: "2026-12-02T10:00:00Z" },
        { estimated_income_tax: "11050.25", created_at: "2026-12-18T10:00:00Z" },
      ],
      now,
    )!;
    expect(trend.current).toBe(11050.25);
    expect(trend.previousMonth).toBe(9800.5);
    expect(trend.delta).toBe(1249.75);
    expect(trend.direction).toBe("up");
    expect(trend.asOf).toBe("2026-12-18T10:00:00Z");
  });

  it("treats tiny changes as flat and decreases as down", () => {
    const flat = computeIbTrend(
      [
        { estimated_income_tax: 5000, created_at: "2026-11-15T10:00:00Z" },
        { estimated_income_tax: 5010, created_at: "2026-12-10T10:00:00Z" },
      ],
      now,
    )!;
    expect(flat.direction).toBe("flat");

    const down = computeIbTrend(
      [
        { estimated_income_tax: 5000, created_at: "2026-11-15T10:00:00Z" },
        { estimated_income_tax: 4200, created_at: "2026-12-10T10:00:00Z" },
      ],
      now,
    )!;
    expect(down.direction).toBe("down");
    expect(down.delta).toBe(-800);
  });

  it("has no delta in the first month or across a year boundary", () => {
    const firstMonth = computeIbTrend([{ estimated_income_tax: 3000, created_at: "2026-12-05T10:00:00Z" }], now)!;
    expect(firstMonth.delta).toBeNull();
    expect(firstMonth.direction).toBe("unknown");

    const january = computeIbTrend(
      [
        { estimated_income_tax: 12000, created_at: "2026-12-20T10:00:00Z" },
        { estimated_income_tax: 900, created_at: "2027-01-10T10:00:00Z" },
      ],
      new Date("2027-01-15T12:00:00Z"),
    )!;
    expect(january.previousMonth).toBeNull();
  });
});
