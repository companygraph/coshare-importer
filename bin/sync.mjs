#!/usr/bin/env node
// COSHARE_JWT=… node bin/sync.mjs <instance> [--commit <ref>] [--confidentiality <0-3>] [--out <dir>] [--dry-run]
//
// Brings a tenant that already holds the instance to the instance at a commit, its working copy
// by default, and writes only what differs:
// - a page the tenant does not hold is imported, with its links;
// - a page whose digest differs from the tenant's is written again with a PUT, its values and
//   its whole link set, so a link the page no longer names is removed; the links other artifacts
//   have to it stay;
// - an artifact whose page is gone is deleted.
// A page whose digest the tenant already holds is left alone, and so is the commit it was last
// written at. Before the pages, the schemas: a type the tenant lacks is imported and published; a
// type whose schema changed, its purpose and writing rules included, takes a new version, since a
// published schema cannot change in place.
// Where the core or pack the type comes from moved, the new version is the unit's own: the whole
// schema is imported with conflictStrategy VERSION, which adds it to the type as a draft at the
// version sent. Where only the mapping changed, a draft is made with a patch bump and its
// attributes are changed in it. Either is published over the previous version, which CoShare
// deprecates, and the type's artifacts are migrated to it one by one, any an earlier sync left on
// an older version with them. The previous version is left
// deprecated: archiving it removes the artifacts migrated from it (seen 2026-11-28). Every page of
// such a type is then written again. A type the instance no longer has, or one with a
// draft or a review left over, stops the sync.
// Last, every artifact not yet ACTIVE is released, as one a migration leaves behind may be.
// Writes the bundles it compared to --out, by default <instance>/dist/coshare, so bin/verify.mjs
// can read the tenant against them, and sync-log.json beside them.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { convert, report } from "../lib/convert.mjs";
import { client } from "../lib/coshare.mjs";
import { planArtifacts, attributePlan, groupPlan, schemaDifferences, bumpOf, versionHolds, withTargets, asNewVersion, addressOf, droppedLinks } from "../lib/sync.mjs";
import { flatAttributes } from "../lib/convert.mjs";
import { writeArtifact } from "../lib/write.mjs";
import { migrateVersion } from "../lib/migrate.mjs";

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const root = args[0];
if (!root || root.startsWith("--")) { console.error("usage: COSHARE_JWT=… node bin/sync.mjs <instance> [--commit <ref>] [--confidentiality <0-3>] [--out <dir>] [--dry-run]"); process.exit(2); }
const level = opt("--confidentiality");
const cs = client({ dry: args.includes("--dry-run") });
const log = { startedAt: new Date().toISOString(), dry: cs.dry, steps: [], failures: [] };
const step = (name, data) => { log.steps.push({ name, ...data }); console.log(`${name}: ${JSON.stringify(data)}`); };
const fail = (what, detail) => { log.failures.push({ what, detail }); console.log(`  FAIL ${what}: ${String(detail).slice(0, 300)}`); };

const r = convert(root, { commit: opt("--commit"), confidentiality: level === null ? null : Number(level) });
const out = opt("--out") ?? path.join(root, "dist", "coshare");
const bundle = (bundleType, items) => ({ bundleType, bundleVersion: 1, exportedAt: Date.now(), itemCount: items.length, items });
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "schemas.bundle.json"), JSON.stringify(bundle("SCHEMA", r.schemas), null, 2));
fs.writeFileSync(path.join(out, "artifacts.bundle.json"), JSON.stringify(bundle("ARTIFACT", r.artifacts), null, 2));
fs.rmSync(path.join(out, "targets.json"), { force: true }); // written by importers before 2026-11-28
fs.writeFileSync(path.join(out, "report.md"), report(r));
step("instance", { name: r.instance, commit: r.commit, schemas: r.counts.schemas, artifacts: r.counts.artifacts, links: r.counts.links });

