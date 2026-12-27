// Link-format check for the deployment verification docs (D-115).
// A row of the "Verified deployments" table needs an Etherscan address link and a Sourcify link for the
// same address on the same chain. With no rows the file must say plainly that none is verified.
// Every explorer or Sourcify URL in the checked files must carry a 40 hex character address.

export const NONE_VERIFIED = "No deployed contract named in these docs is verified.";

const ETHERSCAN_HOSTS: Record<string, string> = {
  "etherscan.io": "1",
  "sepolia.etherscan.io": "11155111",
  "hoodi.etherscan.io": "560048",
};
const HEX40 = /^0x[0-9a-fA-F]{40}$/;
const URL_RE = /https?:\/\/[^\s)\]>|"'`]+/g;

export interface LinkProblem { file: string; line: number; message: string }

type Parsed = { kind: "etherscan" | "sourcify"; chain: string; address: string };

function parseUrl(raw: string): { parsed?: Parsed; error?: string } | null {
  let u: URL;
  try { u = new URL(raw); } catch { return { error: `malformed URL ${raw}` }; }
  const host = u.hostname;
  if (host in ETHERSCAN_HOSTS && u.pathname.startsWith("/address/")) {
    const address = u.pathname.slice("/address/".length).replace(/\/$/, "");
    if (!HEX40.test(address)) return { error: `Etherscan link without a 40 hex address: ${raw}` };
    return { parsed: { kind: "etherscan", chain: ETHERSCAN_HOSTS[host], address: address.toLowerCase() } };
  }
  if (host === "repo.sourcify.dev" || host === "sourcify.dev") {
    const m = /^\/contracts\/(?:full_match|partial_match)\/(\d+)\/([^/]*)\/?$/.exec(u.pathname);
    if (!m) {
      if (u.pathname.startsWith("/contracts/") || u.hash.startsWith("#/lookup")) return { error: `Sourcify link not in the form /contracts/full_match/<chainId>/<address>/ : ${raw}` };
      return null;
    }
    if (!HEX40.test(m[2])) return { error: `Sourcify link without a 40 hex address: ${raw}` };
    return { parsed: { kind: "sourcify", chain: m[1], address: m[2].toLowerCase() } };
  }
  return null;
}

/** Check one markdown file. `requireVerifiedSection` enforces the table or the plain none-verified sentence. */
export function checkDocLinks(file: string, text: string, requireVerifiedSection = false): LinkProblem[] {
  const out: LinkProblem[] = [];
  const lines = text.split("\n");
  const add = (line: number, message: string) => out.push({ file, line: line + 1, message });

  let fenced = false;
  lines.forEach((ln, i) => {
    if (ln.trimStart().startsWith("```")) { fenced = !fenced; return; }
    if (fenced) return; // format examples inside code fences
    for (const raw of ln.match(URL_RE) ?? []) {
      const r = parseUrl(raw.replace(/[.,;:#]+$/, "").replace(/#code$/, ""));
      if (r?.error) add(i, r.error);
    }
  });
  if (!requireVerifiedSection) return out;

  const start = lines.findIndex((l) => /^##\s+Verified deployments\s*$/.test(l));
  if (start < 0) { add(0, "missing '## Verified deployments' section"); return out; }
  let end = lines.findIndex((l, i) => i > start && /^##\s/.test(l));
  if (end < 0) end = lines.length;
  const body = lines.slice(start + 1, end);

  const rows: { line: number; cells: string[] }[] = [];
  body.forEach((l, j) => {
    const t = l.trim();
    if (!t.startsWith("|") || /^\|[\s:|-]+\|$/.test(t)) return;
    if (/^\|\s*Contract\s*\|/.test(t)) return;
    if (t.includes("<40 hex>")) return; // the format example inside the doc
    rows.push({ line: start + 1 + j, cells: t.split("|").slice(1, -1).map((c) => c.trim()) });
  });

  if (rows.length === 0) {
    if (!body.some((l) => l.trim() === NONE_VERIFIED)) add(start, `no verified rows and the sentence "${NONE_VERIFIED}" is missing`);
    return out;
  }
  if (body.some((l) => l.trim() === NONE_VERIFIED)) add(start, "doc says none is verified but the table has rows");
  for (const row of rows) {
    const found = (row.cells.join(" ").match(URL_RE) ?? [])
      .map((u) => parseUrl(u.replace(/[.,;:]+$/, "").replace(/#code$/, "")))
      .map((r) => r?.parsed).filter((p): p is Parsed => !!p);
    const e = found.filter((p) => p.kind === "etherscan");
    const s = found.filter((p) => p.kind === "sourcify");
    if (e.length !== 1 || s.length !== 1) { add(row.line, `row needs exactly one Etherscan and one Sourcify link (found ${e.length} and ${s.length})`); continue; }
    if (e[0].address !== s[0].address) add(row.line, "Etherscan and Sourcify links name different addresses");
    if (e[0].chain !== s[0].chain) add(row.line, `Etherscan chain ${e[0].chain} and Sourcify chain ${s[0].chain} differ`);
  }
  return out;
}

export const REQUIRED_SECTION = "What proofs and tests do not cover";

export function checkSectionPresent(file: string, text: string): LinkProblem[] {
  return new RegExp(`^##\\s+${REQUIRED_SECTION}\\s*$`, "m").test(text) ? [] : [{ file, line: 1, message: `missing section '## ${REQUIRED_SECTION}'` }];
}
