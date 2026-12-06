#!/usr/bin/env python3
"""Gas of the glaux standalone SLH-DSA verifier as a dormant backup spend path (local anvil fork only).

Needs: foundry (anvil, cast, forge), `pip install slh-dsa`, a read-only Sepolia RPC for the fork.
Nothing is broadcast to a public network: anvil forks state for reads, every tx stays in the local fork.
The fork runs with chain id 31337 on purpose, so the signed 7702 authorizations are worthless on any real chain.
Keys: only anvil's public, well-known dev accounts. No keystores.
Usage: python3 measure.py [--rpc https://ethereum-sepolia-rpc.publicnode.com] [--out results.json]
"""
import argparse, json, os, subprocess, sys, time, hashlib, pathlib
import slhdsa

MNEMONIC = "test test test test test test test test test test test junk"  # anvil's public default mnemonic
DEV = [subprocess.run(["cast", "wallet", "private-key", "--mnemonic", MNEMONIC, "--mnemonic-index", str(i)],
                      capture_output=True, text=True).stdout.strip() for i in range(6)]
HERE = pathlib.Path(__file__).resolve().parent
PORT = 8551
RPC = f"http://127.0.0.1:{PORT}"

def sh(*a, check=True):
    r = subprocess.run(a, capture_output=True, text=True)
    if check and r.returncode:
        raise SystemExit(f"FAILED {' '.join(a)[:200]}\n{r.stderr}\n{r.stdout}")
    return r.stdout.strip()

def cast(*a):
    return sh("cast", *a, "--rpc-url", RPC)

def addr(k):
    return sh("cast", "wallet", "address", "--private-key", k)

def art(name, f=None):
    d = json.load(open(HERE / "out" / f"{f or name}.sol" / f"{name}.json"))
    return d["bytecode"]["object"]

def deploy(name, k, f=None, *args):
    data = art(name, f)
    if args:
        data += sh("cast", "abi-encode", "constructor(address)", *args)[2:]
    out = json.loads(sh("cast", "send", "--private-key", k, "--rpc-url", RPC, "--json", "--create", data))
    return out["contractAddress"]

def receipt_gas(txjson):
    j = json.loads(txjson)
    g=j["gasUsed"]; return (int(g,16) if isinstance(g,str) and g.startswith("0x") else int(g)), j["status"]

