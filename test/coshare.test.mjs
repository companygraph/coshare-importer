// The importer's view of CoShare's API, without a tenant: fetch is stubbed where a call is made.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { releaseSteps, client } from "../lib/coshare.mjs";

const real = globalThis.fetch;
afterEach(() => { globalThis.fetch = real; });
/** A fetch that records each call and answers it with `answer(method, url, body)`. */
const stub = (answer) => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, url: String(url), body });
    return new Response(JSON.stringify(answer(init.method, String(url), body)), { status: 200 });
  };
  return calls;
};

test("a draft is released through review, a review by activation, and an active artifact stays", () => {
  assert.deepEqual(releaseSteps("DRAFT"), ["submit-review", "activate"]);
  assert.deepEqual(releaseSteps("REVIEW"), ["activate"]);
  assert.deepEqual(releaseSteps("ACTIVE"), []);
});

test("a deprecated or archived artifact has no way back to active", () => {
  for (const s of ["DEPRECATED", "ARCHIVED", "PURGED", undefined]) assert.equal(releaseSteps(s), null);
});

test("an attribute takes its group from the group CoShare names on it", async () => {
  stub(() => ({ items: [{ coshareName: "name", coshareGroup: null }, { coshareName: "why", coshareGroup: { path: "why", coshareUUID: "g1" } }] }));
  const got = await client({ token: "t" }).attributes("s");
  assert.deepEqual(got.map((a) => [a.coshareName, a.group, a.groupUUID]), [["name", null, null], ["why", "why", "g1"]]);
});

test("a release goes by state, 500 artifacts a call at most, and names each one that failed", async () => {
  const calls = stub((m, url, body) => ({ results: body.artifactIds.map((id) => (id === "r1" ? { artifactId: id, success: false, state: "REVIEW", code: "INVALID_ACTION", message: "no" } : { artifactId: id, success: true, state: "ACTIVE" })) }));
  const drafts = Array.from({ length: 501 }, (_, i) => ({ id: `d${i}`, state: "DRAFT" }));
  const out = await client({ token: "t" }).release("T", [...drafts, { id: "r1", state: "REVIEW" }, { id: "a1", state: "ACTIVE" }, { id: "x1", state: "ARCHIVED" }]);
  assert.deepEqual(calls.map((c) => [c.url.split("/api/v1")[1], c.body.artifactIds.length, c.body.actions.join(",")]), [
    ["/schemas/T/artifacts/bulk-transition", 500, "submit-review,activate"],
    ["/schemas/T/artifacts/bulk-transition", 1, "submit-review,activate"],
    ["/schemas/T/artifacts/bulk-transition", 1, "activate"],
  ]);
  assert.equal(out.released, 501);
  assert.deepEqual(out.failed.map((f) => f.id), ["r1", "x1"]);
});

test("a schema made purgable is left out of the schemas the importer reads", async () => {
  stub(() => ({ data: [{ coshareType: "cg_a", coshareState: "PUBLISHED" }, { coshareType: "cg_a", coshareState: "PURGABLE" }, { coshareType: "cg_b", coshareState: "ARCHIVED" }] }));
  const got = await client({ token: "t" }).schemas();
  assert.deepEqual(got.map((s) => [s.coshareType, s.coshareState]), [["cg_a", "PUBLISHED"], ["cg_b", "ARCHIVED"]]);
});
