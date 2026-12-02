#!/usr/bin/env node
// One-command update for Replit: bring this workspace in line with GitHub,
// check it, and say whether it is safe to publish.
//
//   pnpm run update        (pnpm projects)
//   npm run update         (npm projects)
//
// Options:
//   --branch <name>   pull a branch other than GitHub's default branch
//   --no-push         do not push the result back to GitHub
//   --ignore-branch <name>
//                     do not stop for unpushed work on that local branch
//                     (repeatable; or list them in "ignoreBranches")
//
// Checks come from scripts/update-checks.json. Each check is
//   { "name": "Typecheck", "cmd": "pnpm run typecheck", "baselineErrors": 29 }
// "baselineErrors" lets a check that already fails on GitHub keep passing as
// long as the number of TypeScript errors does not go up.
// "optional": true turns a failure into a warning instead of a blocker.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
const bold = paint("1");
const green = paint("32");
const red = paint("31");
const yellow = paint("33");
const dim = paint("2");

const results = [];
const notes = [];
const record = (step, status, detail = "") => results.push({ step, status, detail });

function git(...gitArgs) {
  const r = spawnSync("git", gitArgs, { encoding: "utf8" });
  return { ok: r.status === 0, out: (r.stdout || "").trimEnd(), err: (r.stderr || "").trim() };
}

function heading(text) {
  console.log(`\n${bold(`== ${text}`)}`);
}

function stop(reason, help = []) {
  console.log(`\n${red(bold("Stopped:"))} ${reason}`);
  for (const line of help) console.log(`  ${line}`);
  finish(false, reason);
}

function finish(safe, reason) {
  heading("Summary");
  for (const r of results) {
    const mark =
      r.status === "pass" ? green("PASS") : r.status === "warn" ? yellow("WARN") : r.status === "skip" ? dim("SKIP") : red("FAIL");
    console.log(`  ${mark}  ${r.step}${r.detail ? dim(`  (${r.detail})`) : ""}`);
  }
  for (const n of notes) console.log(`  ${yellow("NOTE")}  ${n}`);
  console.log("");
  if (safe) {
    const warned = results.some((r) => r.status === "warn");
    console.log(green(bold(`SAFE TO PUBLISH: the workspace matches GitHub and ${warned ? "nothing got worse (WARN lines are known, older issues)" : "every check passed"}.`)));
    console.log("Next: press Publish (Republish) in Replit.");
  } else {
    console.log(red(bold(`DO NOT PUBLISH: ${reason}`)));
  }
  console.log("");
  process.exit(safe ? 0 : 1);
}

// Run a shell command, show its output live, and keep a copy for counting errors.
function run(cmd) {
  return new Promise((done) => {
    const child = spawn(cmd, { shell: true, stdio: ["inherit", "pipe", "pipe"], env: { ...process.env, FORCE_COLOR: "0" } });
    let output = "";
    child.stdout.on("data", (d) => {
      output += d;
      process.stdout.write(d);
    });
    child.stderr.on("data", (d) => {
      output += d;
      process.stderr.write(d);
    });
    child.on("close", (code) => done({ code: code ?? 1, output }));
  });
}

