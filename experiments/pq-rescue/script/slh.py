#!/usr/bin/env python3
"""SLH-DSA-SHA2-128s (FIPS 205, pure, empty context) for the forge tests, via ffi. Needs `pip install slh-dsa`.

  slh.py pk   <seed32hex>             -> 0x<32 byte public key>
  slh.py sign <seed32hex> <msghex>    -> 0x<7856 byte signature>

Deterministic keygen from a 32 byte seed (EXPERIMENTAL, specified nowhere else):
  SHAKE256(seed, 48) = sk_seed(16) || sk_prf(16) || pk_seed(16), then FIPS 205 slh_keygen_internal.
Signing is deterministic (FIPS 205 with opt_rand = pk_seed).
"""
import hashlib, sys
import slhdsa
from slhdsa.lowlevel.xmss import XMSS
from slhdsa.lowlevel.addresses import Address

PAR = slhdsa.sha2_128s

def keypair(seed: bytes) -> "slhdsa.KeyPair":
    assert len(seed) == 32 and any(seed)
    x = hashlib.shake_256(seed).digest(3 * PAR.n)
    sk_seed, sk_prf, pk_seed = x[:16], x[16:32], x[32:48]
    root = XMSS(PAR).node(sk_seed, 0, PAR.h_m, pk_seed, Address(PAR.d - 1, 0))
    return slhdsa.KeyPair.from_digest(pk_seed + root + sk_seed + sk_prf + pk_seed + root, PAR)

def h(s: str) -> bytes:
    return bytes.fromhex(s[2:] if s.startswith("0x") else s)

if __name__ == "__main__":
    cmd, seed = sys.argv[1], h(sys.argv[2])
    kp = keypair(seed)
    if cmd == "pk":
        out = kp.pub.digest()
    elif cmd == "sign":
        msg = h(sys.argv[3])
        out = kp.sign_pure(msg)
        assert kp.verify_pure(msg, out)
    else:
        raise SystemExit("usage: slh.py pk|sign <seed> [msg]")
    sys.stdout.write("0x" + out.hex())
