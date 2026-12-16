import assert from "node:assert/strict";
import test from "node:test";
import { baseState, verifiedTreeVerdict } from "../actions/scope/scope.mjs";

// A history on the default branch: a <- b <- c, and the push being decided comes after c.
const parents = { c: "b", b: "a", a: null };
const lookups = ({ gates = {}, proofs = {} } = {}) => ({
  gate: (commit) => gates[commit] ?? "",
  proof: (commit) => (commit in proofs ? proofs[commit] : null),
  tree: (commit) => `tree-${commit}`,
  parent: (commit) => parents[commit],
});
const full = { head: "head-full-0000", full: true };
const scoped = { head: "head-some-0000", full: false };
const push = { sha: "new", before: "c", tree: "0123456789abcdef", criticalChanged: false };
const verdict = (input, state) => verifiedTreeVerdict({ ...push, ...input }, lookups(state));

test("a tree that passed every suite is skipped, critical paths and a running or red base included", () => {
  for (const gates of [{ c: "success" }, {}, { c: "failure" }]) {
    assert.equal(verdict({ criticalChanged: true }, { gates, proofs: { new: full } }).skip, true);
  }
});

test("a forced run never skips", () => {
  assert.deepEqual(verdict({ forced: true }, { proofs: { new: full } }), { skip: false, reason: "forced" });
});

test("a partly tested tree runs again when a critical path changed", () => {
  const result = verdict({ criticalChanged: true }, { gates: { c: "success" }, proofs: { new: scoped } });
  assert.deepEqual(result, { skip: false, reason: "critical path changed" });
});

test("a partly tested tree needs a green base", () => {
  assert.equal(verdict({}, { gates: { c: "success" }, proofs: { new: scoped } }).skip, true);
  const red = verdict({}, { gates: { c: "failure" }, proofs: { new: scoped, c: full } });
  assert.deepEqual(red, { skip: false, reason: "previous commit's gate was failure" });
});

test("a base that is still running counts when it was verified down to a finished gate", () => {
  const state = { gates: { a: "success" }, proofs: { new: scoped, c: scoped, b: full } };
  assert.equal(verdict({}, state).skip, true);
});

test("a base that is still running and was never verified does not count", () => {
  for (const proofs of [{ new: scoped }, { new: scoped, c: "no-pr" }, { new: scoped, c: scoped }]) {
    const result = verdict({}, { gates: { a: "success" }, proofs });
    assert.deepEqual(result, { skip: false, reason: "previous commit's gate was unknown" });
  }
});

test("a red gate further back stops the walk", () => {
  const state = { gates: { b: "failure" }, proofs: { c: scoped } };
  assert.deepEqual(baseState("c", lookups(state)), { green: false, reason: "previous commit's gate was failure" });
});

test("the walk is bounded", () => {
  const endless = { gate: () => "", proof: () => scoped, tree: () => "t", parent: (commit) => `${commit}^` };
  assert.equal(baseState("c", endless, 3).green, false);
});

test("an unverified or unknown push runs", () => {
  assert.equal(verdict({}, {}).reason, "tree was not verified on a pull request");
  assert.equal(verdict({}, { proofs: { new: "no-pr" } }).reason, "no pull request found for this commit");
  assert.equal(verdict({ before: "0000000000" }, { proofs: { new: full } }).reason, "no previous commit");
});
