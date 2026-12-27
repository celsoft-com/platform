// File sizes as people read them, 1024 bytes to a KB, as the limits themselves are counted.
// Exported as @celsoft/platform/size, for browsers too, so it imports nothing.

const UNITS = ["KB", "MB", "GB"];
const rounded = (n: number) => Number(n.toFixed(2));

export function size(bytes: number): string {
  if (bytes < 1024) return bytes === 1 ? "1 byte" : `${bytes} bytes`;
  let n = bytes / 1024;
  let unit = 0;
  while (rounded(n) >= 1024 && unit < UNITS.length - 1) {
    n /= 1024;
    unit++;
  }
  return `${rounded(n)} ${UNITS[unit]}`;
}

// A size said beside another, such as a limit it is over: where both would read the same, by how much they differ.
export function sizeBeside(bytes: number, other: number): string {
  if (bytes === other || size(bytes) !== size(other)) return size(bytes);
  return bytes > other ? `${size(other)} and ${size(bytes - other)}` : `${size(other - bytes)} less than ${size(other)}`;
}
