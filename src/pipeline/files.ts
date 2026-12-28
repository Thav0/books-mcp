// How a stage writes into its job folder, so that a file with its final name is always complete.
import { randomUUID } from "node:crypto";
import { readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { failpoint } from "../failpoint.ts";

// On Windows a rename over a file that another process has open is refused for a moment.
async function renameOver(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (attempt === 10 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error;
      await sleep(50);
    }
  }
}

export async function writeFileAtomic(file: string, data: string | Uint8Array, killPoint?: string): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, data);
    // A test kills the process here, where the file is written and does not have its name yet.
    if (killPoint) failpoint(killPoint);
    await renameOver(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function removeTempFiles(dir: string): Promise<void> {
  for (const name of await readdir(dir)) {
    if (name.endsWith(".tmp")) await rm(join(dir, name), { force: true });
  }
}
