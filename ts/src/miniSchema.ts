/** Minimal JSON Schema subset validator (type, const, enum, pattern, required, properties,
 * additionalProperties, items, oneOf, local $ref) so the vector schema check needs no new dependency. */
type S = Record<string, any>;
export function validate(schema: S, data: unknown, root: S = schema, path = "$"): string[] {
  if (schema.$ref) {
    const ref = String(schema.$ref).replace(/^#\//, "").split("/");
    let t: any = root; for (const k of ref) t = t?.[k];
    if (!t) return [path + ": bad $ref " + schema.$ref];
    return validate(t, data, root, path);
  }
  const e: string[] = [];
  if (schema.oneOf) {
    const ok = (schema.oneOf as S[]).filter((s) => validate(s, data, root, path).length === 0).length;
    if (ok !== 1) e.push(path + ": oneOf matched " + ok);
    return e;
  }
  if ("const" in schema && data !== schema.const) e.push(path + ": const");
  if (schema.enum && !schema.enum.includes(data)) e.push(path + ": enum " + JSON.stringify(data));
  const t = schema.type;
  const isObj = data !== null && typeof data === "object" && !Array.isArray(data);
  if (t === "object" && !isObj) return [...e, path + ": not object"];
  if (t === "array" && !Array.isArray(data)) return [...e, path + ": not array"];
  if (t === "string" && typeof data !== "string") return [...e, path + ": not string"];
  if (t === "boolean" && typeof data !== "boolean") return [...e, path + ": not boolean"];
  if (t === "integer" && !Number.isInteger(data)) return [...e, path + ": not integer"];
  if (schema.pattern && typeof data === "string" && !new RegExp(schema.pattern).test(data)) e.push(path + ": pattern");
  if (isObj) {
    const o = data as Record<string, unknown>;
    for (const r of schema.required ?? []) if (!(r in o)) e.push(path + ": missing " + r);
    for (const [k, v] of Object.entries(o)) {
      if (schema.properties?.[k]) e.push(...validate(schema.properties[k], v, root, path + "." + k));
      else if (schema.additionalProperties === false) e.push(path + ": extra " + k);
      else if (typeof schema.additionalProperties === "object") e.push(...validate(schema.additionalProperties, v, root, path + "." + k));
    }
  }
  if (Array.isArray(data) && schema.items) data.forEach((x, i) => e.push(...validate(schema.items, x, root, path + "[" + i + "]")));
  return e;
}
