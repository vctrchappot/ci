import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Decides which CI suites a change set needs, and whether a push to the default branch can skip them because the
// identical tree already passed on its pull request. Reads .github/ci.json. Fails safe: anything unknown runs everything.
//   node actions/scope/scope.mjs         (inside a GitHub Actions job, after a full checkout)

/** Glob to RegExp: `**` crosses folders, `*` and `?` stay inside one, `{a,b}` alternates. */
export function globToRegExp(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          out += "(?:.*/)?";
        } else out += ".*";
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end === -1) out += "\\{";
      else {
        const parts = glob.slice(i + 1, end).split(",");
        out += `(?:${parts.map((part) => globToRegExp(part).source.slice(1, -1)).join("|")})`;
        i = end;
      }
    } else out += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

/** Does `file` match a list of globs where a leading `!` takes files back out (last match wins)? */
export function matches(file, globs = []) {
  let hit = false;
  for (const glob of globs) {
    const negated = glob.startsWith("!");
    if (globToRegExp(negated ? glob.slice(1) : glob).test(file)) hit = !negated;
  }
  return hit;
}

/**
 * Which suites a change set needs. Critical paths and files nobody has classified run everything.
 * `verify` is the cheap suite (format, lint, types, unit tests) and runs for every change that is not ignored.
 * @param {string[]} files changed paths
 * @param {{ignore?: string[], critical?: string[], verifyOnly?: string[], suites: Record<string, string[]>}} policy
 * @param {{force?: boolean}} options
 */
export function decide(files, policy, { force = false } = {}) {
  const names = Object.keys(policy.suites);
  const flags = (value) => Object.fromEntries(names.map((name) => [name, value]));
  if (force) return { suites: flags(true), critical: false, reason: "forced" };
  if (files.length === 0) return { suites: flags(true), critical: false, reason: "empty diff: running everything" };
  const relevant = files.filter((file) => !matches(file, policy.ignore));
  if (relevant.length === 0) return { suites: flags(false), critical: false, reason: "ignored files only" };
  const critical = relevant.find((file) => matches(file, policy.critical));
  if (critical) return { suites: flags(true), critical: true, reason: `critical: ${critical}` };
  const scoped = names.filter((name) => name !== "verify");
  const unclassified = relevant.find(
    (file) => !matches(file, policy.verifyOnly) && !scoped.some((name) => matches(file, policy.suites[name])),
  );
  if (unclassified) return { suites: flags(true), critical: false, reason: `unclassified: ${unclassified}` };
  const suites = flags(false);
  suites.verify = true;
  for (const name of scoped) suites[name] = relevant.some((file) => matches(file, policy.suites[name]));
  return { suites, critical: false, reason: "path groups" };
}

const run = (command, args) => spawnSync(command, args, { encoding: "utf8" });
const out = (command, args) => {
  const result = run(command, args);
  return result.status === 0 ? result.stdout.trim() : null;
};

/**
 * What GitHub knows about earlier commits. Separate from the decision so it can be tested without GitHub.
 * @returns {{
 *   gate: (commit: string) => string,
 *   proof: (commit: string, tree: string) => { head: string, full: boolean } | "no-pr" | null,
 *   tree: (commit: string) => string | null,
 *   parent: (commit: string) => string | null,
 * }}
 */
export function githubLookups(repo) {
  return {
    // Called as a reusable workflow, the gate job is reported as "<caller job> / check". Empty while it still runs.
    gate: (commit) =>
      out("gh", [
        "api",
        `repos/${repo}/commits/${commit}/check-runs?per_page=100`,
        "--jq",
        '[.check_runs[] | select((.name=="check" or (.name|endswith(" / check"))) and .status=="completed")] | sort_by(.completed_at) | last | .conclusion // empty',
      ]) ?? "",
    proof: (commit, tree) => {
      const heads = out("gh", ["api", `repos/${repo}/commits/${commit}/pulls`, "--jq", ".[].head.sha"]);
      if (!heads) return "no-pr";
      let found = null;
      for (const head of heads.split("\n")) {
        const marks = out("gh", [
          "api",
          `repos/${repo}/commits/${head}/statuses?per_page=100`,
          "--jq",
          '.[] | select(.context=="ci/verified-tree" and .state=="success") | .description',
        ])?.split("\n");
        if (marks?.includes(`tree:${tree} full`)) return { head, full: true };
        if (marks?.includes(`tree:${tree}`)) found = { head, full: false };
      }
      return found;
    },
    tree: (commit) => out("git", ["rev-parse", `${commit}^{tree}`]),
    parent: (commit) => out("git", ["rev-parse", "--verify", "--quiet", `${commit}^1`]),
  };
}

