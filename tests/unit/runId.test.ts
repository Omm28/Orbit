import { describe, expect, it } from "vitest";
import { runId, slugify } from "../../src/utils/runId";

describe("run naming", () => {
  it("slugifies task text for file names", () => {
    expect(slugify("Find the Price of the Laptop!")).toBe("find_the_price_of_the_laptop");
    expect(slugify("  ../../etc/passwd  ")).toBe("etc_passwd");
    expect(slugify("€€€")).toBe("run");
  });

  it("caps the length without leaving a trailing underscore", () => {
    const s = slugify("word ".repeat(30), 12);
    expect(s.length).toBeLessThanOrEqual(12);
    expect(s.endsWith("_")).toBe(false);
  });

  it("starts with a file-name-safe timestamp, so names sort by time", () => {
    expect(runId("Go", new Date(Date.UTC(2026, 11, 16, 18, 24, 17, 65)))).toBe("2026-12-16T18-24-17-065Z_go");
  });
});
