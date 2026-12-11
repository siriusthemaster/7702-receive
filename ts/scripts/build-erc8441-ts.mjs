import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const TAG = "v0.2.0";
const REPO = "https://github.com/siriusthemaster/erc8441-ts.git";
const root = fileURLToPath(new URL("..", import.meta.url));
const pkg = join(root, "node_modules", "erc8441-ts");
const dist = join(pkg, "dist", "index.js");
if (existsSync(dist)) process.exit(0);
if (!existsSync(join(pkg, "package.json"))) {
  console.log("erc8441-ts is not installed yet; skip build");
  process.exit(0);
}

function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", env: process.env });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

let buildRoot = pkg;
let tmp;
if (!existsSync(join(pkg, "src", "index.ts"))) {
  tmp = mkdtempSync(join(tmpdir(), "erc8441-ts-"));
  run("git", ["clone", "--depth", "1", "--branch", TAG, REPO, tmp]);
  buildRoot = tmp;
}

run("npm", ["install", "--include=dev", "--ignore-scripts"], buildRoot);
run("npm", ["run", "build"], buildRoot);
if (buildRoot !== pkg) {
  const built = join(buildRoot, "dist");
  if (!existsSync(join(built, "index.js"))) {
    console.error("erc8441-ts build did not produce dist/index.js");
    process.exit(1);
  }
  rmSync(join(pkg, "dist"), { recursive: true, force: true });
  cpSync(built, join(pkg, "dist"), { recursive: true });
  rmSync(tmp, { recursive: true, force: true });
}
