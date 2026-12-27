// Moving artifacts off an old version of their schema. CoShare migrates an artifact only once every
// attribute the new version lacks has a stored mapping that says its value is dropped.

/**
 * Every artifact version `from` holds, migrated to version `to` one by one, once a mapping stored on
 * `to` names each attribute that goes. Nothing is lost by the drop: sync writes every page of the
 * type again after it. A version that holds nothing is left alone, and a dry run only counts.
 * @param {ReturnType<typeof import("./coshare.mjs").client>} cs
 * @param {string} from the old version's schema UUID
 * @param {string} to the new version's schema UUID
 * @returns {Promise<{ held: number, moved: number, dropped: string[], failed: { id: string, text: string }[] }>}
 */
export async function migrateVersion(cs, from, to) {
  const ids = (await cs.artifactsOf(from)).map((a) => a.coshareUUID);
  const out = { held: ids.length, moved: 0, dropped: [], failed: [] };
  if (!ids.length) return out;
  const kept = new Set((await cs.attributes(to)).map((a) => a.coshareName));
  out.dropped = (await cs.attributes(from)).map((a) => a.coshareName).filter((n) => !kept.has(n));
  if (out.dropped.length) {
    const m = await cs.write("PUT", `/schemas/${to}/migration-mappings?fromVersionUUID=${from}`, Object.fromEntries(out.dropped.map((n) => [n, { sourceAttribute: n, action: "IGNORE" }])));
    if (!m.ok) { out.failed = ids.map((id) => ({ id, text: `no mapping stored: ${m.status} ${m.text}` })); return out; }
  }
  for (const id of ids) {
    const m = await cs.write("POST", `/artifacts/${id}/migrate?toSchemaUUID=${to}`, {});
    if (m.dry) continue;
    if (m.ok && m.json?.success !== false) out.moved++; else out.failed.push({ id, text: m.json?.errorMessage ?? m.text });
  }
  return out;
}