// The schemas: compared by type, each with the tenant's current, published version of it.
const lists = async () => (await cs.graphql("{ coshareSchemas(first: 500) { items { type listField } } }"))?.data?.coshareSchemas?.items ?? [];
const idsOf = async (type, fields = "coshareUUID") => {
  const field = (await lists()).find((x) => x.type === type)?.listField;
  return field ? (await cs.graphql(`{ ${field}(first: 5000) { ${fields} } }`))?.data?.[field] ?? [] : [];
};
let all = (await cs.schemas()).filter((s) => s.coshareType.startsWith("cg_"));
let byType = new Map(all.filter((s) => s.coshareState === "PUBLISHED").map((s) => [s.coshareType, s]));
const typeOfId = new Map(all.map((s) => [s.coshareUUID, s.coshareType]));
const typesOf = (a) => (a.coshareRefSchemaIds ?? []).map((id) => typeOfId.get(id) ?? id);
const bundleOf = new Map(r.schemas.map((s) => [s.coshareType, s]));
const blocked = [
  ...[...byType.keys()].filter((t) => !bundleOf.has(t)).map((t) => `${t} is gone`),
  ...all.filter((s) => ["DRAFT", "REVIEW"].includes(s.coshareState)).map((s) => `${s.coshareType} has a version in ${s.coshareState}`),
];
const added = r.schemas.filter((s) => !byType.has(s.coshareType));
const versioned = [];
for (const s of r.schemas) {
  const live = byType.get(s.coshareType);
  if (!live) continue;
  const attrs = await cs.attributes(live.coshareUUID);
  const plan = attributePlan(s, attrs, typesOf);
  const groups = groupPlan(s, await cs.groups(live.coshareUUID));
  const moved = !versionHolds(live.coshareVersion, s.coshareVersion);
  const differences = [...(moved ? [`${s.coshareType} ${live.coshareVersion}, its unit at ${s.coshareVersion}`] : []), ...schemaDifferences(s, attrs, typesOf), ...["cosharePurpose", "coshareWritingRules"].filter((k) => (live[k] ?? null) !== (s[k] ?? null)).map((k) => `${s.coshareType} ${k} differs`), ...groups.added.map((n) => `${s.coshareType} group ${n} is new`), ...groups.removed.map((n) => `${s.coshareType} group ${n} is gone`), ...groups.changed.map((c) => `${s.coshareType} group ${c.name}: ${c.what.join(", ")} differ`)];
  if (differences.length) versioned.push({ s, live, plan, differences, moved });
}
step("schemas", { compared: r.schemas.length, new: added.map((s) => s.coshareType), newVersion: versioned.map((v) => `${v.s.coshareType} ${v.live.coshareVersion} ${v.moved ? `→ ${v.s.coshareVersion}` : "+PATCH"}`), blocked });
for (const v of versioned.slice(0, 5)) for (const d of v.differences.slice(0, 8)) console.log(`  ${d}`);
if (blocked.length) {
  console.log("The sync stops: a type is gone or a version is unfinished. Finish or remove it in CoShare, or reload with bin/reset.mjs, then bin/load.mjs.");
  fs.writeFileSync(path.join(out, "sync-log.json"), JSON.stringify(log, null, 2));
  process.exit(1);
}
// Each attribute as a draft or an import takes it: targets that exist now by their current UUID.
const uuidOfType = (t) => byType.get(t)?.coshareUUID ?? bundleOf.get(t)?.coshareUUID;
const forTenant = (a) => withTargets(a, uuidOfType);

// New types: imported and published, as a load does.
if (added.length) {
  const res = await cs.importBundle("schemas", "SCHEMA", added.map((s) => ({ ...s, attributes: s.attributes.map(forTenant), groups: (s.groups ?? []).map((g) => ({ ...g, attributes: g.attributes.map(forTenant) })) })));
  if (!res.dry) {
    for (const it of res.json?.items ?? []) if (it.status !== "SUCCESS") fail(`schema ${added[it.index]?.coshareType}`, it.error ?? JSON.stringify(it));
    for (const s of added) for (const t of ["submit-review", "publish"]) { const y = await cs.transition(s.coshareUUID, t); if (!y.ok) { fail(`${t} ${s.coshareType}`, y.text); break; } }
  }
}

