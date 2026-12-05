import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak256, toHex, type Address } from "viem";
import { checkValidation, type StructLog } from "../src/erc7562.js";

const EP = "0x0000000000000000000000000000000000004337" as Address;
const SENDER = "0x00000000000000000000000000000000000000a1" as Address;
const PM = "0x00000000000000000000000000000000000000b2" as Address;
const w = (a: string | bigint) => "0x" + (typeof a === "bigint" ? a.toString(16) : a.replace(/^0x/, ""));

// stack arrays use geth order: last element is the top of the stack
const callTo = (depth: number, target: Address): StructLog => ({ pc: 0, op: "CALL", depth, stack: ["0x0", "0x0", "0x0", "0x0", "0x0", w(target), "0xffff"], memory: [] });
const op = (depth: number, name: string, stack: string[] = []): StructLog => ({ pc: 1, op: name, depth, stack, memory: [] });
const beforeExec = (): StructLog => ({ pc: 2, op: "LOG1", depth: 1, stack: [w(keccak256(toHex("BeforeExecution()"))), "0x0", "0x0"], memory: [] });
const run = (trace: StructLog[]) => checkValidation({ trace: [...trace, beforeExec()], entryPoint: EP, sender: SENDER, paymaster: PM, hasCode: () => true });

test("clean paymaster frame passes", () => {
  assert.deepEqual(run([callTo(1, PM), op(2, "CALLDATALOAD"), op(2, "ADD")]).violations, []);
});
test("TIMESTAMP in the paymaster frame is flagged", () => {
  const r = run([callTo(1, PM), op(2, "TIMESTAMP")]);
  assert.equal(r.violations[0]?.rule, "OP-011");
  assert.equal(r.violations[0]?.entity, "paymaster");
});
test("banned opcode inside the EntryPoint frame is ignored", () => {
  assert.deepEqual(run([op(1, "TIMESTAMP")]).violations, []);
});
test("GAS before a call is fine, GAS before LT is not", () => {
  assert.deepEqual(run([callTo(1, PM), op(2, "GAS"), op(2, "STATICCALL", ["0x0", "0x0", "0x0", "0x0", w(PM), "0x1"])]).violations.filter((v) => v.rule === "OP-012"), []);
  assert.equal(run([callTo(1, PM), op(2, "GAS"), op(2, "LT")]).violations[0]?.rule, "OP-012");
});
test("paymaster storage read not associated with the sender is flagged", () => {
  assert.equal(run([callTo(1, PM), op(2, "SLOAD", [w(5n)])]).violations[0]?.rule, "STO-021");
});
test("account may touch its own storage", () => {
  assert.deepEqual(run([callTo(1, SENDER), op(2, "SLOAD", [w(5n)])]).violations, []);
});
test("CREATE in validation and value calls are flagged", () => {
  assert.equal(run([callTo(1, PM), op(2, "CREATE", ["0x0", "0x0", "0x0"])]).violations[0]?.rule, "OP-031");
  const c = callTo(2, "0x00000000000000000000000000000000000000c3");
  c.stack![c.stack!.length - 3] = "0x1"; // value
  assert.ok(run([callTo(1, PM), c]).violations.some((v) => v.rule === "OP-061"));
});

// token storage written from the account frame: balances[sender] (keccak(sender . slot)) is associated,
// allowance[sender][spender] (keccak(spender . keccak(sender . slot))) is not (ERC-7562 / eth-infinitism)
const TOKEN = "0x00000000000000000000000000000000000000c4" as Address;
const word = (x: string | bigint) => (typeof x === "bigint" ? x.toString(16) : x.replace(/^0x/, "")).padStart(64, "0");
const sha3 = (depth: number, words: string[], hash: string): StructLog[] => [
  { pc: 3, op: "KECCAK256", depth, stack: [w(BigInt(words.length * 32)), "0x0"], memory: words },
  { pc: 4, op: "POP", depth, stack: [hash], memory: [] },
];
test("account writing balances[sender] in a token is fine", () => {
  const slot = keccak256(`0x${word(SENDER)}${word(0n)}`);
  const r = run([callTo(1, SENDER), callTo(2, TOKEN), ...sha3(3, [word(SENDER), word(0n)], slot), op(3, "SSTORE", ["0x1", slot])]);
  assert.deepEqual(r.violations, []);
});
test("account writing allowance[sender][paymaster] in validation is flagged (nested mapping)", () => {
  const inner = keccak256(`0x${word(SENDER)}${word(1n)}`);
  const outer = keccak256(`0x${word(PM)}${word(inner)}`);
  const r = run([callTo(1, SENDER), callTo(2, TOKEN), ...sha3(3, [word(SENDER), word(1n)], inner), ...sha3(3, [word(PM), word(inner)], outer), op(3, "SSTORE", ["0x1", outer])]);
  assert.equal(r.violations[0]?.rule, "STO-021");
  assert.equal(r.violations[0]?.entity, "account");
});
