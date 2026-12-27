import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkDocLinks, checkSectionPresent, NONE_VERIFIED } from "../src/docLinks.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const A = "0x" + "ab".repeat(20);
const B = "0x" + "cd".repeat(20);
const table = (row: string) => `## Verified deployments\n\n| Contract | Chain | Etherscan | Sourcify |\n| --- | --- | --- | --- |\n${row}\n\n## Next\n`;
const good = `| X | 11155111 | [Etherscan](https://sepolia.etherscan.io/address/${A}#code) | [Sourcify](https://repo.sourcify.dev/contracts/full_match/11155111/${A}/) |`;

test("repo docs: verification doc and section pass the link-format check", () => {
  const problems = [
    ...checkDocLinks("docs/VERIFICATION.md", read("docs/VERIFICATION.md"), true),
    ...["README.md", "docs/mainnet-sweep-proof.md", "docs/EIP-8141-sweep-sponsor.md", "ts/e2e/SEPOLIA.md"].flatMap((f) => checkDocLinks(f, read(f))),
    ...["README.md", "docs/mainnet-sweep-proof.md"].flatMap((f) => checkSectionPresent(f, read(f))),
  ];
  assert.deepEqual(problems, []);
});

test("repo docs: new text has no em or en dashes and no audited claim", () => {
  for (const f of ["docs/VERIFICATION.md"]) assert.doesNotMatch(read(f), /[\u2013\u2014]/);
  for (const f of ["README.md", "docs/mainnet-sweep-proof.md"]) {
    const t = read(f);
    const sec = t.slice(t.indexOf("## What proofs and tests do not cover"));
    const body = sec.slice(0, sec.indexOf("\n## ", 5) < 0 ? undefined : sec.indexOf("\n## ", 5));
    assert.doesNotMatch(body, /[\u2013\u2014]/);
    assert.doesNotMatch(body, /audited/i);
  }
});

test("fixture: paired row passes", () => {
  assert.deepEqual(checkDocLinks("f.md", table(good), true), []);
});

test("fixture: none verified sentence passes with an empty table", () => {
  assert.deepEqual(checkDocLinks("f.md", `## Verified deployments\n\n${NONE_VERIFIED}\n\n## Next\n`, true), []);
});

test("fixture: empty section without the sentence fails", () => {
  assert.equal(checkDocLinks("f.md", `## Verified deployments\n\nnothing\n`, true).length, 1);
});

test("fixture: Etherscan link without Sourcify fails", () => {
  const row = `| X | 11155111 | [Etherscan](https://sepolia.etherscan.io/address/${A}) | none |`;
  assert.match(checkDocLinks("f.md", table(row), true)[0].message, /exactly one Etherscan and one Sourcify/);
});

test("fixture: mismatched addresses fail", () => {
  const row = `| X | 11155111 | [Etherscan](https://sepolia.etherscan.io/address/${A}) | [Sourcify](https://repo.sourcify.dev/contracts/full_match/11155111/${B}/) |`;
  assert.match(checkDocLinks("f.md", table(row), true)[0].message, /different addresses/);
});

test("fixture: chain mismatch fails", () => {
  const row = `| X | 1 | [Etherscan](https://etherscan.io/address/${A}) | [Sourcify](https://repo.sourcify.dev/contracts/full_match/11155111/${A}/) |`;
  assert.match(checkDocLinks("f.md", table(row), true)[0].message, /chain/);
});

test("fixture: truncated address fails anywhere", () => {
  const bad = `see [x](https://sepolia.etherscan.io/address/0x1234abcd) and [y](https://repo.sourcify.dev/contracts/full_match/11155111/0x12/)`;
  assert.equal(checkDocLinks("f.md", bad).length, 2);
});

test("fixture: none-verified sentence plus rows is contradictory", () => {
  assert.match(checkDocLinks("f.md", table(good).replace("## Next", `${NONE_VERIFIED}\n## Next`), true)[0].message, /table has rows/);
});

test("fixture: README without the section fails", () => {
  assert.equal(checkSectionPresent("r.md", "# x\n## Other\n").length, 1);
});