// Changed types: a new version each.
const versions = { made: 0 };
const publish = async (s, uuid, version) => {
  for (const t of ["submit-review", "publish"]) { const y = await cs.transition(uuid, t); if (!y.ok) { fail(`${t} ${s.coshareType} ${version}`, y.text); return false; } }
  versions.made++;
  return true;
};
// A type whose unit moved: its schema imported whole as a new version at the unit's version.
const unitMoved = versioned.filter((v) => v.moved);
if (unitMoved.length) {
  const sent = unitMoved.map((v) => ({ ...v, item: asNewVersion(v.s, randomUUID(), forTenant) }));
  const res = await cs.importBundle("schemas", "SCHEMA", sent.map((v) => v.item), { conflict: "VERSION" });
  if (!res.dry) {
    const items = res.json?.items ?? [];
    for (const [i, v] of sent.entries()) {
      const it = items.find((x) => x.index === i);
      if (it?.status !== "SUCCESS") { fail(`new version of ${v.s.coshareType}`, it?.error ?? JSON.stringify(it ?? res.text)); continue; }
      const uuid = res.json.uuidMapping?.[v.item.coshareUUID] ?? it.newUuid;
      const d = (await cs.call("GET", `/schemas/${uuid}`)).json;
      if (d?.coshareVersion !== v.s.coshareVersion || d?.coshareState !== "DRAFT") { fail(`new version of ${v.s.coshareType}`, `${d?.coshareVersion} ${d?.coshareState}, sent ${v.s.coshareVersion}`); continue; }
      await publish(v.s, uuid, v.s.coshareVersion);
    }
  }
}
// A type whose mapping alone changed: a draft with a patch bump, its attributes changed in it.
for (const { s, live, plan } of versioned.filter((v) => !v.moved)) {
  const made = await cs.write("POST", "/schemas/versions", { basedOn: live.coshareUUID, versionBumpType: bumpOf(live.coshareVersion, s.coshareVersion) });
  if (made.dry) continue;
  if (!made.ok) { fail(`new version of ${s.coshareType}`, made.text); continue; }
  const draft = made.json.coshareUUID;
  const k = "?keepVersion=true";
  let ok = true;
  const edit = async (method, url, body, what) => { const e = await cs.call(method, url, body); if (!e.ok) { ok = false; fail(`${s.coshareType} ${made.json.coshareVersion}: ${what}`, e.text); } return e; };
  // The draft's groups first, as the bundle has them; an attribute goes where the bundle puts it.
  const gp = groupPlan(s, await cs.groups(draft));
  const sentGroup = new Map((s.groups ?? []).map((g) => [g.coshareName, g]));
  const groupBody = (g) => ({ coshareName: g.coshareName, coshareDisplayName: g.coshareDisplayName, coshareDescription: g.coshareDescription, coshareOrder: g.coshareOrder });
  for (const n of gp.added) await edit("POST", `/schemas/${draft}/groups${k}`, groupBody(sentGroup.get(n)), `add group ${n}`);
  const draftGroups = new Map((await cs.groups(draft)).map((g) => [g.coshareName, g]));
  for (const c of gp.changed) await edit("PATCH", `/schemas/${draft}/groups/${draftGroups.get(c.name).coshareUUID}${k}`, groupBody(sentGroup.get(c.name)), `change group ${c.name}`);
  // An attribute that changed, its group included, is removed and made again where it belongs:
  // the migration carries no value across, and every page of the type is written again after it.
  const draftAttrs = new Map((await cs.attributes(draft)).map((a) => [a.coshareName, a]));
  const sent = new Map(flatAttributes(s).map((a) => [a.coshareName, a]));
  const body = (n) => { const { group, ...a } = forTenant(sent.get(n)); return a; };
  const where = (a) => (a.group ? `/schemas/${draft}/groups/${a.groupUUID}/attributes/${a.coshareUUID}` : `/schemas/${draft}/attributes/${a.coshareUUID}`);
  for (const n of [...plan.removed, ...plan.changed.map((c) => c.name)]) await edit("DELETE", `${where(draftAttrs.get(n))}${k}`, undefined, `remove ${n}`);
  for (const n of [...plan.added, ...plan.changed.map((c) => c.name)]) {
    const g = sent.get(n).group;
    await edit("POST", g ? `/schemas/${draft}/groups/${draftGroups.get(g).coshareUUID}/attributes${k}` : `/schemas/${draft}/attributes${k}`, body(n), `add ${n}${g ? ` in ${g}` : ""}`);
  }
  for (const n of gp.removed) await edit("DELETE", `/schemas/${draft}/groups/${draftGroups.get(n).coshareUUID}${k}`, undefined, `remove group ${n}`);
  // The description names the unit's version and the commit; a draft takes it, the purpose and
  // the writing rules with its version kept.
  const d = (await cs.call("GET", `/schemas/${draft}`)).json;
  if (d) { const e = await cs.call("PUT", `/schemas/${draft}?keepVersion=true`, { ...Object.fromEntries(Object.entries(d).filter(([k]) => !k.startsWith("_"))), coshareDescription: s.coshareDescription, cosharePurpose: s.cosharePurpose, coshareWritingRules: s.coshareWritingRules }); if (!e.ok) fail(`${s.coshareType}: description and guidance`, e.text); }
  if (!ok) continue;
  await publish(s, draft, made.json.coshareVersion);
}
if (versioned.length || added.length) {
  await cs.write("POST", "/schemas/resolve-references", { schemaUUIDs: (await cs.schemas()).filter((x) => x.coshareType.startsWith("cg_") && x.coshareState === "PUBLISHED").map((x) => x.coshareUUID) });
  all = (await cs.schemas()).filter((s) => s.coshareType.startsWith("cg_"));
  byType = new Map(all.filter((s) => s.coshareState === "PUBLISHED").map((s) => [s.coshareType, s]));
  step("versions", { made: versions.made, now: versioned.map((v) => `${v.s.coshareType} ${byType.get(v.s.coshareType)?.coshareVersion}`).slice(0, 10) });
  // A type's references to itself stayed on its previous version when a new one was published,
  // until CoShare fixed it on 2026-11-29; any its integrity check still names are repointed.
  const stale = ((await cs.call("GET", "/schemas/integrity")).json?.issues ?? []).filter((i) => i.code === "STALE_TARGET_VERSION" && bundleOf.has(i.schemaType) && i.fix?.action === "REPOINT");
  if (stale.length) {
    const fixed = await cs.write("POST", "/schemas/integrity/repair", { dryRun: false, issueIds: stale.map((i) => i.id) });
    const left = (fixed.json?.outcomes ?? []).filter((o) => o.status !== "FIXED");
    for (const o of left) fail(`repoint ${o.issueId}`, o.message);
    step("references to an old version", { repointed: stale.length - left.length, of: stale.length });
  }
}