def calldata_stats(hexdata):
    b = bytes.fromhex(hexdata[2:])
    z = b.count(0); nz = len(b) - z
    return {"bytes": len(b), "zero": z, "nonzero": nz,
            "standard_calldata_gas": 4 * z + 16 * nz,          # EIP-2028 pricing
            "floor_calldata_gas_incl_21000": 21000 + 10 * (z + 4 * nz)}  # EIP-7623 floor

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rpc", default="https://ethereum-sepolia-rpc.publicnode.com")
    ap.add_argument("--out", default=str(HERE / "results.json"))
    a = ap.parse_args()
    anvil = subprocess.Popen(["anvil", "--fork-url", a.rpc, "--hardfork", "prague", "--chain-id", "31337", "--port", str(PORT), "--silent"])
    res = {}
    try:
        for _ in range(60):
            try:
                cast("block-number"); break
            except SystemExit:
                time.sleep(1)
        res["fork_block"] = int(cast("block-number"))
        res["chain_id"] = int(cast("chain-id"))
        K0, K1, K5 = DEV[0], DEV[1], DEV[5]
        ver = deploy("GlauxSlhVerifier", K0, "GlauxSlhVerifier")
        probe = deploy("GasProbe", K0, "SlhBackupSweep")
        deleg = deploy("SlhBackupSweep", K0, "SlhBackupSweep", ver)
        res["verifier_runtime_bytes"] = (len(cast("code", ver)) - 2) // 2
        res["verifier_runtime_keccak"] = sh("cast", "keccak", cast("code", ver))

        # --- 1. verifyPure alone, three inputs ---
        kp = slhdsa.KeyPair.gen(slhdsa.sha2_128s)
        pk = kp.pub.digest()
        digest = hashlib.sha256(b"eph glaux gas probe").digest()
        sig = kp.sign_pure(digest)  # FIPS 205 Algorithm 22 (pure), empty context
        assert kp.verify_pure(digest, sig)
        acvp = json.load(open(HERE / "work" / "glaux" / "test/vectors/slh-diff/positive.json"))["cases"][0]
        cases = {
            "own_key_valid": (pk, digest, sig),
            "own_key_wrong_message": (pk, bytes([digest[0] ^ 1]) + digest[1:], sig),
            "acvp_pos_k0_d0_det_valid": (bytes.fromhex(acvp["pk"][2:]), bytes.fromhex(acvp["m"][2:]), bytes.fromhex(acvp["sig"][2:])),
        }
        v = {}
        for n, (p, m, s) in cases.items():
            data = sh("cast", "calldata", "verifyPure(bytes,bytes,bytes,bytes)", "0x" + p.hex(), "0x", "0x" + m.hex(), "0x" + s.hex())
            out = sh("cast", "call", probe, "measure(address,bytes)(bool,uint256,uint256)", ver, data, "--rpc-url", RPC).split("\n")
            ok, gas_exec, word = out[0], int(out[1].split()[0]), out[2].split()[0]
            est = int(cast("estimate", ver, data))
            tx = sh("cast", "send", ver, data, "--private-key", K1, "--rpc-url", RPC, "--json")
            used, st = receipt_gas(tx)
            v[n] = {"call_ok": ok, "returns_true": word == "1", "execution_gas": gas_exec, "estimate_gas": est,
                    "tx_gas_used": used, "tx_status": st, "calldata": calldata_stats(data)}
        res["verifyPure"] = v
        # spread over 12 random digests (valid signatures): execution gas depends on the signed digest
        samples = []
        for i in range(12):
            m = hashlib.sha256(b"sample %d" % i).digest()
            sg = kp.sign_pure(m)
            d = sh("cast", "calldata", "verifyPure(bytes,bytes,bytes,bytes)", "0x" + pk.hex(), "0x", "0x" + m.hex(), "0x" + sg.hex())
            o = sh("cast", "call", probe, "measure(address,bytes)(bool,uint256,uint256)", ver, d, "--rpc-url", RPC).split("\n")
            assert o[2].split()[0] == "1"
            samples.append(int(o[1].split()[0]))
        samples.sort()
        res["verifyPure_valid_execution_gas_12_digests"] = {"min": samples[0], "median": samples[len(samples)//2], "max": samples[-1], "all": samples}

        # --- 2. 7702 delegate, dormant reserve, sweep via PQ path vs ECDSA baseline ---
        stealth = addr(K5); relayer = addr(K1); dest = "0x000000000000000000000000000000000000c0de"  # fresh address with no code; dev accounts can carry sweeper code on a forked public chain
        cast("rpc", "anvil_setBalance", stealth, hex(10**18)) if False else sh("cast", "rpc", "anvil_setBalance", stealth, hex(10**18), "--rpc-url", RPC)
        auth = sh("cast", "wallet", "sign-auth", deleg, "--private-key", K5, "--rpc-url", RPC, "--self-broadcast", "--force")
        fp = sh("cast", "keccak", "0x" + pk.hex())
        t = sh("cast", "send", stealth, "setReserve(bytes32)", fp, "--auth", auth, "--force", "--private-key", K5, "--rpc-url", RPC, "--json")
        setup_gas, st = receipt_gas(t)
        assert cast("code", stealth).lower().startswith("0xef0100"), "delegation not set"
        res["delegation_setup_tx_gas_used"] = setup_gas

        nonce = 0
        intent = cast("call", stealth, "intent(address,uint256)(bytes32)", dest, "0").strip()
        psig = kp.sign_pure(bytes.fromhex(intent[2:]))
        data = sh("cast", "calldata", "pqSweep(bytes,address,bytes)", "0x" + pk.hex(), dest, "0x" + psig.hex())
        est = int(cast("estimate", stealth, data, "--from", relayer))
        bal0 = int(cast("balance", dest))
        t = sh("cast", "send", stealth, data, "--private-key", K1, "--rpc-url", RPC, "--json")
        used, st = receipt_gas(t)
        moved = int(cast("balance", dest)) - bal0
        res["pqSweep"] = {"tx_gas_used": used, "estimate_gas": est, "tx_status": st, "eth_moved_wei": moved,
                          "calldata": calldata_stats(data)}
        # replay must fail (nonce)
        r = subprocess.run(["cast", "call", stealth, data, "--from", relayer, "--rpc-url", RPC], capture_output=True, text=True)
        res["pqSweep"]["replay_reverts"] = r.returncode != 0

        # ECDSA baseline: fund again, sign the same intent with the stealth key (no EIP-191 prefix)
        sh("cast", "rpc", "anvil_setBalance", stealth, hex(10**18), "--rpc-url", RPC)
        intent1 = cast("call", stealth, "intent(address,uint256)(bytes32)", dest, "1").strip()
        sg = sh("cast", "wallet", "sign", "--no-hash", intent1, "--private-key", K5)
        r_, s_, v_ = sg[:66], "0x" + sg[66:130], int(sg[130:], 16)
        data = sh("cast", "calldata", "ecdsaSweep(address,uint8,bytes32,bytes32)", dest, str(v_), r_, s_)
        t = sh("cast", "send", stealth, data, "--private-key", K1, "--rpc-url", RPC, "--json")
        used, st = receipt_gas(t)
        res["ecdsaSweep_baseline"] = {"tx_gas_used": used, "tx_status": st, "calldata": calldata_stats(data)}
        res["note"] = "pqSweep and ecdsaSweep run the same code except the authorization check."
    finally:
        anvil.terminate()
    json.dump(res, open(a.out, "w"), indent=2)
    print(json.dumps(res, indent=2))

if __name__ == "__main__":
    main()
