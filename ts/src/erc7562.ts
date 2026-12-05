// Offline ERC-7562 (validation scope rules) check over a debug_traceTransaction structLog trace.
// This is NOT a bundler: it replays the validation phase of one handleOps tx that already ran.
// Anvil has no native erc7562Tracer, so the rules are re-implemented over the plain opcode trace. This is a
// quick pre-check only; the authoritative check is ts/e2e/erc7562/ (eth-infinitism bundler + geth erc7562Tracer).
// Covered: banned opcodes (OP-011/012), GAS only before a call (OP-012), CREATE/CREATE2 (OP-031),
// extcode*/call to codeless address (OP-041/042), value calls (OP-061), calls into the EntryPoint (OP-052/053),
// storage access (STO-010/021, associated slots), one-time precompile allowlist.
// Not covered: staking and reputation (STO-0xx stake exceptions, EREP), mempool-level rules, gas-limit rules.
import { keccak256, toHex, type Address, type Hex } from "viem";

export type StructLog = { pc: number; op: string; gas?: number; depth: number; stack?: string[]; memory?: string[] };
export type Entity = "factory" | "account" | "paymaster";
export type Violation = { rule: string; entity: Entity | "other"; op: string; detail: string };
export type Report = { violations: Violation[]; validationSteps: number; frames: number; entities: Record<string, Entity> };

const BANNED = new Set([
  "GASPRICE", "GASLIMIT", "DIFFICULTY", "PREVRANDAO", "TIMESTAMP", "BASEFEE", "BLOCKHASH", "NUMBER", "SELFBALANCE",
  "BALANCE", "ORIGIN", "BLOBHASH", "BLOBBASEFEE", "COINBASE", "INVALID", "SELFDESTRUCT",
]);
const CALLS = new Set(["CALL", "CALLCODE", "DELEGATECALL", "STATICCALL"]);
const EXTCODE = new Set(["EXTCODEHASH", "EXTCODESIZE", "EXTCODECOPY"]);
const BEFORE_EXECUTION = keccak256(toHex("BeforeExecution()"));

export const addrOf = (w: string): Address => ("0x" + w.replace(/^0x/, "").padStart(64, "0").slice(24)) as Address;
const top = (s: string[], n = 0) => s[s.length - 1 - n]!; // geth order: top of stack is the last element

export type CheckInput = {
  trace: StructLog[];
  entryPoint: Address;
  sender: Address;
  paymaster?: Address;
  factory?: Address;
  /** true if the address had code before the tx (precompiles handled here) */
  hasCode: (a: Address) => boolean;
  /** helper contracts owned by the EntryPoint (SenderCreator in v0.8) */
  entryPointHelpers?: Address[];
};