/**
 * Is the commit before this push good? A finished gate answers it. While that run is still going (merges in quick
 * succession), a commit whose tree passed on its pull request counts if the one before it does, back to a finished gate.
 */
export function baseState(commit, lookups, depth = 10) {
  const gate = lookups.gate(commit);
  if (gate === "success") return { green: true };
  if (gate) return { green: false, reason: `previous commit's gate was ${gate}` };
  const tree = lookups.tree(commit);
  const proof = tree ? lookups.proof(commit, tree) : null;
  const parent = lookups.parent(commit);
  if (depth <= 0 || !parent || !proof || proof === "no-pr") return { green: false, reason: "previous commit's gate was unknown" };
  return baseState(parent, lookups, depth - 1);
}

/**
 * The tree-already-verified lookup for pushes to the default branch. Returns { skip, reason }.
 * A tree that passed every suite on its pull request needs no second run, whatever it changed. A tree that passed only
 * the suites its paths asked for also needs a green commit before it and no critical path.
 */
export function verifiedTreeVerdict({ sha, before, tree, criticalChanged, forced = false }, lookups) {
  if (forced) return { skip: false, reason: "forced" };
  if (!before || /^0+$/.test(before)) return { skip: false, reason: "no previous commit" };
  const proof = lookups.proof(sha, tree);
  if (proof === "no-pr") return { skip: false, reason: "no pull request found for this commit" };
  if (!proof) return { skip: false, reason: "tree was not verified on a pull request" };
  const passed = `tree ${tree.slice(0, 10)} passed on PR head ${proof.head.slice(0, 10)}`;
  if (proof.full) return { skip: true, reason: `${passed} with every suite` };
  if (criticalChanged) return { skip: false, reason: "critical path changed" };
  const base = baseState(before, lookups);
  if (!base.green) return { skip: false, reason: base.reason };
  return { skip: true, reason: passed };
}

/** The reason to log for the default-branch lookup: a critical or forced run names the file or the force. */
export function lookupReason(lookup, verdict) {
  return lookup.reason === "critical path changed" || lookup.reason === "forced" ? verdict.reason : lookup.reason;
}

function main() {
  const env = process.env;
  const outputs = {};
  const write = () => {
    const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value}`);
    console.log(lines.join("\n"));
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  };
  const everything = (reason) => {
    Object.assign(outputs, { verify: true, ui: true, backend: true, skip: false, tree: "", full: false, reason });
    write();
  };
  try {
    const policyPath = env.POLICY || ".github/ci.json";
    if (!existsSync(policyPath)) return everything("no .github/ci.json");
    const policy = JSON.parse(readFileSync(policyPath, "utf8"));
    const event = env.GITHUB_EVENT_NAME;
    const onDefaultBranch = event === "push" && env.GITHUB_REF === `refs/heads/${env.DEFAULT_BRANCH || "master"}`;
    const labels = (env.PR_LABELS || "").split(",");
    const force = env.CI_FULL === "1" || labels.includes("ci:full");
    const base = event === "pull_request" ? env.PR_BASE : env.PUSH_BEFORE;
    const usable = base && !/^0+$/.test(base) && run("git", ["cat-file", "-e", `${base}^{commit}`]).status === 0;
    const files = usable ? out("git", ["diff", "--name-only", base, "HEAD"])?.split("\n").filter(Boolean) : null;
    if (!files) return everything("no usable base commit");
    const verdict = decide(files, policy, { force });
    const tree = out("git", ["rev-parse", "HEAD^{tree}"]) ?? "";
    const full = Object.values(verdict.suites).every(Boolean);
    Object.assign(outputs, verdict.suites, { skip: false, tree, full, reason: verdict.reason });
    if (onDefaultBranch) {
      // Pushes to the default branch used to run everything again. They may skip only if this exact tree passed on a PR.
      const lookup = verifiedTreeVerdict(
        { sha: env.GITHUB_SHA, before: base, tree, criticalChanged: verdict.critical, forced: force },
        githubLookups(env.GITHUB_REPOSITORY),
      );
      const enforce = env.CI_SKIP_VERIFIED === "1";
      console.log(
        `verified-tree: ${lookup.skip ? "WOULD SKIP" : "run"} (${lookupReason(lookup, verdict)}) ${enforce ? "[enforced]" : "[shadow: running everything anyway]"}`,
      );
      Object.assign(outputs, { verify: true, ui: true, backend: true, reason: lookupReason(lookup, verdict) });
      if (lookup.skip && enforce) Object.assign(outputs, { verify: false, ui: false, backend: false, skip: true });
    }
    write();
  } catch (error) {
    console.error(`scope failed, running everything: ${error?.message ?? error}`);
    everything("scope error");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
