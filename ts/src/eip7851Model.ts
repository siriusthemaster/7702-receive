/**
 * EIP-7851 SETSELFDELEGATE reference model (pending indicator + deferred write), as specified in
 * ethereum/EIPs PR 12884. Pure state machine over one authority account, used to export deterministic
 * test vectors (vectors/eip-7851/cases.json). It models only what the spec defines for the opcode:
 * halting rules, ACCESS/WRITE gas, pending indicators that follow frame revert semantics, the opcode
 * ending its call frame like RETURN, and the write of the pending indicator when the top-level frame
 * ends without reverting or halting. It is not a client implementation.
 */
export type Hex = `0x${string}`;

export const SETSELFDELEGATE_OPCODE = 0xa7;
export const SETSELFDELEGATE_ACCESS_GAS = 100;
export const SETSELFDELEGATE_WRITE_GAS = 9000;

export type Op =
  | { op: "setSelfDelegate"; delegate: Hex; static?: boolean }
  | { op: "frame"; reverts: boolean; body: Op[] };

export type HaltReason = "staticContext" | "notDelegationIndicator" | "zeroDelegate";

export interface Attempt {
  delegate: Hex;
  result: "recorded" | "halt";
  haltReason?: HaltReason;
  gas: number;
}

export interface Outcome {
  topLevel: "success" | "revert" | "halt";
  written: boolean;
  finalCode: Hex;
  observedCodeDuringTx: Hex;
  attempts: Attempt[];
}

const ZERO = "0x0000000000000000000000000000000000000000";

export function indicator(prefix: "ef0100" | "ef0101", delegate: Hex): Hex {
  return ("0x" + prefix + delegate.slice(2).toLowerCase()) as Hex;
}

/** 23-byte indicator starting with 0xef0100 or 0xef0101 (raw code, not followed). */
export function isDelegationIndicator(code: Hex): boolean {
  const c = code.toLowerCase();
  return c.length === 2 + 46 && (c.startsWith("0xef0100") || c.startsWith("0xef0101"));
}

class FrameHalt extends Error {}

/**
 * Run one transaction against an authority whose raw code is preCode. rootReverts makes the top-level
 * frame revert after its body. Nested frames are calls into the authority (its delegate code runs and may
 * execute SETSELFDELEGATE); a frame that reverts or halts restores the pending indicator it entered with.
 */
export function runTx(preCode: Hex, body: Op[], rootReverts = false): Outcome {
  const code = preCode.toLowerCase() as Hex;
  // Widened on purpose: exec() reassigns it from a closure, which TS control-flow narrowing does not see.
  let pending = null as Hex | null;
  const attempts: Attempt[] = [];

  // returns "ended" when SETSELFDELEGATE ended the frame, "done" when the body ran to its end
  const exec = (ops: Op[]): "ended" | "done" => {
    for (const o of ops) {
      if (o.op === "setSelfDelegate") {
        const d = o.delegate.toLowerCase() as Hex;
        let halt: HaltReason | undefined;
        if (o.static) halt = "staticContext";
        else if (!isDelegationIndicator(code)) halt = "notDelegationIndicator";
        else if (d === ZERO) halt = "zeroDelegate";
        if (halt) {
          attempts.push({ delegate: d, result: "halt", haltReason: halt, gas: SETSELFDELEGATE_ACCESS_GAS });
          throw new FrameHalt(halt);
        }
        const ind = indicator("ef0101", d);
        const cmp = pending ?? code;
        const gas = SETSELFDELEGATE_ACCESS_GAS + (ind !== cmp ? SETSELFDELEGATE_WRITE_GAS : 0);
        pending = ind;
        attempts.push({ delegate: d, result: "recorded", gas });
        return "ended"; // like RETURN with an empty region
      }
      const saved = pending;
      try {
        // a frame that SETSELFDELEGATE ended has exited successfully and cannot revert afterwards
        if (exec(o.body) === "done" && o.reverts) pending = saved;
      } catch (e) {
        if (!(e instanceof FrameHalt)) throw e;
        pending = saved; // exceptional halt of the sub-frame; caller continues
      }
    }
    return "done";
  };

  let topLevel: Outcome["topLevel"] = "success";
  try {
    const r = exec(body);
    if (r === "done" && rootReverts) topLevel = "revert";
  } catch (e) {
    if (!(e instanceof FrameHalt)) throw e;
    topLevel = "halt";
  }
  // Until the write, code(authority) is unchanged for every observer.
  const observedCodeDuringTx = code;
  const written = topLevel === "success" && pending !== null;
  const finalCode = written && pending !== null ? pending : code;
  return { topLevel, written, finalCode, observedCodeDuringTx, attempts };
}

/** ECDSA authority is disabled once code is a 23-byte 0xef0101 indicator. */
export function ecdsaDisabled(code: Hex): boolean {
  return isDelegationIndicator(code) && code.toLowerCase().startsWith("0xef0101");
}
