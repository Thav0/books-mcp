// The one number format of the parts. The screen has its own formats in ui/src/lib, which the kit does not import,
// so that a part can be shown anywhere.
export function count(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 3 });
}
