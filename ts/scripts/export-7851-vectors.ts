/**
 * Deterministic EIP-7851 test-vector exporter (technique: glaux-eth/fips205-evm-bench vector exporter
 * + schema). Writes vectors/eip-7851/cases.json from the reference model in src/eip7851Model.ts.
 * Output is canonical JSON (sorted keys, 2-space indent, trailing newline, no timestamps), so two runs
 * are byte-identical.  Usage: tsx scripts/export-7851-vectors.ts [outDir]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runTx, indicator, ecdsaDisabled, type Hex, type Op } from "../src/eip7851Model.ts";

export const D0 = "0xd0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0" as Hex;
export const D1 = "0xd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1" as Hex;
export const D2 = "0xd2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2" as Hex;
const ZERO = "0x0000000000000000000000000000000000000000" as Hex;
const REGULAR = "0x73d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1a7" as Hex; // PUSH20 D1, SETSELFDELEGATE

const sd = (delegate: Hex, isStatic = false): Op => (isStatic ? { op: "setSelfDelegate", delegate, static: true } : { op: "setSelfDelegate", delegate });
const frame = (reverts: boolean, ...body: Op[]): Op => ({ op: "frame", reverts, body });

interface CaseDef { id: string; group: string; description: string; spec: string; preCode: Hex; rootReverts: boolean; body: Op[] }

const SPEC = {
  revert: "Pending delegation indicators follow normal EVM revert semantics: if a call frame reverts or halts exceptionally, each account has again the pending delegation indicator, if any, that it had when the frame was entered.",
  write: "Pending delegation indicators are written when a top-level frame ends without reverting and without an exceptional halt.",
  replace: "Record indicator as the pending delegation indicator of authority, replacing any recorded before.",
  gas: "If indicator differs from the pending delegation indicator of authority, or from code if none is pending, charge SETSELFDELEGATE_WRITE_GAS.",
  ends: "Like RETURN, it ends the current call frame, so it pushes nothing.",
  halt: "SETSELFDELEGATE must cause an exceptional halt if: static context; code is not a 23-byte delegation indicator starting with 0xef0100 or 0xef0101 (including regular deployed contracts, empty accounts, and accounts under construction); delegate_address == address(0).",
  atomic: "If the top-level call reverts, the sweep and pending update both roll back, and the account retains the initial 0xef0100 delegation.",
};

export const CASES: CaseDef[] = [
  { id: "c1_basic_ef0100_to_ef0101", group: "basic", description: "ECDSA-enabled delegation records ef0101||D1 in a sub-frame, top-level succeeds, write happens.", spec: SPEC.write, preCode: indicator("ef0100", D0), rootReverts: false, body: [frame(false, sd(D1))] },
  { id: "c2_topLevelRevert_keepsInitial", group: "atomic", description: "Sweep frame records ef0101||D1, top-level frame reverts: nothing written, initial ef0100||D0 kept.", spec: SPEC.atomic, preCode: indicator("ef0100", D0), rootReverts: true, body: [frame(false, sd(D1))] },
  { id: "c3a_siblingFrameRevert_keepsEarlierPending", group: "case3", description: "Frame A records D1 and exits; sibling frame B records D2 inside a child frame and then reverts; top-level succeeds: D1 is written.", spec: SPEC.revert, preCode: indicator("ef0100", D0), rootReverts: false, body: [frame(false, sd(D1)), frame(true, frame(false, sd(D2)))] },
  { id: "c3b_intermediateRevert_discardsInnerPending", group: "case3", description: "No earlier pending. Mid frame calls inner frame which records D1; mid then reverts; top-level succeeds: nothing written.", spec: SPEC.revert, preCode: indicator("ef0100", D0), rootReverts: false, body: [frame(true, frame(false, sd(D1)))] },
  { id: "c3c_innerHaltCaught_keepsPending", group: "case3", description: "Frame A records D1; frame B executes SETSELFDELEGATE(0) which halts, caller continues; top-level succeeds: D1 written.", spec: SPEC.revert, preCode: indicator("ef0100", D0), rootReverts: false, body: [frame(false, sd(D1)), frame(false, sd(ZERO))] },
  { id: "c4a_twoSetSelfDelegate_lastWins", group: "case4", description: "Two sibling frames record D1 then D2: single write of ef0101||D2, WRITE_GAS charged on both (D2 differs from pending D1).", spec: SPEC.replace + " " + SPEC.gas, preCode: indicator("ef0100", D0), rootReverts: false, body: [frame(false, sd(D1)), frame(false, sd(D2))] },
  { id: "c4b_sameIndicatorTwice_accessGasOnly", group: "case4", description: "D1 recorded twice: second attempt equals pending, so only ACCESS_GAS.", spec: SPEC.gas, preCode: indicator("ef0100", D0), rootReverts: false, body: [frame(false, sd(D1)), frame(false, sd(D1))] },
  { id: "c4c_backToCode_stillChargedVsPending", group: "case4", description: "Already ef0101||D1. Record D2 (write gas), then D1 again: D1 differs from pending D2, so write gas again even though it equals code; final ef0101||D1.", spec: SPEC.gas, preCode: indicator("ef0101", D1), rootReverts: false, body: [frame(false, sd(D2)), frame(false, sd(D1))] },
  { id: "c4d_sameDelegateFromEf0100_isWrite", group: "case4", description: "ef0100||D0 recording D0: indicator ef0101||D0 differs from code (prefix), WRITE_GAS charged, ECDSA disabled.", spec: SPEC.gas, preCode: indicator("ef0100", D0), rootReverts: false, body: [frame(false, sd(D0))] },
  { id: "c4e_secondOpSameFrameNotExecuted", group: "case4", description: "Two SETSELFDELEGATE in the same frame: the first ends the frame, the second never runs; final ef0101||D1.", spec: SPEC.ends, preCode: indicator("ef0100", D0), rootReverts: false, body: [frame(false, sd(D1), sd(D2))] },
  { id: "c5a_regularContract_halts", group: "case5", description: "Account holds regular deployed code (PUSH20 D1, 0xA7): exceptional halt, code unchanged.", spec: SPEC.halt, preCode: REGULAR, rootReverts: false, body: [sd(D1)] },
  { id: "c5b_emptyAccount_halts", group: "case5", description: "Account without code: exceptional halt.", spec: SPEC.halt, preCode: "0x", rootReverts: false, body: [sd(D1)] },
  { id: "c5c_zeroDelegate_halts", group: "case5", description: "Delegated account, delegate_address == 0: exceptional halt (would otherwise restore ECDSA).", spec: SPEC.halt, preCode: indicator("ef0101", D1), rootReverts: false, body: [sd(ZERO)] },
  { id: "c5d_staticContext_halts", group: "case5", description: "Executed under STATICCALL: exceptional halt.", spec: SPEC.halt, preCode: indicator("ef0100", D0), rootReverts: false, body: [sd(D1, true)] },
  { id: "c5e_unknownIndicatorVersion_halts", group: "case5", description: "Code 0xef0102||D0 is not an ef0100/ef0101 indicator: exceptional halt.", spec: SPEC.halt, preCode: ("0xef0102" + D0.slice(2)) as Hex, rootReverts: false, body: [sd(D1)] },
];

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(v as object).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) o[k] = canonical(x);
    }
    return o;
  }
  return v;
}

export function buildVectors(): string {
  const cases: Record<string, unknown> = {};
  for (const c of CASES) {
    const out = runTx(c.preCode, c.body, c.rootReverts);
    cases[c.id] = {
      group: c.group, description: c.description, spec: c.spec,
      pre: { code: c.preCode },
      tx: { rootReverts: c.rootReverts, body: c.body },
      expected: { ...out, ecdsaDisabled: ecdsaDisabled(out.finalCode), totalGas: out.attempts.reduce((a, x) => a + x.gas, 0) },
    };
  }
  const doc = {
    eip: 7851,
    specSource: "https://github.com/ethereum/EIPs/pull/12884",
    version: 1,
    model: "ts/src/eip7851Model.ts (reference state machine, not a client)",
    note: "Gas is the opcode charge only (ACCESS 100, WRITE 9000); a halting attempt also consumes the rest of its frame's gas. Forge harness cross-checks a subset; revm cannot hold 0xef0101 code, so the Solidity harness keeps written indicators in storage.",
    cases,
  };
  return JSON.stringify(canonical(doc), null, 2) + "\n";
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const here = dirname(fileURLToPath(import.meta.url));
  const outDir = resolve(process.argv[2] ?? join(here, "../../vectors/eip-7851"));
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "cases.json"), buildVectors());
  console.log("wrote", join(outDir, "cases.json"));
}