const packageManager = existsSync("pnpm-lock.yaml") ? "pnpm" : "npm";
let config = { checks: [] };
const configPath = join("scripts", "update-checks.json");
if (existsSync(configPath)) {
  try {
    config = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (e) {
    stop(`${configPath} is not valid JSON (${e.message}).`);
  }
}

// 1. Where are we?
heading("Checking the workspace");
if (!git("rev-parse", "--git-dir").ok) stop("this folder is not a git repository.");
if (existsSync(join(".git", "MERGE_HEAD")) || existsSync(join(".git", "rebase-merge")) || existsSync(join(".git", "rebase-apply"))) {
  stop("a merge or rebase is still half finished in this workspace.", [
    "Finish it in the Replit Git pane, or cancel it with:",
    "  git merge --abort      (or: git rebase --abort)",
    "then run this command again.",
  ]);
}

const current = git("rev-parse", "--abbrev-ref", "HEAD").out;
if (!current || current === "HEAD") stop("the workspace is not on a branch (detached HEAD).", ["Switch to the main branch first, for example: git checkout main"]);

let target = option("--branch") || config.branch;
if (!target) {
  const head = git("ls-remote", "--symref", "origin", "HEAD");
  const match = head.out.match(/ref: refs\/heads\/(\S+)\s+HEAD/);
  if (!head.ok || !match) {
    stop("could not reach GitHub to find the default branch.", [head.err || "Check the internet connection and that the origin remote is set.", "You can name the branch yourself: pnpm run update -- --branch main"]);
  }
  target = match[1];
}
// Branch safety. The ODOS workspace once had its real work on a Replit-only
// branch while GitHub's main was months old. Switching to main and publishing
// put the old version live. These checks stop before that can happen again.
const ignoredBranches = new Set([
  ...args.filter((_, i) => args[i - 1] === "--ignore-branch"),
  ...(Array.isArray(config.ignoreBranches) ? config.ignoreBranches : []),
]);
const countCommits = (...range) => Number(git("rev-list", "--count", ...range).out || 0);
const listCommits = (range, limit = 5) =>
  git("log", "--no-merges", `--max-count=${limit}`, "--format=%h %ad %s", "--date=short", ...range).out.split("\n").filter(Boolean);
const onGitHub = (branch) => {
  const r = git("ls-remote", "--heads", "origin", branch);
  return r.ok ? r.out.length > 0 : null;
};

// Secret-looking paths. Pushing a branch publishes its whole history, and the
// repositories are public, so never advise a push that would expose them.
const SENSITIVE = [
  /^\.claude-config\//,
  /(^|\/)\.credentials\.json$/,
  /(^|\/)\.env(\.[^/]*)?$/,
  /(^|\/)id_(rsa|ed25519|ecdsa)$/,
  /\.(pem|key|p12|pfx)$/,
];
const isSensitive = (p) => !/\.env\.(example|sample|template)$/.test(p) && SENSITIVE.some((re) => re.test(p));
const pushAdvice = (branch) => {
  const history = git("log", "--format=", "--name-only", "--diff-filter=AM", branch, "--not", "--remotes=origin").out;
  const secrets = [...new Set(history.split("\n").filter((p) => p && isSensitive(p)))];
  if (!secrets.length) return [`  git push -u origin ${branch}`];
  return [
    `  Do not push "${branch}" yet. Its history has secret-looking files that GitHub would make public:`,
    ...secrets.slice(0, 5).map((p) => `    ${p}`),
    ...(secrets.length > 5 ? [`    ...and ${secrets.length - 5} more`] : []),
    "  Ask Claude to remove them from the history first. If one holds a password, key or login, change it.",
  ];
};

if (current !== target) {
  // Only suggest switching when the target already holds every commit here.
  const fetchedTarget = git("fetch", "origin", target);
  if (!fetchedTarget.ok) {
    stop(`the workspace is on branch "${current}", and "${target}" could not be downloaded to compare.`, [
      fetchedTarget.err,
      "Do not switch branches until this has been checked.",
    ]);
  }
  const range = [`origin/${target}..HEAD`];
  const missing = countCommits(...range);
  if (missing > 0) {
    record("Branch check", "fail", `"${current}" has ${missing} commit(s) that "${target}" lacks`);
    stop(`the workspace is on branch "${current}", which has ${missing} commit(s) that GitHub's "${target}" does not have. Do not switch to "${target}": publishing it would put an older version live.`, [
      `Newest commits that only "${current}" has:`,
      ...listCommits(range).map((c) => `  ${c}`),
      ...(missing > 5 ? [`  ...and ${missing - 5} more`] : []),
      "",
      `If "${current}" is the branch you publish from:`,
      ...(onGitHub(current) === false ? [`  It is not on GitHub yet:`, ...pushAdvice(current)] : []),
      `  ${packageManager} run update -- --branch ${current}`,
      `To keep publishing from "${target}" instead, get "${current}" onto GitHub and ask Claude to merge it into "${target}" first.`,
    ]);
  }
  stop(`the workspace is on branch "${current}", but GitHub's main line is "${target}".`, [
    `"${target}" already has every commit on "${current}", so switching loses nothing.`,
    `Switch with: git checkout ${target}`,
    `Or, if "${current}" is really the branch you publish from: ${packageManager} run update -- --branch ${current}`,
  ]);
}
console.log(`Branch: ${target}`);

// A local branch with commits that are neither on this branch nor on GitHub
// usually means the workspace was switched away from where the real work is.
// Replit's own gitsafe-backup branches are skipped.
const stranded = git("for-each-ref", "--format=%(refname:short)", "refs/heads").out
  .split("\n")
  .filter((b) => b && b !== current && !ignoredBranches.has(b) && !b.startsWith("gitsafe-backup/"))
  .map((branch) => {
    const range = [branch, "--not", "HEAD", "--remotes=origin"];
    return { branch, count: countCommits(...range), newest: listCommits(range, 1)[0] || "" };
  })
  .filter((b) => b.count > 0);
if (stranded.length) {
  record("Branch check", "fail", `${stranded.length} other branch(es) hold work that is not here or on GitHub`);
  stop(`other branches in this workspace have work that is not on "${current}" and not on GitHub. You may be on the wrong branch.`, [
    ...stranded.map((b) => `  ${b.branch}: ${b.count} commit(s), newest ${b.newest}`),
    "",
    "If that branch is the real app, switch back to it and publish from it:",
    `  git checkout ${stranded[0].branch}`,
    ...pushAdvice(stranded[0].branch),
    `  ${packageManager} run update -- --branch ${stranded[0].branch}`,
    "If you checked and that work is not needed, skip it:",
    `  ${packageManager} run update -- ${stranded.map((b) => `--ignore-branch ${b.branch}`).join(" ")}`,
    "Not sure? Ask Claude before publishing.",
  ]);
}
record("Branch check", "pass", ignoredBranches.size ? `ignored: ${[...ignoredBranches].join(", ")}` : "");

// 2. Unsaved edits would be mixed into the pull, so refuse.
const dirty = git("status", "--porcelain", "--untracked-files=no").out;
if (dirty) {
  const files = dirty.split("\n").map((l) => l.slice(3));
  record("No unsaved edits", "fail", `${files.length} changed file(s)`);
  stop("there are edits in Replit that are not committed yet.", [
    ...files.slice(0, 20).map((f) => `  ${f}`),
    ...(files.length > 20 ? [`  ...and ${files.length - 20} more`] : []),
    "",
    "Keep them:     git add -A && git commit -m \"Replit edits\"   then run this again",
    "Throw away:    git restore <file>   (or git restore . for all of them)",
    "Not sure which? Ask Claude before throwing anything away.",
  ]);
}
const untracked = git("status", "--porcelain").out.split("\n").filter((l) => l.startsWith("??")).length;
record("No unsaved edits", "pass", untracked ? `${untracked} untracked item(s) left alone` : "");

// 3. Pull. Merge (never rebase) so Replit's own "Published your App" commits are kept.
heading(`Pulling ${target} from GitHub`);
git("config", "pull.rebase", "false");
const before = git("rev-parse", "HEAD").out;
const fetched = git("fetch", "origin", target);
if (!fetched.ok) {
  record("Pull from GitHub", "fail", "fetch failed");
  if (onGitHub(target) === false) {
    stop(`branch "${target}" is not on GitHub yet. Push it first, then run this command again.`, pushAdvice(target));
  }
  stop("could not download from GitHub.", [fetched.err]);
}
const pulled = spawnSync("git", ["pull", "--no-rebase", "--no-edit", "origin", target], { stdio: "inherit" });
if (pulled.status !== 0) {
  const conflicts = git("diff", "--name-only", "--diff-filter=U").out;
  if (existsSync(join(".git", "MERGE_HEAD"))) git("merge", "--abort");
  record("Pull from GitHub", "fail", conflicts ? "merge conflict" : "pull failed");
  stop(
    conflicts ? "GitHub and Replit changed the same lines. The pull was undone, so the workspace is as it was." : "git pull failed (see the message above).",
    conflicts ? [...conflicts.split("\n").map((f) => `  ${f}`), "", "Ask Claude to resolve this on GitHub, then run this again."] : [],
  );
}
const after = git("rev-parse", "HEAD").out;
const newCommits = before === after ? [] : git("log", "--oneline", "--no-merges", `${before}..${after}`).out.split("\n").filter(Boolean);
const changedFiles = before === after ? [] : git("diff", "--name-only", before, after).out.split("\n").filter(Boolean);
if (before === after) {
  record("Pull from GitHub", "pass", "already up to date");
} else {
  record("Pull from GitHub", "pass", `${newCommits.length} new commit(s), ${changedFiles.length} file(s) changed`);
  console.log("\nNew commits:");
  for (const c of newCommits.slice(0, 15)) console.log(`  ${c}`);
  if (newCommits.length > 15) console.log(`  ...and ${newCommits.length - 15} more`);
}

// 4. Install dependencies.
heading("Installing dependencies");
const lockChanged = changedFiles.some((f) => /(^|\/)(package\.json|pnpm-lock\.yaml|package-lock\.json|pnpm-workspace\.yaml)$/.test(f));
let installCmd = null;
if (packageManager === "pnpm") installCmd = "pnpm install --frozen-lockfile";
else if (lockChanged || !existsSync("node_modules")) installCmd = "npm ci --no-audit --no-fund";
if (installCmd) {
  console.log(dim(`$ ${installCmd}`));
  const r = await run(installCmd);
  if (r.code !== 0) {
    record("Install dependencies", "fail");
    stop("installing dependencies failed (see the output above).");
  }
  record("Install dependencies", "pass");
} else {
  console.log("Nothing to install: package files did not change.");
  record("Install dependencies", "skip", "package files unchanged");
}

// Database schema changes are not applied automatically: say so.
const schemaFiles = changedFiles.filter((f) => /(^|\/)(lib\/db\/|migrations?\/|drizzle\/|schema\.(ts|js|sql)$)/.test(f));
if (schemaFiles.length) {
  const push = existsSync(join("lib", "db", "package.json")) ? ` Update the development database with: ${packageManager} --filter db push` : "";
  notes.push(`Database files changed (${schemaFiles.length}).${push} Publishing will show any production schema change for you to approve.`);
}

// 5. Checks.
let blocked = null;
for (const check of config.checks || []) {
  heading(check.name);
  console.log(dim(`$ ${check.cmd}`));
  const r = await run(check.cmd);
  const tsErrors = (r.output.match(/error TS\d+/g) || []).length;
  if (r.code === 0) {
    record(check.name, "pass");
    if (typeof check.baselineErrors === "number" && check.baselineErrors > 0) {
      notes.push(`${check.name} is now clean. Set "baselineErrors" to 0 in ${configPath} so new errors are caught.`);
    }
  } else if (typeof check.baselineErrors === "number" && tsErrors > 0 && tsErrors <= check.baselineErrors) {
    record(check.name, "warn", `${tsErrors} known error(s), not more than the ${check.baselineErrors} already on GitHub`);
    if (tsErrors < check.baselineErrors) notes.push(`${check.name} dropped to ${tsErrors} errors. Lower "baselineErrors" in ${configPath} to ${tsErrors}.`);
  } else if (check.optional) {
    record(check.name, "warn", "failed, but marked optional");
  } else {
    const detail = typeof check.baselineErrors === "number" ? `${tsErrors} error(s), baseline is ${check.baselineErrors}` : `exit code ${r.code}`;
    record(check.name, "fail", detail);
    blocked ??= `${check.name} failed (${detail}).`;
  }
}
if (!(config.checks || []).length) record("Checks", "skip", `none set in ${configPath}`);

// 6. Push back so GitHub has Replit's commits too.
heading("Syncing back to GitHub");
const ahead = Number(git("rev-list", "--count", `origin/${target}..HEAD`).out || 0);
if (flag("--no-push")) {
  record("Push to GitHub", "skip", "--no-push");
} else if (ahead === 0) {
  console.log("GitHub already has everything.");
  record("Push to GitHub", "pass", "nothing to push");
} else {
  const pushed = spawnSync("git", ["push", "origin", `HEAD:${target}`], { stdio: "inherit" });
  if (pushed.status === 0) record("Push to GitHub", "pass", `${ahead} commit(s)`);
  else {
    record("Push to GitHub", "warn", "push failed");
    notes.push("Could not push to GitHub from the Shell. Use Push in the Replit Git pane. This does not block publishing.");
  }
}

finish(!blocked, blocked);
