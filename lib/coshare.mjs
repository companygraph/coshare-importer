// The calls the importer makes to CoShare: REST under <base>/api/v1 and GraphQL at <base>/graphql.
// The address comes from COSHARE_API, the token from COSHARE_JWT; both are read when a client is made.

/**
 * The transitions that take an artifact from `state` to ACTIVE in CoShare's default artifact
 * lifecycle, DRAFT → REVIEW → ACTIVE, or null from a state that does not lead there.
 */
export const releaseSteps = (state) => ({ DRAFT: ["submit-review", "activate"], REVIEW: ["activate"], ACTIVE: [] })[state] ?? null;

export function client({ base = process.env.COSHARE_API || "https://api.coshare.ch", token = process.env.COSHARE_JWT, dry = false } = {}) {
  if (!token) throw new Error("COSHARE_JWT is not set: a CoShare token is needed to read or write a tenant");
  const api = `${base.replace(/\/$/, "")}/api/v1`;
  const auth = { Authorization: `Bearer ${token}` };

  async function call(method, url, body, { form = false } = {}) {
    const init = { method, headers: { ...auth } };
    if (form) init.body = body;
    else if (body !== undefined) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }
    const res = await fetch(url.startsWith("http") ? url : api + url, init);
    const text = await res.text();
    let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    return { status: res.status, ok: res.ok, json, text };
  }
  // A dry run reads everything and writes nothing.
  const write = async (...a) => (dry ? { status: 0, ok: true, json: null, dry: true } : call(...a));

  return {
    dry, call, write,
    graphql: async (query) => (await call("POST", `${base.replace(/\/$/, "")}/graphql`, { query })).json,
    /**
     * Every schema in the tenant but those made purgable: CoShare lists one, as PURGABLE, until its
     * purge, beside any later schema of its type.
     */
    schemas: async () => ((await call("GET", "/schemas")).json?.data ?? []).filter((s) => s.coshareState !== "PURGABLE"),
    /**
     * A bundle import. PRESERVE_INTERNAL keeps the UUIDs sent, of schemas and artifacts alike. On an
     * item the tenant already holds, FAIL refuses it, and OVERWRITE replaces its values and its
     * whole link set; an artifact keeps the state it is sent with.
     */
    importBundle: async (kind, bundleType, items, { conflict = "FAIL" } = {}) => {
      const fd = new FormData();
      fd.append("file", new Blob([JSON.stringify({ bundleType, bundleVersion: 1, exportedAt: Date.now(), itemCount: items.length, items })], { type: "application/json" }), `${kind}.json`);
      return write("POST", `/bundles/${kind}/import/upload?uuidHandling=PRESERVE_INTERNAL&conflictStrategy=${conflict}`, fd, { form: true });
    },
    /** A schema's groups. */
    groups: async (schemaUuid) => (await call("GET", `/schemas/${schemaUuid}/groups`)).json?._embedded?.attributeGroups ?? [],
    /**
     * A schema's attributes, ungrouped and grouped alike, each with `group`, its group's name or
     * null, and `groupUUID`, from the group CoShare names on each as `coshareGroup`.
     */
    attributes: async (schemaUuid) => ((await call("GET", `/schemas/${schemaUuid}/attributes`)).json?.items ?? []).map((a) => ({ ...a, group: a.coshareGroup?.path ?? null, groupUUID: a.coshareGroup?.coshareUUID ?? null })),
    /** The artifacts one schema version holds, whatever its state, through every page of the list. */
    artifactsOf: async (schemaUuid) => {
      const out = [];
      for (let next = `/schemas/${schemaUuid}/artifacts`; next;) {
        const r = await call("GET", next);
        if (!r.ok) throw new Error(`the artifacts of ${schemaUuid} cannot be read: ${r.status} ${r.text.slice(0, 200)}`);
        out.push(...(r.json?.data ?? []));
        next = r.json?._links?.next?.href ?? null;
      }
      return out;
    },
    transition: (schemaUuid, name) => write("POST", `/schemas/${schemaUuid}/transition/${name}`, {}),
    /**
     * Artifacts of one type released, each `{ id, state }` moved from its state to ACTIVE. The bulk
     * transition runs the same actions on every artifact it is given, so they go by state, at most
     * 500 a call. Answers how many were released and, for each that was not, its id and why.
     */
    release: async (typeUuid, artifacts) => {
      const out = { released: 0, failed: [] };
      const byState = Map.groupBy(artifacts.filter((a) => a.state !== "ACTIVE"), (a) => a.state);
      for (const [state, list] of byState) {
        const actions = releaseSteps(state);
        if (!actions) { for (const a of list) out.failed.push({ id: a.id, text: `no way to ACTIVE from ${state}` }); continue; }
        for (let i = 0; i < list.length; i += 500) {
          const ids = list.slice(i, i + 500).map((a) => a.id);
          const r = await write("POST", `/schemas/${typeUuid}/artifacts/bulk-transition`, { artifactIds: ids, actions });
          if (r.dry) { out.released += ids.length; continue; }
          const results = r.json?.results ?? [];
          for (const id of ids) {
            const x = results.find((y) => y.artifactId === id);
            if (x?.success && x.state === "ACTIVE") out.released++; else out.failed.push({ id, text: x ? `${x.code ?? x.state}: ${x.message ?? ""}` : `${r.status} ${r.text.slice(0, 200)}` });
          }
        }
      }
      return out;
    },
  };
}
