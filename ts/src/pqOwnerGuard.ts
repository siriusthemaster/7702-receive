// Wallet-side check before an EOA signs setPqOwner on LeanSphincsOwner7702 (160-bit default or Legacy144).
//
// The delegate keeps its PQ owner at a namespaced slot, so junk an earlier 7702 delegate left in low slots is not
// read as an owner (contracts/test/JunkSlotsLeanSphincsOwner7702.t.sol). The owner slot itself can still hold a
// value written through an earlier delegation signed by this EOA key. The delegate then reads it as a PQ owner,
// and setPqOwner reverts OwnerAlreadySet, so the ECDSA key cannot take the account back. The wallet therefore
// reads pqOwner() on the account and signs setPqOwner only when it is zero. A nonzero nonce() is reported too:
// a fresh hand-over starts at nonce 0.
import { getAddress, isAddress, type Address, type Hex } from "viem";

export const PQ_OWNER_SELECTORS = {
  pqOwner: "0x701373b0", // pqOwner()
  nonce: "0xaffed0e0", // nonce()
} as const;

export type PqOwnerCheckReason =
  | "bad-account"
  | "not-delegated" // eth_call returned nothing: the account is not delegated to a contract with pqOwner()
  | "bad-return"
  | "owner-already-set"
  | "nonce-not-zero";

export class PqOwnerCheckError extends Error {
  readonly reason: PqOwnerCheckReason;
  readonly pqOwner: Hex | null;
  constructor(account: string, reason: PqOwnerCheckReason, pqOwner: Hex | null = null) {
    super(`setPqOwner refused for ${account}: ${reason}${pqOwner ? ` (pqOwner ${pqOwner})` : ""}`);
    this.name = "PqOwnerCheckError";
    this.reason = reason;
    this.pqOwner = pqOwner;
  }
}

export interface PqOwnerCheckOptions {
  /** eth_call to the account (the delegated EOA), latest block. Returns the raw result. */
  call: (to: Address, data: Hex) => Promise<Hex>;
  /** Also require nonce() == 0. Default true. */
  requireZeroNonce?: boolean;
}

const WORD = /^0x[0-9a-fA-F]{64}$/;

/**
 * Throws PqOwnerCheckError unless pqOwner() == 0 (and nonce() == 0 unless requireZeroNonce is false).
 * Returns the values read. Call it right before signing setPqOwner, after the delegation is in place.
 */
export async function assertPqOwnerUnset(
  account: string,
  opts: PqOwnerCheckOptions,
): Promise<{ pqOwner: Hex; nonce: bigint }> {
  if (!isAddress(account, { strict: false })) throw new PqOwnerCheckError(account, "bad-account");
  const addr = getAddress(account);
  const read = async (data: Hex): Promise<Hex> => {
    const r = await opts.call(addr, data);
    if (r === undefined || r === null || r === "0x") throw new PqOwnerCheckError(account, "not-delegated");
    if (!WORD.test(r)) throw new PqOwnerCheckError(account, "bad-return");
    return r.toLowerCase() as Hex;
  };
  const owner = await read(PQ_OWNER_SELECTORS.pqOwner);
  if (BigInt(owner) !== 0n) throw new PqOwnerCheckError(account, "owner-already-set", owner);
  const nonce = BigInt(await read(PQ_OWNER_SELECTORS.nonce));
  if ((opts.requireZeroNonce ?? true) && nonce !== 0n) throw new PqOwnerCheckError(account, "nonce-not-zero", owner);
  return { pqOwner: owner, nonce };
}
