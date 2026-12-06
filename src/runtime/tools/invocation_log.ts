import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function secretLooking(key: string): boolean {
  return /(^|[_-])(token|secret|password|passwd|api[_-]?key|credential|authorization|bearer)([_-]|$)/iu.test(key);
}
export function redactArgv(args: string[]): string[] {
  let redactNext = false;
  return args.map(arg => {
    if (redactNext) {
      redactNext = false;
      return "<redacted>";
    }
    const key = arg.split("=", 1)[0]!;
    if (!secretLooking(key)) return arg;
    redactNext = !arg.includes("=");
    return redactNext ? arg : `${key}=<redacted>`;
  });
}

export function recordInvocationInput(indexPath: string, input: object): string {
  const dir = dirname(indexPath);
  mkdirSync(dir, { recursive: true });
  let count = 0;
  try { count = readFileSync(indexPath, "utf8").split("\n").length - 1; } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (;;) {
    const prefix = join(dir, String(++count).padStart(4, "0"));
    try {
      writeFileSync(prefix + "-input.json", JSON.stringify(input) + "\n", { flag: "wx", mode: 0o600 });
      return prefix;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}