// Every artifact still on an older version of its type, after the versions made above or left by a
// sync that stopped, migrated to the published one. One CoShare refuses stays where it is, and its
// page is left out of the plan: the tenant's lists show the published version only, so the page
// would look new.
const migrated = { held: 0, moved: 0, dropped: [] };
const rewrite = new Set(versioned.map((v) => v.s.coshareType));
const stuck = new Set();
for (const old of all.filter((s) => s.coshareState !== "PUBLISHED" && byType.has(s.coshareType))) {
  const m = await migrateVersion(cs, old.coshareUUID, byType.get(old.coshareType).coshareUUID);
  if (!m.held) continue;
  rewrite.add(old.coshareType);
  migrated.held += m.held; migrated.moved += m.moved;
  migrated.dropped.push(...m.dropped.map((n) => `${old.coshareType}.${n}`));
  for (const f of m.failed) { stuck.add(f.id); fail(`migrate ${old.coshareType} ${f.id}`, f.text); }
}
if (migrated.held) step("migrated", migrated);

// The artifacts the tenant holds, with their digests. A type that does not have the digest yet has
// just taken a new version, or is about to in a dry run, and every page of it is written again.
const live = new Map();
for (const type of byType.keys()) {
  // The digest sits in the bookkeeping group, or at the top on a type loaded before groups.
  const grouped = await idsOf(type, "coshareUUID companygraph { companygraph_digest }");
  const flat = grouped.length ? [] : await idsOf(type, "coshareUUID companygraph_digest");
  const held = grouped.length ? grouped : flat.length ? flat : await idsOf(type);
  for (const a of held) live.set(a.coshareUUID, { type, digest: a.companygraph?.companygraph_digest ?? a.companygraph_digest ?? null });
}
const plan = planArtifacts(r.artifacts.filter((a) => !stuck.has(a.coshareUUID)), live, { rewrite });
step("plan", { added: plan.added.length, changed: plan.changed.length, removed: plan.removed.length, unchanged: plan.unchanged.length, pages: [...plan.added, ...plan.changed].map((a) => addressOf(a)).slice(0, 20) });

