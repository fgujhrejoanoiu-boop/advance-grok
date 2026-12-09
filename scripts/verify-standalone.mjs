import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, lstatSync, openSync, readSync } from "node:fs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
const index = git("ls-files", "--stage", "-z").split("\0").filter(Boolean);
const files = index.map((row) => {
  const [entry, file] = row.split("\t");
  assert.ok(!entry.startsWith("160000 "), `Unexpected Git submodule: ${file}`);
  return file;
});
assert.ok(files.includes("vendor/openmausbot-teams/catalog.json"), "The vendored catalog must be tracked");

const firstLine = Buffer.from("version https://git-lfs.github.com/spec/v1\n");
const header = Buffer.alloc(firstLine.length);
for (const file of files) {
  assert.ok(!/(^|\/)\.gitmodules$/.test(file), `Unexpected submodule manifest: ${file}`);
  if (!lstatSync(file).isFile()) continue;
  const fd = openSync(file, "r");
  try {
    assert.ok(readSync(fd, header) < header.length || !header.equals(firstLine), `Unresolved LFS pointer: ${file}`);
  } finally {
    closeSync(fd);
  }
}
// Application workspace paths and synthetic fixture paths are part of existing interfaces.
const hostPath = ["/", "work" + "space", "/advance-grok/"].join("");
const stagingPath = ["/", "t" + "mp", "/advance-grok-setup"].join("");
try {
  const matches = git("grep", "-IlF", "-e", hostPath, "-e", stagingPath);
  throw new Error(`Machine-specific paths in:\n${matches}`);
} catch (error) {
  if (error.status !== 1) throw error;
}
