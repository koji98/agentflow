import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function fingerprintFile(path: string, followLink = false): Promise<string> {
  const stat = await lstat(path);
  let target = path;
  const hash = createHash("sha256").update(String(stat.mode)).update("\0");
  if (stat.isSymbolicLink()) {
    hash.update(await readlink(path, { encoding: "buffer" })).update("\0");
    if (!followLink) return hash.digest("hex");
    target = await realpath(path);
  } else if (!stat.isFile()) {
    throw new Error(`Cannot bind non-file entry ${path}.`);
  }
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = await handle.stat();
    if (!file.isFile()) throw new Error(`Cannot bind non-file entry ${path}.`);
    if (file.size <= 256 * 1024) hash.update(await handle.readFile());
    else for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

/** Git controls membership. Hash actual bytes so filters, stat caches and an existing untracked path cannot hide edits. */
export async function fingerprintWorkspace(workspacePath: string, runRoot: string): Promise<string> {
  const git = async (args: string[]) => {
    const result = await execFileAsync("git", args, { cwd: workspacePath, encoding: "buffer", maxBuffer: 100 * 1024 * 1024 });
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.stdout);
  };
  const [head, index, untracked] = await Promise.all([
    git(["rev-parse", "HEAD"]), git(["ls-files", "--stage", "-z"]), git(["ls-files", "--others", "--exclude-standard", "-z"])
  ]);
  const hash = createHash("sha256").update(head).update(index);
  const tracked = index.split("\0").filter(Boolean).map(entry => entry.slice(entry.indexOf("\t") + 1));
  const root = resolve(workspacePath);
  const runRelative = relative(root, resolve(runRoot));
  const excludeRun = runRelative !== "" && runRelative !== ".." && !runRelative.startsWith(`..${sep}`);
  const paths = [...new Set([...tracked, ...untracked.split("\0").filter(Boolean)])].sort();
  for (let start = 0; start < paths.length; start += 16) {
    const entries = await Promise.all(paths.slice(start, start + 16).map(async path => {
      if (excludeRun && (path === runRelative || path.startsWith(runRelative + sep))) return "";
      let digest;
      try {
        digest = await fingerprintFile(join(root, path));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        digest = "missing";
      }
      return JSON.stringify([path, digest]);
    }));
    for (const entry of entries) hash.update(entry);
  }
  return hash.digest("hex");
}
