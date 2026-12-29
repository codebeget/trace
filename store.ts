import { hash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { serialize, deserialize } from "node:v8";
import type { PastChange } from "./history.ts";
import type { Facts } from "./graph.ts";

export const digest = (data: string | Buffer) => hash("sha256", data, "hex");

export function directory(root: string) {
  const dir = join(resolve(process.env.TRACE_CACHE_DIR || tmpdir()), "trace-" + digest(root));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw Error("Trace needs a private cache directory");
  }
  return dir;
}

// What a file looked like when its bytes were last read. Only verified size or binary exclusions may reuse an empty hash.
export type Seen = {size: bigint; mtime: bigint; ctime: bigint; ino: bigint; hash: string; excluded?: true};
type Index = { entries: Map<string, Facts>; seen?: Map<string, Seen>; revision?: string; history?: readonly PastChange[] };
const CACHE = "index-v14.bin";

export const indexBytes = (dir: string) => {
  try { return statSync(join(dir, CACHE)).size; } catch { return 0; }
};

export type IndexMemo = {last?: {dir: string; checksum: string; value: WeakRef<Index>}};

export function readIndex(dir: string, memo?: IndexMemo): Index {
  const last = memo?.last;
  if (memo) delete memo.last;
  try {
    const file = readFileSync(join(dir, CACHE)), body = file.subarray(64);
    const checksum = digest(body);
    if (checksum === file.toString("ascii", 0, 64)) {
      if (!memo) return deserialize(body);
      const hit = last?.dir === dir && last.checksum === checksum ? last.value.deref() : undefined;
      const index: Index = hit ?? deserialize(body);
      memo.last = {dir, checksum, value: new WeakRef(index)};
      // The scan replaces seen, revision and history. The nested facts stay private and read-only.
      return {...index};
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code && (e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  return { entries: new Map() };
}

export function saveIndex(dir: string, index: Index) {
  const bytes = serialize(index), tmp = join(dir, randomUUID());
  writeFileSync(tmp, Buffer.concat([Buffer.from(digest(bytes)), bytes]), {mode: 0o600, flag: "wx"});
  renameSync(tmp, join(dir, CACHE));
}