export function checkValidation(inp: CheckInput): Report {
  const lc = (a: string) => a.toLowerCase();
  const ep = lc(inp.entryPoint), sender = lc(inp.sender);
  const helpers = new Set((inp.entryPointHelpers ?? []).map(lc));
  const entities: Record<string, Entity> = { [sender]: "account" };
  if (inp.paymaster) entities[lc(inp.paymaster)] = "paymaster";
  if (inp.factory) entities[lc(inp.factory)] = "factory";

  const v: Violation[] = [];
  const t = inp.trace;
  // validation phase = everything before the EntryPoint emits BeforeExecution() (LOG1 at depth 1)
  let end = t.findIndex((l) => l.depth === 1 && l.op === "LOG1" && l.stack && "0x" + top(l.stack, 2).replace(/^0x/, "").padStart(64, "0") === BEFORE_EXECUTION);
  if (end < 0) end = t.length;

  // sha3 preimages seen so far, to decide whether a slot is associated with the sender
  // hashes whose preimage STARTS with the sender (keccak(sender . x)), as in ERC-7562 and the eth-infinitism
  // ERC7562Parser. Nested mappings keyed second by the sender (e.g. allowance[sender][spender] =
  // keccak(spender . keccak(sender . slot))) are NOT associated: an earlier version of this checker accepted
  // them and so missed the validation-time approve that the reference bundler rejects.
  const assoc = new Set<bigint>();
  type Frame = { ctx: string; code: string; entity: Entity | "ep" | "other"; staticCall: boolean };
  const stack: Frame[] = [];
  let frames = 0, create2InFactory = 0;
  const pendingCreate: { depth: number; idx: number }[] = [];

  const memWord = (l: StructLog, off: number, len: number): string | undefined => {
    if (!l.memory) return undefined;
    const joined = l.memory.join("").replace(/0x/g, "");
    return joined.slice(off * 2, (off + len) * 2);
  };

  for (let i = 0; i < end; i++) {
    const l = t[i]!;
    // frame bookkeeping by depth
    while (stack.length > l.depth) stack.pop();
    if (stack.length < l.depth) {
      // entering a frame: infer from previous op
      const p = t[i - 1];
      let ctx = ep, code = ep, entity: Frame["entity"] = "ep", st = false;
      if (p && p.stack && (CALLS.has(p.op) || p.op === "CREATE" || p.op === "CREATE2")) {
        const parent = stack[stack.length - 1]!;
        if (CALLS.has(p.op)) {
          const target = lc(addrOf(top(p.stack, 1)));
          code = target;
          ctx = p.op === "DELEGATECALL" || p.op === "CALLCODE" ? parent.ctx : target;
          st = parent.staticCall || p.op === "STATICCALL";
          if (target === ep || helpers.has(target)) entity = "ep";
          else if (parent.entity === "ep") entity = entities[target] ?? "other";
          else entity = parent.entity; // delegatecall implementations and nested calls stay attributed to the entity
        } else {
          // address of the new contract = top of stack at the first later op of the parent frame
          const after = t.slice(i).find((x) => x.depth === p.depth && x.stack);
          const made = after?.stack ? lc(addrOf(top(after.stack, 0))) : "created";
          ctx = made; code = made; entity = parent.entity;
        }
      }
      stack.push({ ctx, code, entity, staticCall: st });
      frames++;
    }
    const f = stack[stack.length - 1]!;
    const ent = f.entity === "ep" ? undefined : f.entity;
    const next = t[i + 1];

    // record keccak preimages for associated-slot detection
    if ((l.op === "KECCAK256" || l.op === "SHA3") && l.stack && l.memory) {
      const off = Number(BigInt(top(l.stack, 0))), len = Number(BigInt(top(l.stack, 1)));
      const nx = t.slice(i + 1).find((x) => x.depth === l.depth);
      if (nx?.stack && len >= 32) {
        const data = memWord(l, off, len);
        if (data) {
          if (BigInt("0x" + data.slice(0, 64)) === BigInt(sender)) assoc.add(BigInt(top(nx.stack, 0)));
        }
      }
    }
    if (!ent) continue;
    const bad = (rule: string, detail: string) => v.push({ rule, entity: ent, op: l.op, detail });

    if (BANNED.has(l.op)) bad("OP-011", `banned opcode ${l.op} in ${ent} frame`);
    if (l.op === "GAS" && !(next && (CALLS.has(next.op)))) bad("OP-012", `GAS not followed by a call opcode (code ${f.code}, ctx ${f.ctx}, pc ${l.pc}, next ${next?.op})`);
    if (l.op === "CREATE") bad("OP-031", "CREATE is not allowed in validation");
    if (l.op === "CREATE2") {
      if (ent !== "factory") bad("OP-031", "CREATE2 outside the factory");
      else {
        create2InFactory++;
        const after = t.slice(i + 1).find((x) => x.depth === l.depth && x.stack);
        const made = after?.stack ? lc(addrOf(top(after.stack, 0))) : "";
        if (made !== sender) bad("OP-031", `CREATE2 created ${made}, not the sender`);
        if (create2InFactory > 1) bad("OP-031", "more than one CREATE2");
      }
    }
    if (EXTCODE.has(l.op) && l.stack) {
      const a = lc(addrOf(top(l.stack, 0)));
      if (a !== sender && a !== ep && !helpers.has(a) && !inp.hasCode(a as Address)) bad("OP-041", `${l.op} on codeless address ${a}`);
    }
    if (CALLS.has(l.op) && l.stack) {
      const target = lc(addrOf(top(l.stack, 1)));
      const value = l.op === "CALL" || l.op === "CALLCODE" ? BigInt(top(l.stack, 2)) : 0n;
      const isPre = BigInt(target) > 0n && BigInt(target) <= 0x11n;
      if (target === ep || helpers.has(target)) {
        // OP-052/053: only depositTo (0x4a58db19) from the account, plus the EntryPoint's own helper
        const argsOff = l.op === "CALL" || l.op === "CALLCODE" ? 3 : 2;
        const sel = memWord(l, Number(BigInt(top(l.stack, argsOff))), 4);
        if (target === ep && sel !== "4a58db19") bad("OP-053", `call into EntryPoint with selector 0x${sel ?? "?"}`);
      } else {
        if (value > 0n) bad("OP-061", `CALL with value ${value} to ${target}`);
        if (!isPre && target !== sender && !inp.hasCode(target as Address)) {
          bad("OP-042", `call to address without code ${target}`);
        }
      }
    }
    if ((l.op === "SLOAD" || l.op === "SSTORE") && l.stack) {
      const slot = "0x" + top(l.stack, 0).replace(/^0x/, "").padStart(64, "0");
      const own = f.ctx === sender; // storage of the account itself is always fine (STO-010)
      let ok = own;
      if (!ok) {
        const s = BigInt(slot);
        const sb = BigInt(sender);
        if (s === sb) ok = true;
        else {
          // keccak(sender . x) + 0..128, found through recorded preimages
          for (let d = 0n; d <= 128n && !ok; d++) if (assoc.has(s - d)) ok = true;
        }
      }
      if (!ok) bad("STO-021", `${l.op} on slot ${slot} of ${f.ctx}, not associated with the sender`);
          }
  }
  return { violations: v, validationSteps: end, frames, entities };
}

/** Addresses the trace calls or probes, so the caller can fetch their pre-tx code. */
export function touchedAddresses(trace: StructLog[]): Address[] {
  const out = new Set<string>();
  for (const l of trace) {
    if (!l.stack) continue;
    if (CALLS.has(l.op)) out.add(addrOf(top(l.stack, 1)).toLowerCase());
    else if (EXTCODE.has(l.op)) out.add(addrOf(top(l.stack, 0)).toLowerCase());
  }
  return [...out] as Address[];
}