// Added pages in one import, a link to a page later in the import waiting for it; then each changed
// page written over its artifact.
const t = { imported: 0, partial: 0, waiting: 0, dropped: 0, written: 0, deleted: 0 };
for (let i = 0; i < plan.added.length; i += 50) {
  const chunk = plan.added.slice(i, i + 50).map((a) => ({ ...a, coshareSchemaUUID: byType.get(a.coshareType)?.coshareUUID ?? a.coshareSchemaUUID }));
  const res = await cs.importBundle("artifacts", "ARTIFACT", chunk);
  if (res.dry) continue;
  for (const it of res.json?.items ?? []) {
    const a = chunk[it.index];
    if (it.status === "SUCCESS") { t.imported++; continue; }
    if (it.status !== "PARTIAL") { fail(`import ${addressOf(a)}`, it.error ?? JSON.stringify(it)); continue; }
    t.imported++; t.partial++;
    for (const f of it.failedReferences ?? []) if (f.waiting) t.waiting++; else { t.dropped++; fail(`link ${addressOf(a)}.${f.attribute} → ${f.refLabel}`, f.reason); }
  }
}
const schemaOfType = new Map(r.schemas.map((s) => [s.coshareType, s]));
for (const a of plan.changed) {
  const refAttrs = flatAttributes(schemaOfType.get(a.coshareType)).filter((x) => x.coshareType === "REFERENCE");
  const res = await writeArtifact(cs, { typeUuid: byType.get(a.coshareType).coshareTypeUUID, artifact: a, refAttrs });
  if (res.ok) t.written++; else fail(`write ${addressOf(a)}`, res.text);
}
for (const a of plan.removed) {
  const res = await cs.write("DELETE", `/schemas/${byType.get(a.coshareType).coshareTypeUUID}/artifacts/${a.coshareUUID}?force=true`);
  if (res.ok) t.deleted++; else fail(`delete ${a.coshareType} ${a.coshareUUID}`, res.text);
}
// The links of a reference a new version dropped stay after the migration, and go here.
const choices = droppedLinks((await cs.call("GET", "/schemas/integrity")).json?.issues ?? [], r.schemas);
const issueIds = Object.keys(choices);
if (issueIds.length) {
  // Named under issueIds too: without them the repair takes on every issue the report has.
  const res = await cs.write("POST", "/schemas/integrity/repair", { dryRun: false, issueIds, choices });
  const outcome = new Map((res.json?.outcomes ?? []).map((o) => [o.issueId, o]));
  const left = res.dry ? [] : issueIds.filter((id) => outcome.get(id)?.status !== "FIXED");
  for (const id of left) fail(`links of a dropped attribute ${id}`, outcome.get(id)?.message ?? `${res.status} ${res.text}`);
  step("links of dropped attributes", { attributes: issueIds.length, repaired: res.dry ? 0 : issueIds.length - left.length });
}
if (!cs.dry) {
  const waiting = ((await cs.call("GET", "/artifacts/unresolved-references")).json?.unresolvedReferences ?? []).filter((u) => u.refSchemaType?.startsWith("cg_"));
  for (const u of waiting.slice(0, 20)) fail(`link ${u.sourceArtifactId}.${u.attribute} → ${u.refLabel}`, "still waits for its target");
  t.stillWaiting = waiting.length;
}
step("written", t);

// Every artifact not yet ACTIVE released: an import keeps the ACTIVE it is sent with, and a
// migration may leave one behind.
const released = { released: 0, failed: 0 };
for (const [type, schema] of byType) {
  if (cs.dry) break;
  const res = await cs.release(schema.coshareTypeUUID, (await idsOf(type, "coshareUUID coshareState")).map((a) => ({ id: a.coshareUUID, state: a.coshareState })));
  released.released += res.released;
  for (const f of res.failed) { released.failed++; fail(`release ${type} ${f.id}`, f.text); }
}
step("released", released);

log.finishedAt = new Date().toISOString();
fs.writeFileSync(path.join(out, cs.dry ? "sync-plan.json" : "sync-log.json"), JSON.stringify(log, null, 2));
console.log(`${log.failures.length} failure(s)`);
process.exitCode = log.failures.length ? 1 : 0;
