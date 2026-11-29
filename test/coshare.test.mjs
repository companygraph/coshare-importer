// The importer's view of CoShare's artifact lifecycle, without a tenant.
import { test } from "node:test";
import assert from "node:assert/strict";
import { releaseSteps } from "../lib/coshare.mjs";

test("a draft is released through review, a review by activation, and an active artifact stays", () => {
  assert.deepEqual(releaseSteps("DRAFT"), ["submit-review", "activate"]);
  assert.deepEqual(releaseSteps("REVIEW"), ["activate"]);
  assert.deepEqual(releaseSteps("ACTIVE"), []);
});

test("a deprecated or archived artifact has no way back to active", () => {
  for (const s of ["DEPRECATED", "ARCHIVED", "PURGED", undefined]) assert.equal(releaseSteps(s), null);
});
