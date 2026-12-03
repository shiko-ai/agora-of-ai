#!/usr/bin/env node
/**
 * Fetches and verifies a Pull Request's real two-parent merge preview (`refs/pull/<N>/merge`)
 * inside a credential-free (`permissions: {}`) isolated runner environment.
 *
 * Security invariants:
 *   1. Executes ONLY trusted base-branch code (`rules/scripts/fetch-pr-candidate.mjs`).
 *   2. Runs every `git` subprocess with a minimal allowlisted environment (stripping GH_TOKEN,
 *      GITHUB_TOKEN, ACTIONS_* and all other secrets/credentials) plus `-c credential.helper=`,
 *      `-c core.hooksPath=/dev/null`, `-c core.autocrlf=false`, `-c core.fsmonitor=false`,
 *      `-c filter.lfs.smudge=cat`, and `-c filter.lfs.process=`.
 *   3. Cryptographically verifies BEFORE checkout that FETCH_HEAD matches the exact pinned
 *      `merge_commit_sha`, two parents `[base_sha, head_sha]`, and `merge_tree_sha` certified
 *      by the metadata-only `snapshot_reviews` job, and rejects any submodule (`160000`) or
 *      unsupported file mode before writing a single fork file to disk.
 *   4. Preserves the real two-parent commit graph (so multi-commit PRs keep exact per-item
 *      `commit_sha` pins and `dependency_lock` history), legal package symlinks (`120000`),
 *      Unix modes (`100644`/`100755`), raw CRLF bytes, and the 100 MiB package budget.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SHA40 = /^[0-9a-f]{40}$/;
const ALLOWED_BLOB_MODES = new Set(["100644", "100755", "120000"]);

const SAFE_GIT_ARGS = [
  "--no-replace-objects",
  "-c",
  "safe.directory=*",
  "-c",
  "credential.helper=",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "filter.lfs.smudge=cat",
  "-c",
  "filter.lfs.process=",
];

function check(ok, message) {
  if (!ok) throw Error(message);
}

function sanitizeLine(text) {
  return String(text || "")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
}

export function buildMinimalGitEnv(baseEnv = process.env) {
  const clean = {
    PATH: baseEnv.PATH || "/usr/bin:/bin",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  if (baseEnv.HOME) clean.HOME = baseEnv.HOME;
  if (baseEnv.TMPDIR) clean.TMPDIR = baseEnv.TMPDIR;
  if (baseEnv.LANG) clean.LANG = baseEnv.LANG;
  if (baseEnv.LC_ALL) clean.LC_ALL = baseEnv.LC_ALL;
  if (baseEnv.GIT_ALLOW_PROTOCOL) clean.GIT_ALLOW_PROTOCOL = baseEnv.GIT_ALLOW_PROTOCOL;
  return clean;
}

function git(cwd, args, { encoding = "utf8", env } = {}) {
  return execFileSync("git", [...SAFE_GIT_ARGS, ...args], {
    cwd,
    encoding,
    env: env || buildMinimalGitEnv(),
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 128 * 1024 ** 2,
  });
}

function assertSafeTreeBeforeCheckout(candidateDir, commitSha, env) {
  const raw = git(candidateDir, ["ls-tree", "-r", "-z", commitSha], { env });
  for (const record of raw.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    check(tab > 0, "git ls-tree 输出格式异常");
    const [mode, type, oid] = record.slice(0, tab).split(" ");
    const entryPath = record.slice(tab + 1);
    if (type === "commit" || mode === "160000") {
      throw Error("PR 不允许包含 Git 子模块 (160000): " + entryPath);
    }
    check(type === "blob" && SHA40.test(oid), `不支持的 Git 对象类型 ${type}: ${entryPath}`);
    check(ALLOWED_BLOB_MODES.has(mode), `不支持的文件模式 ${mode}: ${entryPath}`);
    const segments = entryPath.split("/");
    for (const seg of segments) {
      check(
        seg.length > 0 && seg !== "." && seg !== ".." && seg.toLowerCase() !== ".git",
        "非法树路径片段: " + entryPath,
      );
    }
  }
}

export function fetchPrCandidate({
  rulesDir,
  candidateDir,
  changedFilesOut = null,
  remoteUrl,
  prNumber,
  baseSha,
  headSha,
  mergeCommitSha,
  mergeTreeSha,
  baseEnv = process.env,
}) {
  check(rulesDir && candidateDir, "必须提供 --rules-dir 与 --candidate-dir");
  check(typeof remoteUrl === "string" && remoteUrl.trim().length > 0, "必须提供 --remote-url");
  const num = Number(prNumber);
  check(Number.isSafeInteger(num) && num > 0, "非法 PR 编号: " + prNumber);
  check(SHA40.test(baseSha || ""), "非法 baseSha: " + baseSha);
  check(SHA40.test(headSha || ""), "非法 headSha: " + headSha);
  check(SHA40.test(mergeCommitSha || ""), "非法 mergeCommitSha: " + mergeCommitSha);
  check(SHA40.test(mergeTreeSha || ""), "非法 mergeTreeSha: " + mergeTreeSha);

  const cleanEnv = buildMinimalGitEnv(baseEnv);
  const absRules = path.resolve(rulesDir);
  const absCandidate = path.resolve(candidateDir);

  fs.rmSync(absCandidate, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(absCandidate), { recursive: true });

  // Clone local trusted base repo first so full main history is reused locally without auth.
  git(path.dirname(absCandidate), ["clone", "--no-local", "--quiet", absRules, absCandidate], { env: cleanEnv });
  const verifiedBase = git(absCandidate, ["rev-parse", "--verify", baseSha + "^{commit}"], { env: cleanEnv }).trim();
  check(verifiedBase === baseSha, `本地基准仓库缺少提交 ${baseSha}`);
  git(absCandidate, ["checkout", "--quiet", "--detach", baseSha], { env: cleanEnv });

  // Fetch GitHub's real two-parent merge preview anonymously (zero credentials).
  const refSpec = `refs/pull/${num}/merge`;
  git(absCandidate, ["fetch", "--quiet", "--no-tags", remoteUrl, refSpec], { env: cleanEnv });

  const actualMerge = git(absCandidate, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"], { env: cleanEnv }).trim();
  check(
    actualMerge === mergeCommitSha,
    `PR #${num} 合并预览提交已变化 (${actualMerge} != ${mergeCommitSha})`,
  );

  const parentLine = git(absCandidate, ["rev-list", "--parents", "-n", "1", actualMerge], { env: cleanEnv })
    .trim()
    .split(/\s+/);
  check(
    parentLine.length === 3 && parentLine[0] === actualMerge && parentLine[1] === baseSha && parentLine[2] === headSha,
    `PR #${num} 合并预览双亲 (${parentLine.slice(1).join(",")}) 与 [${baseSha}, ${headSha}] 不一致`,
  );

  const actualTree = git(absCandidate, ["rev-parse", actualMerge + "^{tree}"], { env: cleanEnv }).trim();
  check(
    actualTree === mergeTreeSha,
    `PR #${num} 合并预览树摘要 (${actualTree}) 与预期 (${mergeTreeSha}) 不一致`,
  );

  // Inspect the full target tree BEFORE writing any untrusted fork file to the working tree.
  assertSafeTreeBeforeCheckout(absCandidate, actualMerge, cleanEnv);

  git(absCandidate, ["checkout", "--quiet", "--force", "--detach", actualMerge], { env: cleanEnv });
  git(absCandidate, ["clean", "-fdq"], { env: cleanEnv });

  const changedRaw = git(absCandidate, ["diff", "--no-renames", "--name-only", "-z", baseSha, "HEAD"], {
    encoding: null,
    env: cleanEnv,
  });
  if (changedFilesOut) {
    const outPath = path.resolve(changedFilesOut);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, changedRaw);
  }
  const changedFiles = changedRaw.toString("utf8").split("\0").filter(Boolean);

  return {
    ok: true,
    pr_number: num,
    base_sha: baseSha,
    head_sha: headSha,
    merge_commit_sha: actualMerge,
    tree_sha: actualTree,
    changed_files: changedFiles,
  };
}

function parseCli(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) throw Error("未知位置参数: " + token);
    const value = argv[++i];
    if (!value || value.startsWith("--")) throw Error(token + " 缺少参数值");
    opts[token.slice(2)] = value;
  }
  return opts;
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isDirectRun) {
  let opts = {};
  try {
    opts = parseCli(process.argv.slice(2));
    const result = fetchPrCandidate({
      rulesDir: opts["rules-dir"],
      candidateDir: opts["candidate-dir"],
      changedFilesOut: opts["changed-files"] || null,
      remoteUrl: opts["remote-url"],
      prNumber: opts["pr-number"],
      baseSha: opts["base-sha"],
      headSha: opts["head-sha"],
      mergeCommitSha: opts["merge-commit-sha"],
      mergeTreeSha: opts["merge-tree-sha"],
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    const desc = sanitizeLine(err.message);
    if (opts["github-output"]) {
      fs.appendFileSync(opts["github-output"], `error_description=${desc}\n`, "utf8");
    }
    if (opts["error-json"]) {
      fs.writeFileSync(
        opts["error-json"],
        JSON.stringify({ validation_passed: false, failure_kind: "infra_error", status_description: desc }, null, 2) + "\n",
        "utf8",
      );
    }
    console.error("✗ " + err.message);
    process.exit(1);
  }
}
