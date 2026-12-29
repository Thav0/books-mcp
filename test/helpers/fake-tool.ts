// Plays an outside program in the tests. The first argument says what it does, and the arguments that the
// code under test adds come after the ones that the test gave.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [mode, ...args] = process.argv.slice(2);

if (mode === "write") {
  // Like Marker, it writes into a folder of its own under the output folder, with a file beside the text.
  const folder = join(args[args.indexOf("--output_dir") + 1]!, "book", "pages");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "a-notes.json"), "{}");
  const lines = ["# Tide Tables", "", "![](_page_0_Picture_1.jpeg)", "", "", "", JSON.stringify(args), ""];
  writeFileSync(join(folder, "book.md"), lines.join("\r\n"));
} else if (mode === "fail") {
  const stream = args[0] === "stdout" ? process.stdout : process.stderr;
  for (let number = 1; number <= 30; number++) stream.write(`line ${number}\n`);
  // Not process.exit, which can cut off what a pipe still holds.
  process.exitCode = 3;
} else if (mode === "sleep") {
  // It does not stop when it is asked politely, as a busy program may not.
  process.on("SIGTERM", () => {});
  writeFileSync(`${args[0]}.part`, String(process.pid));
  renameSync(`${args[0]}.part`, args[0]!);
  setTimeout(() => {}, 60_000);
} else if (mode === "family") {
  // Like a launcher: it starts the program that does the work, and both stay.
  spawn(process.execPath, [import.meta.filename, "sleep", `${args[0]}.child`], { stdio: "ignore" });
  writeFileSync(`${args[0]}.part`, String(process.pid));
  renameSync(`${args[0]}.part`, args[0]!);
  setTimeout(() => {}, 60_000);
} else if (mode === "die") {
  process.kill(process.pid, "SIGKILL");
} else if (mode === "count") {
  // One line for each time it was asked, so a test can see how often that was.
  appendFileSync(args[0]!, "asked\n");
  console.log("fake-tool 7.8.9");
} else if (mode === "version") {
  console.log(args.at(-1) === "--version" ? "fake-tool 4.5.6 (made for tests, needs 1.0.0)" : "not asked for a version");
}
