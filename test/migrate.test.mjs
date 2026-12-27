// The move of artifacts off an old version of their schema, without a tenant: fetch is stubbed.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { client } from "../lib/coshare.mjs";
import { migrateVersion } from "../lib/migrate.mjs";

const real = globalThis.fetch;
afterEach(() => { globalThis.fetch = real; });

/**
 * A tenant with an old version `v1` and a new one `v2`. As CoShare does, it refuses to migrate an
 * artifact while an attribute v2 lacks has no stored mapping, and lists artifacts in pages of two.
 */
const tenant = ({ v1, v2, holds, refuse = [] }) => {
  const calls = [];
  let mapped = {};
  const answer = (method, url, body) => {
    const p = url.pathname.replace("/api/v1", "");
    if (p === "/schemas/v1/attributes") return { items: v1.map((n) => ({ coshareName: n })) };
    if (p === "/schemas/v2/attributes") return { items: v2.map((n) => ({ coshareName: n })) };
    if (p === "/schemas/v1/artifacts") {
      const page = Number(url.searchParams.get("page") ?? 0);
      const next = holds.length > (page + 1) * 2 ? { next: { href: `https://coshare.test/api/v1/schemas/v1/artifacts?page=${page + 1}` } } : {};
      return { _links: next, data: holds.slice(page * 2, page * 2 + 2).map((id) => ({ coshareUUID: id })) };
    }
    if (method === "PUT" && p === "/schemas/v2/migration-mappings") { assert.equal(url.searchParams.get("fromVersionUUID"), "v1"); mapped = body; return body; }
    const id = p.match(/^\/artifacts\/(.+)\/migrate$/)?.[1];
    if (id) {
      assert.equal(url.searchParams.get("toSchemaUUID"), "v2");
      const lost = v1.filter((n) => !v2.includes(n) && mapped[n]?.action !== "IGNORE");
      if (lost.length || refuse.includes(id)) return { success: false, errorMessage: lost.length ? `UNMAPPED_ATTRIBUTE_LOSS ${lost}` : "no" };
      return { success: true };
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
  globalThis.fetch = async (url, init) => {
    const u = new URL(url), body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path: u.pathname.replace("/api/v1", ""), body });
    return new Response(JSON.stringify(answer(init.method, u, body)), { status: 200 });
  };
  return calls;
};
const cs = (o) => client({ base: "https://coshare.test", token: "t", ...o });

test("artifacts leave an old version whose attributes the new one drops, each drop named first", async () => {
  const calls = tenant({ v1: ["name", "owner", "operator"], v2: ["name", "seats"], holds: ["a", "b", "c"] });
  const out = await migrateVersion(cs(), "v1", "v2");
  assert.deepEqual(out, { held: 3, moved: 3, dropped: ["owner", "operator"], failed: [] });
  assert.deepEqual(calls.filter((c) => c.method === "PUT").map((c) => c.body), [{ owner: { sourceAttribute: "owner", action: "IGNORE" }, operator: { sourceAttribute: "operator", action: "IGNORE" } }]);
});

test("a new version that drops nothing stores no mapping", async () => {
  const calls = tenant({ v1: ["name"], v2: ["name", "seats"], holds: ["a"] });
  assert.equal((await migrateVersion(cs(), "v1", "v2")).moved, 1);
  assert.equal(calls.filter((c) => c.method === "PUT").length, 0);
});

test("an old version that holds nothing is left alone", async () => {
  const calls = tenant({ v1: ["name", "owner"], v2: ["name"], holds: [] });
  assert.deepEqual(await migrateVersion(cs(), "v1", "v2"), { held: 0, moved: 0, dropped: [], failed: [] });
  assert.equal(calls.length, 1);
});

test("an artifact CoShare refuses to migrate is named with its reason, and the others still move", async () => {
  tenant({ v1: ["name"], v2: ["name"], holds: ["a", "b"], refuse: ["a"] });
  const out = await migrateVersion(cs(), "v1", "v2");
  assert.equal(out.moved, 1);
  assert.deepEqual(out.failed, [{ id: "a", text: "no" }]);
});

test("a dry run counts what an old version holds and writes nothing", async () => {
  const calls = tenant({ v1: ["name", "owner"], v2: ["name"], holds: ["a", "b", "c"] });
  const out = await migrateVersion(cs({ dry: true }), "v1", "v2");
  assert.deepEqual([out.held, out.moved, out.dropped], [3, 0, ["owner"]]);
  assert.ok(calls.every((c) => c.method === "GET"));
});
