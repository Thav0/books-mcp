// Where a dropped file waits until a job takes it: one folder for each upload under the temporary folder of
// the library, with the bytes under a fixed name and a record beside them. The name that the file had is
// text in the record and is never part of a path.
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { checkFileSize, INTAKE_LIMITS } from "../guard/intake.ts";
import { DATA_TMP } from "../paths.ts";
import type { JobState } from "../pipeline/types.ts";
import { ApiFailure } from "./context.ts";

export type UploadRecord = {
  id: string;
  name: string;
  bytes: number;
  sha256: string;
  createdAt: string;
  view?: unknown; // what the route answered for this upload, so that it can answer the same again
};
export type Upload = UploadRecord & { file: string };

const ID = /^[0-9a-f]{16}$/;
const PREFIX = "upload-";
// A dry run works in a folder with this start, and one that was stopped never removes it.
const DRY_RUN_PREFIX = "dry-";
const STALE_MS = 24 * 60 * 60 * 1000;
// Windows keeps a file busy for a moment after it closes, so a removal tries again.
const REMOVE = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };

export const isUploadId = (id: string) => ID.test(id);
export const newUploadId = () => randomBytes(8).toString("hex");

// The id is checked before it becomes part of a path, because it comes from a request.
export function uploadDir(id: string): string {
  if (!isUploadId(id)) throw new Error(`"${id}" is not the id of an upload`);
  return join(DATA_TMP, `${PREFIX}${id}`);
}

export const uploadFile = (id: string) => join(uploadDir(id), "file");
const recordFile = (id: string) => join(uploadDir(id), "upload.json");

// The id of the upload that holds this file, for a job that was made from one.
export function uploadIdOfPath(file: string): string | null {
  const folder = basename(dirname(file));
  const id = folder.startsWith(PREFIX) ? folder.slice(PREFIX.length) : "";
  return isUploadId(id) && file === uploadFile(id) ? id : null;
}

// A job in one of these states may still read the file that it was made from.
const NEEDS_FILE: JobState[] = ["queued", "running", "interrupted", "failed", "canceled", "review"];

// The uploads that a job may still read. Two jobs can be made from one upload.
export function neededUploads(jobs: readonly { inputPath: string; state: JobState }[]): Set<string> {
  const ids = jobs.filter((job) => NEEDS_FILE.includes(job.state)).map((job) => uploadIdOfPath(job.inputPath));
  return new Set(ids.filter((id) => id !== null));
}

// Written under another name first, so a record that can be read is always whole.
export function writeUploadRecord(record: UploadRecord): void {
  const file = recordFile(record.id);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}

export function readUploadRecord(id: string): UploadRecord | null {
  if (!isUploadId(id) || !existsSync(recordFile(id))) return null;
  return JSON.parse(readFileSync(recordFile(id), "utf8")) as UploadRecord;
}

// Null for an id that is no upload, and for one whose file is gone.
export function readUpload(id: string): Upload | null {
  const record = readUploadRecord(id);
  return record && existsSync(uploadFile(id)) ? { ...record, file: uploadFile(id) } : null;
}

export function removeUpload(id: string): void {
  if (isUploadId(id)) rmSync(uploadDir(id), REMOVE);
}

// The sentence of the intake rule. The number in it is what had arrived when the stream was stopped.
function refuseTooLarge(bytes: number, limit: number): never {
  try {
    checkFileSize(bytes, { ...INTAKE_LIMITS, maxFileBytes: limit });
  } catch (error) {
    throw new ApiFailure(413, "too-large", (error as Error).message);
  }
  throw new Error("a file under the limit was refused");
}

// Writes the body to `folder/file` piece by piece and counts and hashes it on the way, so nothing ever holds
// all of it. A body that passes the limit stops there. A body that stops early, for any reason, leaves no
// folder behind.
export async function receiveFile(
  body: AsyncIterable<Uint8Array>,
  folder: string,
  limit: number,
): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    await mkdir(folder, { recursive: true });
    await pipeline(async function* () {
      for await (const piece of body) {
        bytes += piece.length;
        if (bytes > limit) refuseTooLarge(bytes, limit);
        hash.update(piece);
        yield piece;
      }
    }, createWriteStream(join(folder, "file")));
  } catch (error) {
    await rm(folder, REMOVE);
    throw error;
  }
  return { bytes, sha256: hash.digest("hex") };
}

// Removes each upload older than a day that no job still needs. An upload that was cut off by the end of the
// process has no record, so the age of its folder counts. The folder of a dry run that was stopped goes the
// same way, by its age, because it can hold a copy of the file.
export function removeStaleUploads(needed: ReadonlySet<string>, now = Date.now()): void {
  if (!existsSync(DATA_TMP)) return;
  for (const name of readdirSync(DATA_TMP)) {
    if (name.startsWith(DRY_RUN_PREFIX)) {
      try {
        if (now - statSync(join(DATA_TMP, name)).mtimeMs > STALE_MS) rmSync(join(DATA_TMP, name), REMOVE);
      } catch {
        // As below: it waits for the next start.
      }
      continue;
    }
    const id = name.startsWith(PREFIX) ? name.slice(PREFIX.length) : "";
    if (!isUploadId(id) || needed.has(id)) continue;
    try {
      const made = Date.parse(readUploadRecord(id)?.createdAt ?? "") || statSync(uploadDir(id)).mtimeMs;
      if (now - made > STALE_MS) removeUpload(id);
    } catch {
      // A folder that cannot be read or removed now waits for the next start.
    }
  }
}
