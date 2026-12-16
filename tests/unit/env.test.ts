import { afterEach, describe, expect, it } from "vitest";
import { envInt, envNumber } from "../../src/utils/env";

describe("env settings", () => {
  afterEach(() => { delete process.env.ORBIT_TEST_N; });

  it("uses the default when unset or empty", () => {
    expect(envInt("ORBIT_TEST_N", 7)).toBe(7);
    process.env.ORBIT_TEST_N = "  ";
    expect(envInt("ORBIT_TEST_N", 7)).toBe(7);
  });

  it("reads valid values", () => {
    process.env.ORBIT_TEST_N = " 12 ";
    expect(envInt("ORBIT_TEST_N", 7)).toBe(12);
    process.env.ORBIT_TEST_N = "0.5";
    expect(envNumber("ORBIT_TEST_N", 1)).toBe(0.5);
  });

  it.each(["two", "1.5", "-1", "Infinity", "12abc"])("rejects %j for an integer, naming the variable", (raw) => {
    process.env.ORBIT_TEST_N = raw;
    expect(() => envInt("ORBIT_TEST_N", 7)).toThrow(/ORBIT_TEST_N must be a whole number/);
  });

  it("enforces a minimum", () => {
    process.env.ORBIT_TEST_N = "0";
    expect(() => envInt("ORBIT_TEST_N", 20, 1)).toThrow(/at least 1/);
  });
});
