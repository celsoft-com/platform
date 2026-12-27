import { describe, expect, it } from "vitest";
import { size, sizeBeside } from "./size.js";

const MB = 1024 * 1024;

describe("sizes people read", () => {
  it("counts in the unit that fits, never 1024 of one", () => {
    expect([0, 1, 1023, 1024, 1536, MB - 1, MB, 5_000_000, 146_800_640, 1024 * MB].map(size)).toEqual(["0 bytes", "1 byte", "1023 bytes", "1 KB", "1.5 KB", "1 MB", "1 MB", "4.77 MB", "140 MB", "1 GB"]);
  });

  it("says by how much two sizes differ when both would read the same", () => {
    const limit = 100 * MB;
    expect(sizeBeside(140 * MB, limit)).toBe("140 MB");
    expect(sizeBeside(limit + 1, limit)).toBe("100 MB and 1 byte");
    expect(sizeBeside(limit + 4096, limit)).toBe("100 MB and 4 KB");
    expect(sizeBeside(limit - 1, limit)).toBe("1 byte less than 100 MB");
    for (let over = 1; over < 40 * MB; over = over * 3 + 1) expect(sizeBeside(limit + over, limit)).not.toBe(size(limit));
  });
});
