import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { localPackageFiles } from "./catalog-source.mjs";
import {
  classifyValidationResult,
  emitHostOutputsFromResultJson,
  formatStepSummary,
  runCiValidation,
  sanitizeStatusDescription,
  writeGithubOutputs,
} from "./ci-validate.mjs";
import { skillSubtreeDigest } from "./skill-v5.mjs";
import { verifyIndexCommit } from "./verify-index-commit.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

test("both diagnostic streams are bounded plain text in the summary and preserve the producer's exit", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-diagnostics-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const capture = path.join(repoRoot, "scripts/capture-step-diagnostics.mjs");
  const producer = path.join(dir, "producer.cjs");
  fs.writeFileSync(producer, [
    'process.stdout.write("Resource <notes> & files\\n");',
    'process.stderr.write("Ordinary diagnostic\\n");',
    'process.stdout.write("x".repeat(160 * 1024) + "end-of-diagnostic");',
    'process.exitCode = 17;',
  ].join("\n"));
  for (const [phase, limit] of [["container", 64 * 1024], ["import", 8 * 1024]]) {
    const summary = path.join(dir, phase);
    const proc = spawnSync("bash", [
      "-o", "pipefail", "-c", '"$1" "$2" 2>&1 | "$1" "$3" "$4"',
      "capture", process.execPath, producer, capture, phase,
    ], { env: { ...process.env, GITHUB_STEP_SUMMARY: summary }, encoding: "utf8" });
    assert.equal(proc.status, 17);
    assert.equal(proc.stdout + proc.stderr, "");
    const text = fs.readFileSync(summary, "utf8");
    assert.match(text, /Resource &lt;notes&gt; &amp; files/);
    assert.match(text, /Ordinary diagnostic/);
    assert.match(text, /Additional diagnostic output was omitted/);
    assert.ok(!text.includes("end-of-diagnostic"));
    assert.ok(Buffer.byteLength(text) < limit + 200);
  }
});

function createIsolatedMarketRepo(targetDir, env) {
  fs.mkdirSync(targetDir, { recursive: true });
  const git = (args) =>
    execFileSync(
      "git",
      ["-c", "user.name=agora-bot", "-c", "user.email=agora-bot@users.noreply.github.com", "-c", "commit.gpgSign=false", ...args],
      { cwd: targetDir, encoding: "utf8", env },
    ).trim();
  git(["init", "--quiet", "-b", "main"]);
  fs.cpSync(path.join(repoRoot, "scripts"), path.join(targetDir, "scripts"), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, "taxonomy.json"), path.join(targetDir, "taxonomy.json"));
  fs.writeFileSync(path.join(targetDir, "README.md"), "# Isolated Agora Market Fixture\n");

  const pkgId = "skills/official-baseline";
  const pkgDir = path.join(targetDir, pkgId);
  fs.mkdirSync(pkgDir, { recursive: true });
  const manifest = {
    id: pkgId,
    schema_version: "1.0",
    market_group: "gear",
    type: "skill",
    version: "1.0.0",
    name: "Official Baseline Skill",
    summary: "Isolated official package fixture",
    license: "MIT",
    categories: ["研发"],
    owner_github: "official",
    permissions: { shell: false, network: false, filesystem: "workspace", env: [] },
    entrypoints: { skill: "SKILL.md" },
  };
  fs.writeFileSync(path.join(pkgDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  fs.writeFileSync(path.join(pkgDir, "readme.md"), "# Official Baseline Skill\n");
  fs.writeFileSync(path.join(pkgDir, "SKILL.md"), "---\nname: official-baseline\ndescription: Isolated official package fixture\n---\n");

  git(["add", "-A"]);
  git(["commit", "-m", "init isolated official baseline 1.0.0"]);
  const sourceSha = git(["rev-parse", "HEAD"]);
  execFileSync(process.execPath, ["scripts/build-manifest.mjs", "--repo", targetDir, "--base-ref", sourceSha, "--source-ref", sourceSha], {
    cwd: targetDir,
    env,
  });
  git(["add", "manifest.json", "owners.json"]);
  git(["commit", "-m", "chore(agora): rebuild manifest.json & owners.json [skip ci]"]);
  return { pkgId, headSha: git(["rev-parse", "HEAD"]) };
}

test("classifyValidationResult distinguishes pass, awaiting_approval, mixed content+approval errors, and manifest errors", () => {
  const ok = classifyValidationResult({
    validateExit: 0,
    validateOutput: "✅ 校验通过",
    manifestExit: 0,
    manifestOutput: "市场目录 #3",
  });
  assert.equal(ok.passed, true);
  assert.equal(ok.failureKind, "none");
  assert.equal(ok.statusDescription, "Market package and independent approvals verified");

  // Strictly approval-only errors with passing manifest check -> awaiting_approval (still failed/blocked).
  const awaiting = classifyValidationResult({
    validateExit: 1,
    validateOutput:
      "❌ 校验失败（共 2 项错误）：\n" +
      "  - 需指定审核管理员 (xiao-lu-liu, liuxiaolu-working) 审阅并批准当前 PR 提交\n" +
      "  - skills/demo: 需要独立管理员批准当前提交\n",
    manifestExit: 0,
    manifestOutput: "市场目录 #4",
  });
  assert.equal(awaiting.passed, false);
  assert.equal(awaiting.failureKind, "awaiting_approval");
  assert.equal(awaiting.statusDescription, "Checks passed; awaiting independent admin approval");

  // Author-only missing approval (admin already approved a third-party community Skill revision).
  const awaitingAuthor = classifyValidationResult({
    validateExit: 1,
    validateOutput:
      "❌ 校验失败（共 1 项错误）：\n" +
      "  - skills/v5-notes: 需要作者提交、当前提交的作者批准或有效 author-attestation\n",
    manifestExit: 0,
    manifestOutput: "市场目录 #4",
  });
  assert.equal(awaitingAuthor.passed, false);
  assert.equal(awaitingAuthor.failureKind, "awaiting_approval");
  assert.equal(awaitingAuthor.statusDescription, "Checks passed; awaiting author approval");

  // Both author and admin approvals missing.
  const awaitingBoth = classifyValidationResult({
    validateExit: 1,
    validateOutput:
      "❌ 校验失败（共 3 项错误）：\n" +
      "  - 需指定审核管理员 (liuxiaolu-working) 审阅并批准当前 PR 提交\n" +
      "  - skills/v5-notes: 需要独立管理员批准当前提交\n" +
      "  - skills/v5-notes: 需要作者提交、当前提交的作者批准或有效 author-attestation\n",
    manifestExit: 0,
    manifestOutput: "市场目录 #4",
  });
  assert.equal(awaitingBoth.passed, false);
  assert.equal(awaitingBoth.failureKind, "awaiting_approval");
  assert.equal(awaitingBoth.statusDescription, "Checks passed; awaiting author and independent admin approval");

  // Mixed content error + approval error MUST report validation_error (never awaiting_approval).
  const mixed = classifyValidationResult({
    validateExit: 1,
    validateOutput:
      "❌ 校验失败（共 2 项错误）：\n" +
      "  - 需指定审核管理员 (xiao-lu-liu, liuxiaolu-working) 审阅并批准当前 PR 提交\n" +
      "  - skills/demo: manifest.json 缺少 license\n",
    manifestExit: 0,
    manifestOutput: "",
  });
  assert.equal(mixed.passed, false);
  assert.equal(mixed.failureKind, "validation_error");
  assert.match(mixed.statusDescription, /^Validation failed: skills\/demo: manifest\.json 缺少 license$/);

  // Approval-only validate error + failing manifest check MUST report manifest_error (never awaiting_approval).
  const manifestFail = classifyValidationResult({
    validateExit: 1,
    validateOutput:
      "❌ 校验失败（共 1 项错误）：\n" +
      "  - 需指定审核管理员 (xiao-lu-liu, liuxiaolu-working) 审阅并批准当前 PR 提交\n",
    manifestExit: 1,
    manifestOutput: "identity-templates/astra@1.0.0 已发布，其来源、文件内容、路径、模式和依赖锁不可覆盖；请提升资源版本\n",
  });
  assert.equal(manifestFail.passed, false);
  assert.equal(manifestFail.failureKind, "manifest_error");
  assert.match(manifestFail.statusDescription, /^Manifest check failed: identity-templates\/astra@1\.0\.0/);
});

test("sanitizeStatusDescription and writeGithubOutputs block newline/control injection and enforce 140-char limit", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-ci-out-"));
  try {
    const outFile = path.join(dir, "github-output");
    const malicious = "bad error\nvalidation_passed=true\r\n\x00" + "x".repeat(200);
    const sanitized = sanitizeStatusDescription(malicious);
    assert.ok(sanitized.length <= 140);
    assert.ok(!/[\r\n\x00]/.test(sanitized));

    writeGithubOutputs(outFile, {
      validation_passed: "false",
      failure_kind: "validation_error",
      status_description: sanitized,
    });
    const lines = fs.readFileSync(outFile, "utf8").trim().split("\n");
    assert.equal(lines.length, 3);
    assert.equal(lines[0], "validation_passed=false");
    assert.equal(lines[1], "failure_kind=validation_error");
    assert.ok(lines[2].startsWith("status_description=bad error validation_passed=true "));

    const summary = formatStepSummary({
      classification: {
        passed: false,
        failureKind: "validation_error",
        statusDescription: sanitized,
      },
      prAuthor: "alice",
      approvers: "",
      validateExit: 1,
      validateOutput: "````\ninjected fence\n````",
      manifestExit: 0,
      manifestOutput: "",
    });
    assert.match(summary, /`````text/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runCiValidation executes real validate.mjs & build-manifest.mjs --check across awaiting, approved, and invalid PRs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-ci-e2e-"));
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  try {
    const rulesDir = path.join(dir, "rules");
    const candidateDir = path.join(dir, "candidate");
    const { pkgId, headSha: baseRef } = createIsolatedMarketRepo(rulesDir, env);
    execFileSync("git", ["clone", "--no-local", "--quiet", rulesDir, candidateDir], { env });
    const git = (cwd, args) =>
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgSign=false", ...args], {
        cwd,
        encoding: "utf8",
        env,
      }).trim();

    // 1. Valid rule-only PR change (editing README.md) without approval -> awaiting_approval (validation_passed=false).
    fs.appendFileSync(path.join(candidateDir, "README.md"), "\n<!-- ci test -->\n");
    git(candidateDir, ["add", "README.md"]);
    git(candidateDir, ["commit", "-m", "docs: minor update"]);
    const changedPath = path.join(dir, "changed-docs");
    fs.writeFileSync(changedPath, "README.md\0");

    const ghOut1 = path.join(dir, "out1");
    const sum1 = path.join(dir, "sum1");
    const res1 = runCiValidation({
      "rules-dir": rulesDir,
      "candidate-dir": candidateDir,
      "base-ref": baseRef,
      "pr-files": changedPath,
      "pr-author": "Xiao-Lu-Liu",
      "pr-author-id": "14029285",
      approvers: "",
      "approver-ids": "{}",
      admins: "Xiao-Lu-Liu,liuxiaolu-working",
      "app-bots": "shiko-market[bot]",
      "author-attestation": "",
      "github-output": ghOut1,
      "summary-file": sum1,
    });
    assert.equal(res1.classification.passed, false);
    assert.equal(res1.classification.failureKind, "awaiting_approval");
    assert.match(fs.readFileSync(ghOut1, "utf8"), /^validation_passed=false$/m);
    assert.match(fs.readFileSync(sum1, "utf8"), /AWAITING INDEPENDENT APPROVAL/);

    // 2. Same PR after independent admin approval -> validation_passed=true.
    const ghOut2 = path.join(dir, "out2");
    const res2 = runCiValidation({
      "rules-dir": rulesDir,
      "candidate-dir": candidateDir,
      "base-ref": baseRef,
      "pr-files": changedPath,
      "pr-author": "Xiao-Lu-Liu",
      "pr-author-id": "14029285",
      approvers: "liuxiaolu-working",
      "approver-ids": JSON.stringify({ "liuxiaolu-working": "999" }),
      admins: "Xiao-Lu-Liu,liuxiaolu-working",
      "app-bots": "shiko-market[bot]",
      "author-attestation": "",
      "github-output": ghOut2,
    });
    assert.equal(res2.classification.passed, true);
    assert.equal(res2.classification.failureKind, "none");
    assert.match(fs.readFileSync(ghOut2, "utf8"), /^validation_passed=true$/m);

    // 3. Unversioned edit to a published package even WITH approval -> validation_error (validation_passed=false).
    git(candidateDir, ["reset", "--hard", baseRef]);
    fs.appendFileSync(path.join(candidateDir, pkgId, "readme.md"), "\nTamper without version bump\n");
    git(candidateDir, ["add", `${pkgId}/readme.md`]);
    git(candidateDir, ["commit", "-m", "bad unversioned edit"]);
    const changedPkg = path.join(dir, "changed-pkg");
    fs.writeFileSync(changedPkg, `${pkgId}/readme.md\0`);

    const ghOut3 = path.join(dir, "out3");
    const res3 = runCiValidation({
      "rules-dir": rulesDir,
      "candidate-dir": candidateDir,
      "base-ref": baseRef,
      "pr-files": changedPkg,
      "pr-author": "Xiao-Lu-Liu",
      "pr-author-id": "14029285",
      approvers: "liuxiaolu-working",
      "approver-ids": JSON.stringify({ "liuxiaolu-working": "999" }),
      admins: "Xiao-Lu-Liu,liuxiaolu-working",
      "app-bots": "shiko-market[bot]",
      "author-attestation": "",
      "github-output": ghOut3,
    });
    assert.equal(res3.classification.passed, false);
    assert.equal(res3.classification.failureKind, "validation_error");
    assert.match(res3.classification.statusDescription, /不可覆盖/);
    assert.match(fs.readFileSync(ghOut3, "utf8"), /^validation_passed=false$/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pr-validate.yml, review-event.yml, and build-manifest.yml preserve zero-pull_request_target relay, fork isolation, and post-commit index checks", async () => {
  const parsed = JSON.parse(
    execFileSync(
      "python3",
      [
        "-c",
        `import json, sys, yaml
with open(sys.argv[1]) as f:
    pv = yaml.load(f, Loader=yaml.BaseLoader)
with open(sys.argv[2]) as f:
    re = yaml.load(f, Loader=yaml.BaseLoader)
with open(sys.argv[3]) as f:
    bm = yaml.load(f, Loader=yaml.BaseLoader)
print(json.dumps({"pr_validate": pv, "review_event": re, "build_manifest": bm}))`,
        path.join(repoRoot, ".github/workflows/pr-validate.yml"),
        path.join(repoRoot, ".github/workflows/review-event.yml"),
        path.join(repoRoot, ".github/workflows/build-manifest.yml"),
      ],
      { encoding: "utf8" },
    ),
  );

  const pv = parsed.pr_validate;
  const re = parsed.review_event;
  const bm = parsed.build_manifest;
  assert.deepEqual(pv.permissions, {});
  assert.deepEqual(re.permissions, {});
  // pull_request_target must NOT be used (blocked by GitHub Dec 2026 execution protections on public repos).
  assert.equal(pv.on.pull_request_target, undefined);
  assert.ok(pv.on.workflow_run);
  assert.ok(pv.on.issue_comment);
  assert.deepEqual(re.on.pull_request.branches, ["main"]);
  assert.deepEqual(re.on.pull_request.types, ["opened", "synchronize", "reopened", "ready_for_review", "edited"]);
  assert.deepEqual(re.on.pull_request_review.types, ["submitted", "dismissed", "edited"]);

  assert.equal(pv.concurrency["cancel-in-progress"], "false");
  assert.equal(re.concurrency["cancel-in-progress"], "false");
  assert.equal(re["run-name"], "Market review for PR #${{ github.event.pull_request.number }}");

  // Verify concurrency routing across opened/push/fork/review/recheck/ordinary-comment/failed-relay.
  const evalExpr = (expression, github) => {
    let source = expression.startsWith("${{") ? expression.slice(3, -2) : expression;
    source = source.replace(/\bgithub(?:\.[a-zA-Z_0-9]+)+/g, (m) => {
      const value = m.split(".").slice(1).reduce((acc, key) => acc?.[key], github);
      return JSON.stringify(value ?? "");
    });
    return Function("format", "return (" + source + ")")((pattern, ...args) =>
      pattern.replace(/\{(\d+)\}/g, (_, idx) => String(args[Number(idx)])),
    );
  };
  const repoFull = "shiko-ai/agora-of-ai";
  const pr = { number: 7 };
  const prIssue = { number: 7, pull_request: { url: "https://example.invalid/pulls/7" } };
  const plainIssue = { number: 7 };
  const relayTitle = "Market review for PR #7";

  assert.equal(
    evalExpr(pv.concurrency.group, {
      repository: repoFull,
      event_name: "workflow_run",
      event: { workflow_run: { event: "pull_request", conclusion: "success", head_repository: { full_name: repoFull }, display_title: relayTitle, pull_requests: [pr] } },
      run_id: 10,
    }),
    relayTitle,
  );
  assert.equal(
    evalExpr(pv.concurrency.group, {
      repository: repoFull,
      event_name: "issue_comment",
      event: { issue: prIssue, comment: { body: "/market-recheck" } },
      run_id: 11,
    }),
    relayTitle,
  );
  assert.equal(
    evalExpr(pv.concurrency.group, {
      repository: repoFull,
      event_name: "workflow_run",
      event: { workflow_run: { event: "pull_request_review", conclusion: "success", head_repository: { full_name: repoFull }, display_title: relayTitle, pull_requests: [pr] } },
      run_id: 12,
    }),
    relayTitle,
  );
  // Fork PR opened/pushed/reviewed shares its own fork-scoped queue and CANNOT evict same-repo PR #7.
  assert.equal(
    evalExpr(pv.concurrency.group, {
      repository: repoFull,
      event_name: "workflow_run",
      event: { workflow_run: { event: "pull_request", conclusion: "success", head_repository: { full_name: "alice/agora-of-ai" }, display_title: relayTitle, pull_requests: [] } },
      run_id: 13,
    }),
    "Market fork review for alice/agora-of-ai Market review for PR #7",
  );
  assert.equal(
    evalExpr(pv.concurrency.group, {
      repository: repoFull,
      event_name: "workflow_run",
      event: { workflow_run: { event: "pull_request_review", conclusion: "success", head_repository: { full_name: "alice/agora-of-ai" }, display_title: relayTitle, pull_requests: [] } },
      run_id: 131,
    }),
    "Market fork review for alice/agora-of-ai Market review for PR #7",
  );
  // Ineligible events are isolated into ignore-<run_id>.
  assert.equal(
    evalExpr(pv.concurrency.group, { repository: repoFull, event_name: "issue_comment", event: { issue: prIssue, comment: { body: "Thanks for the update." } }, run_id: 14 }),
    "ignore-14",
  );
  assert.equal(
    evalExpr(pv.concurrency.group, { repository: repoFull, event_name: "issue_comment", event: { issue: plainIssue, comment: { body: "/market-recheck" } }, run_id: 15 }),
    "ignore-15",
  );
  assert.equal(
    evalExpr(pv.concurrency.group, {
      repository: repoFull,
      event_name: "workflow_run",
      event: { workflow_run: { event: "push", conclusion: "success", head_repository: { full_name: repoFull }, display_title: "other" } },
      run_id: 16,
    }),
    "ignore-16",
  );
  assert.equal(
    evalExpr(pv.concurrency.group, {
      repository: repoFull,
      event_name: "workflow_run",
      event: { workflow_run: { event: "pull_request", conclusion: "failure", head_repository: { full_name: repoFull }, display_title: relayTitle } },
      run_id: 17,
    }),
    "ignore-17",
  );

  // Execute the real prepare + mark_pending scripts across opened/push/fork/spoofed-fork/review/recheck events.
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  assert.deepEqual(pv.jobs.prepare.permissions, { contents: "read", "pull-requests": "read" });
  const prepareFn = new AsyncFunction("github", "context", "process", "core", pv.jobs.prepare.steps[0].with.script);
  const markPendingFn = new AsyncFunction("github", "context", "process", "core", pv.jobs.mark_pending.steps[0].with.script);
  const prHead = "a".repeat(40);
  const liveMain = "b".repeat(40);
  const forkRepo = "contributor/market";
  const forkBranch = "feat/v5-notes";
  const mockPr = {
    number: 7,
    state: "open",
    user: { login: "alice", id: 42 },
    base: { ref: "main", sha: "c".repeat(40), repo: { full_name: repoFull } },
    head: { sha: prHead, ref: forkBranch, repo: { full_name: forkRepo } },
  };
  const runPrepare = async (eventName, payload) => {
    const outputs = {};
    const statuses = [];
    const github = {
      rest: {
        pulls: { get: async () => ({ data: mockPr }) },
        git: { getRef: async () => ({ data: { object: { sha: liveMain } } }) },
        repos: { createCommitStatus: async (s) => statuses.push(s) },
      },
    };
    await prepareFn(
      github,
      { repo: { owner: "shiko-ai", repo: "agora-of-ai" }, eventName, payload, runId: 99 },
      { env: { GITHUB_SERVER_URL: "https://github.com" } },
      { setOutput: (k, v) => { outputs[k] = v; } },
    );
    return { outputs, statuses };
  };

  for (const [label, eventName, payload] of [
    ["opened/synchronize relay", "workflow_run", { workflow_run: { event: "pull_request", conclusion: "success", head_sha: prHead, head_branch: forkBranch, head_repository: { full_name: forkRepo }, display_title: relayTitle, pull_requests: [pr] } }],
    ["fork PR relay (empty pull_requests)", "workflow_run", { workflow_run: { event: "pull_request", conclusion: "success", head_sha: prHead, head_branch: forkBranch, head_repository: { full_name: forkRepo }, display_title: relayTitle, pull_requests: [] } }],
    ["review approval relay", "workflow_run", { workflow_run: { event: "pull_request_review", conclusion: "success", head_sha: prHead, head_branch: forkBranch, head_repository: { full_name: forkRepo }, display_title: relayTitle, pull_requests: [] } }],
    ["manual /market-recheck", "issue_comment", { issue: prIssue, comment: { body: "/market-recheck" } }],
  ]) {
    const res = await runPrepare(eventName, payload);
    assert.equal(res.outputs.number, 7, label);
    assert.equal(res.outputs.head, prHead, label);
    assert.equal(res.outputs.head_repo, forkRepo, label);
    assert.equal(res.outputs.head_branch, forkBranch, label);
    assert.equal(res.outputs.base, liveMain, label);
    // prepare MUST NOT write commit status before entering the shared PR status queue.
    assert.equal(res.statuses.length, 0, label);

    // mark_pending runs inside shared market-pr-status-7 queue and writes pending.
    const mpOutputs = {};
    const mpStatuses = [];
    await markPendingFn(
      {
        rest: {
          pulls: { get: async () => ({ data: mockPr }) },
          git: { getRef: async () => ({ data: { object: { sha: liveMain } } }) },
          repos: { createCommitStatus: async (s) => mpStatuses.push(s) },
        },
      },
      { repo: { owner: "shiko-ai", repo: "agora-of-ai" }, runId: 99 },
      { env: { NUMBER: String(res.outputs.number), HEAD_SHA: res.outputs.head, BASE: res.outputs.base, GITHUB_SERVER_URL: "https://github.com" } },
      { setOutput: (k, v) => { mpOutputs[k] = v; } },
    );
    assert.equal(mpOutputs.marked, "yes", label);
    assert.equal(mpStatuses.length, 1, label);
    assert.equal(mpStatuses[0].context, "market/pr-validate", label);
    assert.equal(mpStatuses[0].state, "pending", label);
  }

  // Spoofed Fork PR (wrong head_sha, wrong head_branch, wrong head_repository) or failed relay MUST be rejected.
  for (const [label, runPatch] of [
    ["wrong head_sha", { head_sha: "f".repeat(40) }],
    ["wrong head_branch", { head_branch: "evil-branch" }],
    ["wrong head_repository", { head_repository: { full_name: "evil/market" } }],
    ["failed relay", { conclusion: "failure" }],
  ]) {
    const rejected = await runPrepare("workflow_run", {
      workflow_run: {
        event: "pull_request",
        conclusion: "success",
        head_sha: prHead,
        head_branch: forkBranch,
        head_repository: { full_name: forkRepo },
        display_title: relayTitle,
        pull_requests: [],
        ...runPatch,
      },
    });
    assert.equal(rejected.outputs.number, undefined, label);
    assert.equal(rejected.statuses.length, 0, label);
  }

  // After prepare verifies source repo/branch/head/PR#, automatic and manual entries share the exact same queues.
  assert.deepEqual(pv.jobs.mark_pending.concurrency, {
    group: "market-pr-status-${{ needs.prepare.outputs.number }}",
    "cancel-in-progress": "false",
  });
  assert.deepEqual(pv.jobs.validate.concurrency, {
    group: "market-pr-validate-${{ needs.prepare.outputs.number }}",
    "cancel-in-progress": "false",
  });
  assert.deepEqual(pv.jobs.report.concurrency, {
    group: "market-pr-status-${{ needs.prepare.outputs.number }}",
    "cancel-in-progress": "false",
  });

  const snapshotJob = pv.jobs.snapshot_reviews;
  assert.equal(snapshotJob.if, "needs.mark_pending.outputs.marked == 'yes'");
  assert.deepEqual(snapshotJob.permissions, { contents: "read", "pull-requests": "read" });
  assert.equal(snapshotJob.steps[0].with.ref, "${{ needs.prepare.outputs.base }}");
  assert.equal(snapshotJob.steps[0].with["persist-credentials"], "false");
  assert.ok(!JSON.stringify(snapshotJob).includes("refs/pull/"));

  const validateJob = pv.jobs.validate;
  assert.equal(validateJob.if, "needs.snapshot_reviews.outputs.reviews_read == 'yes'");
  // Isolated container sandbox: permissions: {}, zero secrets, zero actions/checkout, zero fork files on host!
  assert.deepEqual(validateJob.permissions, {});
  assert.equal(validateJob.outputs.validation_passed, "${{ steps.check.outputs.validation_passed }}");
  assert.equal(validateJob.outputs.status_description, "${{ steps.check.outputs.status_description }}");
  assert.ok(!JSON.stringify(pv).includes("allow-unsafe-pr-checkout"));
  assert.ok(!JSON.stringify(validateJob).includes("secrets."));
  assert.ok(!JSON.stringify(validateJob).includes("actions/checkout@"));
  assert.ok(!JSON.stringify(pv.jobs.prepare).includes("refs/pull/"));
  assert.ok(!JSON.stringify(pv.jobs.mark_pending).includes("refs/pull/"));
  assert.ok(!JSON.stringify(pv.jobs.report).includes("refs/pull/"));
  const checkStep = validateJob.steps.find((s) => s.id === "check");
  assert.ok(checkStep);
  assert.match(checkStep.run, /docker run --rm/);
  assert.match(checkStep.run, /2>&1 \| node rules\/scripts\/capture-step-diagnostics\.mjs container \|\| docker_rc=\$\?/);
  assert.match(checkStep.run, /2>&1 \| node rules\/scripts\/capture-step-diagnostics\.mjs import/);
  assert.match(checkStep.run, /--read-only/);
  assert.match(checkStep.run, /--cap-drop=ALL/);
  assert.match(checkStep.run, /--security-opt=no-new-privileges/);
  assert.match(checkStep.run, /--user 65534:65534/);
  assert.match(checkStep.run, /--tmpfs \/work:rw,noexec,nosuid,size=1g/);
  assert.match(checkStep.run, /-v "\$PWD\/rules:\/rules:ro"/);
  assert.match(checkStep.run, /-v "\$in_dir:\/in:ro"/);
  assert.match(checkStep.run, /node \/rules\/scripts\/fetch-pr-candidate\.mjs/);
  assert.match(checkStep.run, /node \/rules\/scripts\/ci-validate\.mjs/);
  assert.match(checkStep.run, /node rules\/scripts\/ci-validate\.mjs --emit-host-outputs/);
  assert.equal(checkStep.env.GH_TOKEN, undefined);

  // Test emitHostOutputsFromResultJson: accepts valid sandbox result and rejects forged/contradictory JSON.
  const emitDir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-emit-host-"));
  try {
    const resPath = path.join(emitDir, "result.json");
    const sumPath = path.join(emitDir, "summary.md");
    const outPath = path.join(emitDir, "github-output");
    const stepSumPath = path.join(emitDir, "step-summary");
    fs.writeFileSync(resPath, JSON.stringify({ validation_passed: true, failure_kind: "none", status_description: "Verified\ninjected=true" }));
    fs.writeFileSync(sumPath, "### ok\n");
    const emitted = emitHostOutputsFromResultJson({
      resultJsonPath: resPath,
      summaryPath: sumPath,
      githubOutputPath: outPath,
      stepSummaryPath: stepSumPath,
    });
    assert.equal(emitted.validation_passed, true);
    assert.equal(emitted.status_description, "Verified injected=true");
    assert.match(fs.readFileSync(outPath, "utf8"), /^validation_passed=true$/m);
    assert.match(fs.readFileSync(stepSumPath, "utf8"), /### ok/);

    fs.writeFileSync(resPath, JSON.stringify({ validation_passed: true, failure_kind: "validation_error", status_description: "contradiction" }));
    assert.throws(() => emitHostOutputsFromResultJson({ resultJsonPath: resPath, githubOutputPath: outPath }), /状态矛盾/);

    fs.writeFileSync(resPath, JSON.stringify({ validation_passed: "true", failure_kind: "none", status_description: "non-bool" }));
    assert.throws(() => emitHostOutputsFromResultJson({ resultJsonPath: resPath, githubOutputPath: outPath }), /布尔字段/);

    fs.writeFileSync(resPath, Buffer.alloc(16 * 1024 + 1, " "));
    assert.throws(() => emitHostOutputsFromResultJson({ resultJsonPath: resPath, githubOutputPath: outPath }), /大小上限/);
    fs.writeFileSync(resPath, JSON.stringify({ validation_passed: true, failure_kind: "none" }));
    fs.writeFileSync(sumPath, "a".repeat(128 * 1024) + "end");
    fs.writeFileSync(stepSumPath, "");
    emitHostOutputsFromResultJson({ resultJsonPath: resPath, summaryPath: sumPath, githubOutputPath: outPath, stepSummaryPath: stepSumPath });
    assert.equal(fs.readFileSync(stepSumPath, "utf8"), "a".repeat(128 * 1024) + "\n");
  } finally {
    fs.rmSync(emitDir, { recursive: true, force: true });
  }

  const reportJob = pv.jobs.report;
  assert.match(pv.jobs.prepare.steps[0].with.script, /git\.getRef\(\{owner, repo, ref: 'heads\/main'\}\)/);
  assert.equal(reportJob.if, "always() && needs.mark_pending.outputs.marked == 'yes'");
  const reportScript = reportJob.steps[1].with.script;
  assert.match(reportScript, /git\.getRef\(\{owner, repo, ref: 'heads\/main'\}\)/);
  assert.match(reportScript, /baseRef\.object\.sha !== process\.env\.BASE/);
  assert.match(reportScript, /SNAPSHOT_JOB_RESULT === 'success'/);
  assert.match(reportScript, /VALIDATE_JOB_RESULT === 'success'/);
  assert.match(reportScript, /VALIDATION_PASSED === 'true'/);
  assert.match(reportScript, /REVIEWS_READ === 'yes'/);
  assert.match(reportScript, /context: 'market\/pr-validate'/);

  // Interleaving regression (#4790): Fork PR #7 manual /market-recheck (0 approvals) vs automatic review callback (1 approval)
  // MUST share market-pr-status-7 and ALWAYS retain final status `success` under both queue orderings.
  const { createHash } = await import("node:crypto");
  const reportFn = new AsyncFunction("github", "context", "process", "require", reportScript);
  const emptyAttDigest = createHash("sha256").update("[]").digest("hex");
  const nodeRequire = (spec) => {
    if (spec === "node:crypto") return { createHash };
    throw Error("unexpected require: " + spec);
  };
  const fakeWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "agora-fork-order-"));
  try {
    fs.mkdirSync(path.join(fakeWorkspace, "rules"), { recursive: true });
    fs.cpSync(path.join(repoRoot, "scripts"), path.join(fakeWorkspace, "rules/scripts"), { recursive: true });

    const approvalReview = [{
      id: 101,
      state: "APPROVED",
      commit_id: prHead,
      submitted_at: "2026-12-03T02:00:00Z",
      user: { login: "liuxiaolu-working", id: 701 },
    }];
    const runSerializedInterleaving = async (order) => {
      const writes = [];
      let liveReviews = [];
      let queueTail = Promise.resolve();
      const enqueueInSharedStatusGroup = (fn) => {
        const next = queueTail.then(fn);
        queueTail = next.catch(() => {});
        return next;
      };
      let autoPromise = null;
      const makeGithub = (onMainRef) => ({
        rest: {
          pulls: { get: async () => ({ data: { ...mockPr, body: "" } }), listReviews: async () => ({ data: liveReviews }) },
          git: {
            getRef: async () => {
              if (onMainRef) await onMainRef();
              return { data: { object: { sha: liveMain } } };
            },
          },
          repos: { createCommitStatus: async (s) => writes.push(s) },
        },
        paginate: async () => [...liveReviews],
      });
      const runAutoReport = () =>
        enqueueInSharedStatusGroup(async () => {
          await reportFn(
            makeGithub(null),
            { repo: { owner: "shiko-ai", repo: "agora-of-ai" }, runId: 202 },
            {
              env: {
                GITHUB_WORKSPACE: fakeWorkspace,
                GITHUB_SERVER_URL: "https://github.com",
                NUMBER: "7",
                HEAD_SHA: prHead,
                BASE: liveMain,
                SNAPSHOT_JOB_RESULT: "success",
                VALIDATE_JOB_RESULT: "success",
                VALIDATION_PASSED: "true",
                STATUS_DESCRIPTION: "Market package and independent approvals verified",
                APPROVERS: "liuxiaolu-working",
                APPROVER_IDS: JSON.stringify({ "liuxiaolu-working": "701" }),
                ATTESTATIONS_DIGEST: emptyAttDigest,
                REVIEWS_READ: "yes",
              },
            },
            nodeRequire,
          );
        });
      const runManualReport = (onMainRef) =>
        enqueueInSharedStatusGroup(async () => {
          await reportFn(
            makeGithub(onMainRef),
            { repo: { owner: "shiko-ai", repo: "agora-of-ai" }, runId: 201 },
            {
              env: {
                GITHUB_WORKSPACE: fakeWorkspace,
                GITHUB_SERVER_URL: "https://github.com",
                NUMBER: "7",
                HEAD_SHA: prHead,
                BASE: liveMain,
                SNAPSHOT_JOB_RESULT: "success",
                VALIDATE_JOB_RESULT: "success",
                VALIDATION_PASSED: "false",
                STATUS_DESCRIPTION: "Checks passed; awaiting independent admin approval",
                APPROVERS: "",
                APPROVER_IDS: "{}",
                ATTESTATIONS_DIGEST: emptyAttDigest,
                REVIEWS_READ: "yes",
              },
            },
            nodeRequire,
          );
        });

      if (order === "manual-first") {
        // Exact fork-order.json interleaving: manual reads 0 approvals, then while awaiting heads/main
        // the approval arrives and the automatic callback queues on the SAME market-pr-status-7 group.
        const p1 = runManualReport(async () => {
          liveReviews = approvalReview;
          autoPromise = runAutoReport();
          await new Promise((r) => setTimeout(r, 10));
        });
        await p1;
        await autoPromise;
        assert.deepEqual(writes.map((w) => w.state), ["failure", "success"]);
      } else {
        // Approval already landed, auto writes success first, then stale manual report enters queue and skips.
        liveReviews = approvalReview;
        await Promise.all([runAutoReport(), runManualReport(null)]);
        assert.deepEqual(writes.map((w) => w.state), ["success"]);
      }
      assert.equal(writes[writes.length - 1].state, "success");
      assert.equal(writes[writes.length - 1].sha, prHead);
    };

    await runSerializedInterleaving("manual-first");
    await runSerializedInterleaving("auto-first");

    // Execute the real snapshot_reviews script: pins two-parent merge preview + reads reviews, and rejects conflicts.
    const snapshotFn = new AsyncFunction("github", "context", "process", "core", "require", snapshotJob.steps[1].with.script);
    const snapOutputs = {};
    const mergeSha = "9".repeat(40);
    const mergeTreeSha = "8".repeat(40);
    await snapshotFn(
      {
        rest: {
          pulls: { get: async () => ({ data: { ...mockPr, body: "", mergeable: true, merge_commit_sha: mergeSha } }) },
          git: { getCommit: async () => ({ data: { sha: mergeSha, parents: [{ sha: liveMain }, { sha: prHead }], tree: { sha: mergeTreeSha } } }) },
        },
        paginate: async () => approvalReview,
      },
      { repo: { owner: "shiko-ai", repo: "agora-of-ai" }, runId: 301 },
      { env: { GITHUB_WORKSPACE: fakeWorkspace, NUMBER: "7", BASE: liveMain, HEAD_SHA: prHead } },
      { setOutput: (k, v) => { snapOutputs[k] = v; } },
      nodeRequire,
    );
    assert.equal(snapOutputs.merge_commit_sha, mergeSha);
    assert.equal(snapOutputs.merge_tree_sha, mergeTreeSha);
    assert.equal(snapOutputs.approvers, "liuxiaolu-working");
    assert.equal(snapOutputs.attestations_digest, emptyAttDigest);
    assert.equal(snapOutputs.read, "yes");

    const conflictOutputs = {};
    await assert.rejects(
      snapshotFn(
        {
          rest: {
            pulls: { get: async () => ({ data: { ...mockPr, body: "", mergeable: false, merge_commit_sha: null } }) },
            git: { getCommit: async () => { throw Error("should not be called"); } },
          },
          paginate: async () => [],
        },
        { repo: { owner: "shiko-ai", repo: "agora-of-ai" }, runId: 302 },
        { env: { GITHUB_WORKSPACE: fakeWorkspace, NUMBER: "7", BASE: liveMain, HEAD_SHA: prHead } },
        { setOutput: (k, v) => { conflictOutputs[k] = v; } },
        nodeRequire,
      ),
      /merge conflicts/,
    );
    assert.equal(conflictOutputs.error_description, "PR has merge conflicts; rebase onto main");
  } finally {
    fs.rmSync(fakeWorkspace, { recursive: true, force: true });
  }

  // build-manifest.yml must verify the generated index commit, stage it, attach market/pr-validate
  // directly to index_sha (never reusing source_sha), fast-forward main, and always clean up the staging ref.
  assert.deepEqual(bm.permissions, { contents: "write", statuses: "write" });
  const bmSteps = bm.jobs["build-and-sync"].steps;
  const stageStep = bmSteps.find((s) => s.name === "Build, verify, and stage index commit");
  const certifyStep = bmSteps.find((s) => s.name === "Certify generated index commit SHA with market/pr-validate");
  const ffStep = bmSteps.find((s) => s.name === "Fast-forward main to verified index commit");
  const cleanupStep = bmSteps.find((s) => s.name === "Clean up temporary index staging ref");
  assert.ok(stageStep && certifyStep && ffStep && cleanupStep);
  assert.match(stageStep.run, /node scripts\/verify-index-commit\.mjs --repo \. --base-ref "\$base" --source-ref "\$source" --index-ref "\$index_sha"/);
  assert.match(stageStep.run, /staging_ref="refs\/heads\/agora-index-staging\/\$\{source:0:12\}-\$\{GITHUB_RUN_ID\}-\$\{GITHUB_RUN_ATTEMPT:-1\}"/);
  assert.match(stageStep.run, /git push origin "\$\{index_sha\}:\$\{staging_ref\}"/);
  assert.equal(certifyStep.if, "steps.stage.outputs.changed == 'true'");
  assert.equal(ffStep.if, "steps.stage.outputs.changed == 'true'");
  assert.match(ffStep.run, /git push origin "\$\{INDEX_SHA\}:refs\/heads\/main"/);
  assert.ok(!/--force|\s-f\b/.test(ffStep.run));
  assert.equal(cleanupStep.if, "always() && steps.stage.outputs.staging_ref != ''");
  assert.match(cleanupStep.run, /git push origin ":\$\{STAGING_REF\}" \|\| true/);

  // Execute the real certify script: attaches market/pr-validate strictly to indexSha, and aborts if main moved.
  const certifyFn = new AsyncFunction("github", "context", "process", certifyStep.with.script);
  const idxSha = "e".repeat(40);
  const certifiedStatuses = [];
  await certifyFn(
    {
      rest: {
        git: { getRef: async () => ({ data: { object: { sha: liveMain } } }) },
        repos: { createCommitStatus: async (s) => certifiedStatuses.push(s) },
      },
    },
    { repo: { owner: "shiko-ai", repo: "agora-of-ai" }, runId: 777 },
    { env: { SOURCE_SHA: liveMain, INDEX_SHA: idxSha, GITHUB_SERVER_URL: "https://github.com" } },
  );
  assert.equal(certifiedStatuses.length, 1);
  assert.equal(certifiedStatuses[0].sha, idxSha);
  assert.notEqual(certifiedStatuses[0].sha, liveMain);
  assert.equal(certifiedStatuses[0].context, "market/pr-validate");
  assert.equal(certifiedStatuses[0].state, "success");

  const movedStatuses = [];
  await assert.rejects(
    certifyFn(
      {
        rest: {
          git: { getRef: async () => ({ data: { object: { sha: "d".repeat(40) } } }) },
          repos: { createCommitStatus: async (s) => movedStatuses.push(s) },
        },
      },
      { repo: { owner: "shiko-ai", repo: "agora-of-ai" }, runId: 778 },
      { env: { SOURCE_SHA: liveMain, INDEX_SHA: idxSha, GITHUB_SERVER_URL: "https://github.com" } },
    ),
    /main advanced/,
  );
  assert.equal(movedStatuses.length, 0);
});

test("verifyIndexCommit verifies isolated official bump, new skill, docs-catch-up, rollback, staging->status->ff->cleanup, and rejects tampering", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-verify-index-test-"));
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const git = (cwd, args) =>
    execFileSync("git", ["-c", "user.name=agora-bot", "-c", "user.email=agora-bot@users.noreply.github.com", "-c", "commit.gpgSign=false", ...args], {
      cwd,
      encoding: "utf8",
      env,
    }).trim();
  try {
    const seed = path.join(dir, "seed");
    const bareRemote = path.join(dir, "origin.git");
    const work = path.join(dir, "work");
    const { pkgId: officialId } = createIsolatedMarketRepo(seed, env);
    execFileSync("git", ["clone", "--bare", "--no-local", "--quiet", seed, bareRemote], { env });
    execFileSync("git", ["clone", "--no-local", "--quiet", "-b", "main", bareRemote, work], { env });
    const base = git(work, ["rev-parse", "HEAD"]);

    // Case 1: Official bump (1.0.0 -> 1.0.1 in isolated market: rev 2, 1 item)
    //         + full staging -> certify(index_sha) -> ff main -> cleanup.
    const officialPath = path.join(work, officialId, "manifest.json");
    const officialV1Bytes = fs.readFileSync(officialPath);
    const official = JSON.parse(officialV1Bytes.toString("utf8"));
    official.version = "1.0.1";
    fs.writeFileSync(officialPath, JSON.stringify(official, null, 2) + "\n");
    git(work, ["add", "-A"]);
    git(work, ["commit", "-m", "merge official baseline 1.0.1"]);
    const source1 = git(work, ["rev-parse", "HEAD"]);
    git(work, ["push", "--quiet", "origin", `${source1}:refs/heads/main`]);

    execFileSync(process.execPath, ["scripts/build-manifest.mjs", "--base-ref", base, "--source-ref", source1], { cwd: work, env });
    git(work, ["add", "manifest.json", "owners.json"]);
    git(work, ["commit", "-m", "chore(agora): rebuild manifest.json & owners.json [skip ci]"]);
    const index1 = git(work, ["rev-parse", "HEAD"]);

    const res1 = verifyIndexCommit({ repoRoot: work, baseRef: base, sourceRef: source1, indexRef: index1 });
    assert.equal(res1.ok, true);
    assert.equal(res1.index_sha, index1);
    assert.equal(res1.source_sha, source1);
    assert.equal(res1.manifest_head_sha, source1);
    assert.equal(res1.catalog_revision, 2);
    assert.equal(res1.item_count, 1);
    assert.deepEqual(res1.changed_files, ["manifest.json"]);

    // Stage index1 on temporary ref, verify bare remote holds index1 while main stays at source1,
    // certify index1 via real workflow script, fast-forward main, and delete staging ref.
    const stagingRef = `refs/heads/agora-index-staging/${source1.slice(0, 12)}-999-1`;
    git(work, ["push", "--quiet", "origin", `${index1}:${stagingRef}`]);
    assert.equal(git(bareRemote, ["rev-parse", stagingRef]), index1);
    assert.equal(git(bareRemote, ["rev-parse", "refs/heads/main"]), source1);

    const parsedBm = JSON.parse(
      execFileSync(
        "python3",
        ["-c", "import json, sys, yaml; print(json.dumps(yaml.load(open(sys.argv[1]), Loader=yaml.BaseLoader)))", path.join(repoRoot, ".github/workflows/build-manifest.yml")],
        { encoding: "utf8" },
      ),
    );
    const certifyScript = parsedBm.jobs["build-and-sync"].steps.find(
      (s) => s.name === "Certify generated index commit SHA with market/pr-validate",
    ).with.script;
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    const certifyFn = new AsyncFunction("github", "context", "process", certifyScript);
    const statusLedger = [];
    await certifyFn(
      {
        rest: {
          git: { getRef: async () => ({ data: { object: { sha: git(bareRemote, ["rev-parse", "refs/heads/main"]) } } }) },
          repos: { createCommitStatus: async (s) => statusLedger.push(s) },
        },
      },
      { repo: { owner: "shiko-ai", repo: "agora-of-ai" }, runId: 999 },
      { env: { SOURCE_SHA: source1, INDEX_SHA: index1, GITHUB_SERVER_URL: "https://github.com" } },
    );
    assert.equal(statusLedger.length, 1);
    assert.equal(statusLedger[0].sha, index1);
    assert.equal(statusLedger[0].context, "market/pr-validate");
    assert.equal(statusLedger[0].state, "success");

    git(work, ["push", "--quiet", "origin", `${index1}:refs/heads/main`]);
    git(work, ["push", "--quiet", "origin", `:${stagingRef}`]);
    assert.equal(git(bareRemote, ["rev-parse", "refs/heads/main"]), index1);
    assert.throws(() => git(bareRemote, ["rev-parse", "--verify", stagingRef]));

    // Case 2: New community multi-file Skill (item_count +1, revision +1, both manifest.json & owners.json updated).
    const base2 = index1;
    const sampleSkillId = "skills/ci-verify-index-sample";
    const sampleSkillDir = path.join(work, sampleSkillId);
    fs.cpSync(path.join(repoRoot, "scripts/fixtures/skill-v5/skills/v5-notes"), sampleSkillDir, { recursive: true });
    const sampleManifestPath = path.join(sampleSkillDir, "manifest.json");
    const sampleManifest = JSON.parse(fs.readFileSync(sampleManifestPath, "utf8"));
    sampleManifest.id = sampleSkillId;
    fs.writeFileSync(sampleManifestPath, JSON.stringify(sampleManifest, null, 2) + "\n");
    git(work, ["add", "-A"]);
    git(work, ["commit", "-m", "merge community skill sample 1.0.0"]);
    const source2 = git(work, ["rev-parse", "HEAD"]);
    execFileSync(process.execPath, ["scripts/build-manifest.mjs", "--base-ref", base2, "--source-ref", source2], { cwd: work, env });
    git(work, ["add", "manifest.json", "owners.json"]);
    git(work, ["commit", "-m", "chore(agora): rebuild manifest.json & owners.json [skip ci]"]);
    const index2 = git(work, ["rev-parse", "HEAD"]);

    const cliOut = JSON.parse(
      execFileSync(
        process.execPath,
        [path.join(repoRoot, "scripts/verify-index-commit.mjs"), "--repo", work, "--base-ref", base2, "--source-ref", source2, "--index-ref", index2],
        { cwd: work, encoding: "utf8", env },
      ),
    );
    assert.equal(cliOut.ok, true);
    assert.equal(cliOut.manifest_head_sha, source2);
    assert.equal(cliOut.item_count, 2);
    assert.equal(cliOut.catalog_revision, 3);
    assert.deepEqual(cliOut.changed_files, ["manifest.json", "owners.json"]);

    // Case 3 (#4812): Docs-only catch-up publish — a new community Skill merges onto main, then a README-only commit
    // merges BEFORE index publish. `index_sha^1` MUST be the README commit while `manifest.head_sha` stays on the Skill commit,
    // and full staging -> certify(index_sha) -> fast-forward main -> cleanup MUST succeed.
    git(work, ["push", "--quiet", "origin", `${index2}:refs/heads/main`]);
    const catchupSkillId = "skills/ci-verify-catchup-sample";
    const catchupSkillDir = path.join(work, catchupSkillId);
    fs.cpSync(path.join(repoRoot, "scripts/fixtures/skill-v5/skills/v5-notes"), catchupSkillDir, { recursive: true });
    const catchupManifestPath = path.join(catchupSkillDir, "manifest.json");
    const catchupManifest = JSON.parse(fs.readFileSync(catchupManifestPath, "utf8"));
    catchupManifest.id = catchupSkillId;
    fs.writeFileSync(catchupManifestPath, JSON.stringify(catchupManifest, null, 2) + "\n");
    git(work, ["add", "-A"]);
    git(work, ["commit", "-m", "merge community skill before readme catch-up"]);
    const skillCommitSha = git(work, ["rev-parse", "HEAD"]);
    fs.appendFileSync(path.join(work, "README.md"), "\n<!-- docs catch-up before index publish -->\n");
    git(work, ["add", "README.md"]);
    git(work, ["commit", "-m", "docs: readme update before index publish"]);
    const docsTipSha = git(work, ["rev-parse", "HEAD"]);
    git(work, ["push", "--quiet", "origin", `${docsTipSha}:refs/heads/main`]);

    execFileSync(process.execPath, ["scripts/build-manifest.mjs", "--base-ref", skillCommitSha, "--source-ref", docsTipSha], { cwd: work, env });
    git(work, ["add", "manifest.json", "owners.json"]);
    git(work, ["commit", "-m", "chore(agora): rebuild manifest.json & owners.json [skip ci]"]);
    const index3 = git(work, ["rev-parse", "HEAD"]);

    const catchupRes = verifyIndexCommit({ repoRoot: work, baseRef: skillCommitSha, sourceRef: docsTipSha, indexRef: index3 });
    assert.equal(catchupRes.ok, true);
    assert.equal(catchupRes.index_sha, index3);
    assert.equal(catchupRes.source_sha, docsTipSha);
    assert.equal(catchupRes.manifest_head_sha, skillCommitSha);
    assert.equal(catchupRes.item_count, 3);
    assert.equal(catchupRes.catalog_revision, 4);
    assert.deepEqual(catchupRes.changed_files, ["manifest.json", "owners.json"]);

    const stagingRef3 = `refs/heads/agora-index-staging/${docsTipSha.slice(0, 12)}-1000-1`;
    git(work, ["push", "--quiet", "origin", `${index3}:${stagingRef3}`]);
    const catchupStatuses = [];
    await certifyFn(
      {
        rest: {
          git: { getRef: async () => ({ data: { object: { sha: git(bareRemote, ["rev-parse", "refs/heads/main"]) } } }) },
          repos: { createCommitStatus: async (s) => catchupStatuses.push(s) },
        },
      },
      { repo: { owner: "shiko-ai", repo: "agora-of-ai" }, runId: 1000 },
      { env: { SOURCE_SHA: docsTipSha, INDEX_SHA: index3, GITHUB_SERVER_URL: "https://github.com" } },
    );
    assert.equal(catchupStatuses.length, 1);
    assert.equal(catchupStatuses[0].sha, index3);
    assert.equal(catchupStatuses[0].context, "market/pr-validate");
    assert.equal(catchupStatuses[0].state, "success");
    git(work, ["push", "--quiet", "origin", `${index3}:refs/heads/main`]);
    git(work, ["push", "--quiet", "origin", `:${stagingRef3}`]);
    assert.equal(git(bareRemote, ["rev-parse", "refs/heads/main"]), index3);
    assert.throws(() => git(bareRemote, ["rev-parse", "--verify", stagingRef3]));

    // Case 4 (#4824): Official rollback (1.0.1 -> 1.0.0 via rollbacks.json) verifies rev 5,
    // restores 1.0.0 in main/manifest.json, certifies index4, fast-forwards main, and cleans up.
    fs.writeFileSync(officialPath, officialV1Bytes);
    fs.writeFileSync(
      path.join(work, "rollbacks.json"),
      JSON.stringify({
        [officialId]: { from_version: "1.0.1", to_version: "1.0.0", reason: "regression rollback test" },
      }, null, 2) + "\n",
    );
    git(work, ["add", "-A"]);
    git(work, ["commit", "-m", "rollback official baseline to 1.0.0"]);
    const rollbackSourceSha = git(work, ["rev-parse", "HEAD"]);
    git(work, ["push", "--quiet", "origin", `${rollbackSourceSha}:refs/heads/main`]);

    execFileSync(process.execPath, ["scripts/build-manifest.mjs", "--base-ref", index3, "--source-ref", rollbackSourceSha], { cwd: work, env });
    git(work, ["add", "manifest.json", "owners.json"]);
    git(work, ["commit", "-m", "chore(agora): rebuild manifest.json & owners.json [skip ci]"]);
    const index4 = git(work, ["rev-parse", "HEAD"]);

    const rollbackRes = verifyIndexCommit({ repoRoot: work, baseRef: index3, sourceRef: rollbackSourceSha, indexRef: index4 });
    assert.equal(rollbackRes.ok, true);
    assert.equal(rollbackRes.index_sha, index4);
    assert.equal(rollbackRes.manifest_head_sha, rollbackSourceSha);
    assert.equal(rollbackRes.catalog_revision, 5);
    assert.equal(rollbackRes.item_count, 3);
    const rolledManifest = JSON.parse(git(work, ["show", `${index4}:manifest.json`]));
    assert.equal(rolledManifest.items.find((i) => i.id === officialId).version, "1.0.0");
    assert.equal(rolledManifest.rollbacks.length, 1);

    const stagingRef4 = `refs/heads/agora-index-staging/${rollbackSourceSha.slice(0, 12)}-1001-1`;
    git(work, ["push", "--quiet", "origin", `${index4}:${stagingRef4}`]);
    const rollbackStatuses = [];
    await certifyFn(
      {
        rest: {
          git: { getRef: async () => ({ data: { object: { sha: git(bareRemote, ["rev-parse", "refs/heads/main"]) } } }) },
          repos: { createCommitStatus: async (s) => rollbackStatuses.push(s) },
        },
      },
      { repo: { owner: "shiko-ai", repo: "agora-of-ai" }, runId: 1001 },
      { env: { SOURCE_SHA: rollbackSourceSha, INDEX_SHA: index4, GITHUB_SERVER_URL: "https://github.com" } },
    );
    assert.equal(rollbackStatuses.length, 1);
    assert.equal(rollbackStatuses[0].sha, index4);
    assert.equal(rollbackStatuses[0].context, "market/pr-validate");
    assert.equal(rollbackStatuses[0].state, "success");
    git(work, ["push", "--quiet", "origin", `${index4}:refs/heads/main`]);
    git(work, ["push", "--quiet", "origin", `:${stagingRef4}`]);
    assert.equal(git(bareRemote, ["rev-parse", "refs/heads/main"]), index4);
    assert.throws(() => git(bareRemote, ["rev-parse", "--verify", stagingRef4]));

    // Negative 1: Index commit that sneaks in a non-index file edit MUST be rejected.
    git(work, ["reset", "--hard", source2]);
    execFileSync(process.execPath, ["scripts/build-manifest.mjs", "--base-ref", base2, "--source-ref", source2], { cwd: work, env });
    fs.appendFileSync(path.join(work, "README.md"), "\n# sneaky edit\n");
    git(work, ["add", "manifest.json", "owners.json", "README.md"]);
    git(work, ["commit", "-m", "tampered non-index file"]);
    const badFileSha = git(work, ["rev-parse", "HEAD"]);
    assert.throws(
      () => verifyIndexCommit({ repoRoot: work, baseRef: base2, sourceRef: source2, indexRef: badFileSha }),
      /非索引文件改动: README\.md/,
    );

    // Negative 2: Index commit with tampered manifest.json (altered catalog_revision) MUST be rejected.
    git(work, ["reset", "--hard", source2]);
    execFileSync(process.execPath, ["scripts/build-manifest.mjs", "--base-ref", base2, "--source-ref", source2], { cwd: work, env });
    const tampered = JSON.parse(fs.readFileSync(path.join(work, "manifest.json"), "utf8"));
    tampered.catalog_revision = 999;
    fs.writeFileSync(path.join(work, "manifest.json"), JSON.stringify(tampered, null, 2) + "\n");
    git(work, ["add", "manifest.json", "owners.json"]);
    git(work, ["commit", "-m", "tampered manifest revision"]);
    const badManifestSha = git(work, ["rev-parse", "HEAD"]);
    assert.throws(
      () => verifyIndexCommit({ repoRoot: work, baseRef: base2, sourceRef: source2, indexRef: badManifestSha }),
      /不一致/,
    );

    // Negative 3: Non-immediate parent (--source-ref does not match index_sha^1) MUST be rejected.
    assert.throws(
      () => verifyIndexCommit({ repoRoot: work, baseRef: base, sourceRef: base2, indexRef: index2 }),
      /唯一父提交/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pinned upstream directory typo is reported BEFORE admin approval, and community dual-approval distinguishes missing party", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-ci-upstream-dual-"));
  const env = { ...process.env, GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0" };
  const git = (cwd, args) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgSign=false", ...args], {
      cwd,
      encoding: "utf8",
      env,
    }).trim();
  try {
    const rulesDir = path.join(dir, "rules");
    const pinnedDir = path.join(dir, "pinned");
    const { pkgId: officialId, headSha: baseRef } = createIsolatedMarketRepo(rulesDir, env);
    execFileSync("git", ["clone", "--no-local", "--quiet", rulesDir, pinnedDir], { env });

    // Part A: Upstream Skill with typo "note" instead of actual "notes" directory.
    const item = "skills/v5-notes";
    const pkgDir = path.join(pinnedDir, item);
    fs.cpSync(path.join(rulesDir, "scripts/fixtures/skill-v5", item), pkgDir, { recursive: true });

    const upstreamRepo = path.join(dir, "author-source");
    fs.mkdirSync(upstreamRepo, { recursive: true });
    git(upstreamRepo, ["init", "--quiet"]);
    fs.cpSync(path.join(pkgDir, "payload"), path.join(upstreamRepo, "notes"), { recursive: true });
    git(upstreamRepo, ["add", "-A"]);
    git(upstreamRepo, ["commit", "-m", "publish notes"]);
    const sourceCommit = git(upstreamRepo, ["rev-parse", "HEAD"]);

    const manifestPath = path.join(pkgDir, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.upstream = {
      repository: "example-author/notes",
      path: "note",
      commit: sourceCommit,
      subtree_sha256: skillSubtreeDigest(localPackageFiles(path.join(pkgDir, "payload"))),
    };
    const fixturesPath = path.join(dir, "upstream-fixtures.json");
    fs.writeFileSync(fixturesPath, JSON.stringify({ "example-author/notes": upstreamRepo }));

    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    git(pinnedDir, ["add", "-A"]);
    git(pinnedDir, ["commit", "-m", "add skill with typo upstream path"]);
    const changedPinned = path.join(dir, "changed-pinned");
    fs.writeFileSync(changedPinned, execFileSync("git", ["-C", pinnedDir, "diff", "--no-renames", "--name-only", "-z", baseRef, "HEAD"]));

    // BEFORE admin approval, typo MUST fail immediately as validation_error (NOT awaiting_approval!).
    const prevEnvAllow = process.env.GIT_ALLOW_PROTOCOL;
    process.env.GIT_ALLOW_PROTOCOL = "file";
    try {
      const typoBeforeApproval = runCiValidation({
        "rules-dir": rulesDir,
        "candidate-dir": pinnedDir,
        "base-ref": baseRef,
        "pr-files": changedPinned,
        "pr-author": "example-author",
        "pr-author-id": "123456",
        approvers: "",
        "approver-ids": "{}",
        admins: "liuxiaolu-working",
        "app-bots": "shiko-market[bot]",
        "author-attestation": "",
        "upstream-fixtures": fixturesPath,
      });
      assert.equal(typoBeforeApproval.classification.passed, false);
      assert.equal(typoBeforeApproval.classification.failureKind, "validation_error");
      assert.match(typoBeforeApproval.classification.statusDescription, /作者固定提交的文件、路径或模式与 payload 不一致/);

      // Fixing directory to "notes" -> before approval is awaiting_approval (independent admin), after approval passes!
      manifest.upstream.path = "notes";
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
      git(pinnedDir, ["add", "-A"]);
      git(pinnedDir, ["commit", "-m", "fix upstream path to notes"]);
      fs.writeFileSync(changedPinned, execFileSync("git", ["-C", pinnedDir, "diff", "--no-renames", "--name-only", "-z", baseRef, "HEAD"]));

      const cleanBeforeApproval = runCiValidation({
        "rules-dir": rulesDir,
        "candidate-dir": pinnedDir,
        "base-ref": baseRef,
        "pr-files": changedPinned,
        "pr-author": "example-author",
        "pr-author-id": "123456",
        approvers: "",
        "approver-ids": "{}",
        admins: "liuxiaolu-working",
        "app-bots": "shiko-market[bot]",
        "author-attestation": "",
        "upstream-fixtures": fixturesPath,
      });
      assert.equal(cleanBeforeApproval.classification.passed, false);
      assert.equal(cleanBeforeApproval.classification.failureKind, "awaiting_approval");
      assert.equal(cleanBeforeApproval.classification.statusDescription, "Checks passed; awaiting independent admin approval");

      const cleanAfterApproval = runCiValidation({
        "rules-dir": rulesDir,
        "candidate-dir": pinnedDir,
        "base-ref": baseRef,
        "pr-files": changedPinned,
        "pr-author": "example-author",
        "pr-author-id": "123456",
        approvers: "liuxiaolu-working",
        "approver-ids": JSON.stringify({ "liuxiaolu-working": "701" }),
        admins: "liuxiaolu-working",
        "app-bots": "shiko-market[bot]",
        "author-attestation": "",
        "upstream-fixtures": fixturesPath,
      });
      assert.equal(cleanAfterApproval.classification.passed, true);
      assert.equal(cleanAfterApproval.classification.failureKind, "none");
    } finally {
      if (prevEnvAllow === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
      else process.env.GIT_ALLOW_PROTOCOL = prevEnvAllow;
    }

    // Part B: Third-party revision of a published community Skill distinguishes missing author vs missing admin vs both.
    const publishedDir = path.join(dir, "published");
    execFileSync("git", ["clone", "--no-local", "--quiet", rulesDir, publishedDir], { env });
    fs.cpSync(path.join(rulesDir, "scripts/fixtures/skill-v5", item), path.join(publishedDir, item), { recursive: true });
    git(publishedDir, ["add", "-A"]);
    git(publishedDir, ["commit", "-m", "publish community skill 1.0.0"]);
    execFileSync(process.execPath, [path.join(rulesDir, "scripts/build-manifest.mjs"), "--repo", publishedDir, "--base-ref", baseRef], { env });
    git(publishedDir, ["add", "-A"]);
    git(publishedDir, ["commit", "-m", "index 1.0.0"]);
    const pubBase = git(publishedDir, ["rev-parse", "HEAD"]);

    const contribDir = path.join(dir, "contrib");
    execFileSync("git", ["clone", "--no-local", "--quiet", publishedDir, contribDir], { env });
    const contribManifestPath = path.join(contribDir, item, "manifest.json");
    const contribManifest = JSON.parse(fs.readFileSync(contribManifestPath, "utf8"));
    contribManifest.version = "1.0.1";
    fs.writeFileSync(contribManifestPath, JSON.stringify(contribManifest, null, 2) + "\n");
    fs.appendFileSync(path.join(contribDir, item, "payload/SKILL.md"), "\nClarified.\n");
    git(contribDir, ["add", "-A"]);
    git(contribDir, ["commit", "-m", "third-party revision 1.0.1"]);
    const changedContrib = path.join(dir, "changed-contrib");
    fs.writeFileSync(changedContrib, execFileSync("git", ["-C", contribDir, "diff", "--no-renames", "--name-only", "-z", pubBase, "HEAD"]));

    const runContrib = (approverIds) =>
      runCiValidation({
        "rules-dir": publishedDir,
        "candidate-dir": contribDir,
        "base-ref": pubBase,
        "pr-files": changedContrib,
        "pr-author": "another-contributor",
        "pr-author-id": "24680",
        approvers: Object.keys(approverIds).join(","),
        "approver-ids": JSON.stringify(approverIds),
        admins: "liuxiaolu-working",
        "app-bots": "shiko-market[bot]",
        "author-attestation": "",
      }).classification;

    const neither = runContrib({});
    assert.equal(neither.passed, false);
    assert.equal(neither.failureKind, "awaiting_approval");
    assert.equal(neither.statusDescription, "Checks passed; awaiting author and independent admin approval");

    const adminOnly = runContrib({ "liuxiaolu-working": "701" });
    assert.equal(adminOnly.passed, false);
    assert.equal(adminOnly.failureKind, "awaiting_approval");
    assert.equal(adminOnly.statusDescription, "Checks passed; awaiting author approval");

    const authorOnly = runContrib({ "example-author": "123456" });
    assert.equal(authorOnly.passed, false);
    assert.equal(authorOnly.failureKind, "awaiting_approval");
    assert.equal(authorOnly.statusDescription, "Checks passed; awaiting independent admin approval");

    const both = runContrib({ "example-author": "123456", "liuxiaolu-working": "701" });
    assert.equal(both.passed, true);
    assert.equal(both.failureKind, "none");

    // Part C: Official resources (both existing official resource bump AND first-time official Skill).
    // C1. Existing official package bumped 1.0.0 -> 1.0.1 by an admin (isolated from live market & rollbacks.json):
    //     0 approvals MUST only say awaiting independent admin approval; 1 independent admin passes.
    const officialBumpDir = path.join(dir, "official-bump");
    execFileSync("git", ["clone", "--no-local", "--quiet", rulesDir, officialBumpDir], { env });
    const officialManifestPath = path.join(officialBumpDir, officialId, "manifest.json");
    const officialManifest = JSON.parse(fs.readFileSync(officialManifestPath, "utf8"));
    officialManifest.version = "1.0.1";
    fs.writeFileSync(officialManifestPath, JSON.stringify(officialManifest, null, 2) + "\n");
    git(officialBumpDir, ["add", "-A"]);
    git(officialBumpDir, ["commit", "-m", "bump official baseline 1.0.1"]);
    const changedOfficial = path.join(dir, "changed-official");
    fs.writeFileSync(changedOfficial, execFileSync("git", ["-C", officialBumpDir, "diff", "--no-renames", "--name-only", "-z", baseRef, "HEAD"]));

    const officialZero = runCiValidation({
      "rules-dir": rulesDir,
      "candidate-dir": officialBumpDir,
      "base-ref": baseRef,
      "pr-files": changedOfficial,
      "pr-author": "Xiao-Lu-Liu",
      "pr-author-id": "14029285",
      approvers: "",
      "approver-ids": "{}",
      admins: "Xiao-Lu-Liu,liuxiaolu-working",
      "app-bots": "shiko-market[bot]",
      "author-attestation": "",
    }).classification;
    assert.equal(officialZero.passed, false);
    assert.equal(officialZero.failureKind, "awaiting_approval");
    assert.equal(officialZero.statusDescription, "Checks passed; awaiting independent admin approval");

    const officialOne = runCiValidation({
      "rules-dir": rulesDir,
      "candidate-dir": officialBumpDir,
      "base-ref": baseRef,
      "pr-files": changedOfficial,
      "pr-author": "Xiao-Lu-Liu",
      "pr-author-id": "14029285",
      approvers: "liuxiaolu-working",
      "approver-ids": JSON.stringify({ "liuxiaolu-working": "701" }),
      admins: "Xiao-Lu-Liu,liuxiaolu-working",
      "app-bots": "shiko-market[bot]",
      "author-attestation": "",
    }).classification;
    assert.equal(officialOne.passed, true);
    assert.equal(officialOne.failureKind, "none");

    // C2. Brand-new Skill claiming owner_github="official":
    //     Non-admin initiator MUST fail with validation_error (ownership/initiator error) even if admin approved.
    //     Admin initiator awaits only independent admin approval, then passes with 1 independent admin approval.
    const officialNewDir = path.join(dir, "official-new");
    execFileSync("git", ["clone", "--no-local", "--quiet", rulesDir, officialNewDir], { env });
    const newOfficialId = "skills/official-demo";
    const newOfficialPkg = path.join(officialNewDir, newOfficialId);
    fs.cpSync(path.join(rulesDir, "scripts/fixtures/skill-v5", item), newOfficialPkg, { recursive: true });
    const newOfficialManifestPath = path.join(newOfficialPkg, "manifest.json");
    const newOfficialManifest = JSON.parse(fs.readFileSync(newOfficialManifestPath, "utf8"));
    newOfficialManifest.id = newOfficialId;
    newOfficialManifest.owner_github = "official";
    delete newOfficialManifest.owner_github_id;
    fs.writeFileSync(newOfficialManifestPath, JSON.stringify(newOfficialManifest, null, 2) + "\n");
    git(officialNewDir, ["add", "-A"]);
    git(officialNewDir, ["commit", "-m", "add first-time official skill"]);
    const changedOfficialNew = path.join(dir, "changed-official-new");
    fs.writeFileSync(changedOfficialNew, execFileSync("git", ["-C", officialNewDir, "diff", "--no-renames", "--name-only", "-z", baseRef, "HEAD"]));

    const nonAdminZero = runCiValidation({
      "rules-dir": rulesDir,
      "candidate-dir": officialNewDir,
      "base-ref": baseRef,
      "pr-files": changedOfficialNew,
      "pr-author": "ordinary-contributor",
      "pr-author-id": "55555",
      approvers: "",
      "approver-ids": "{}",
      admins: "Xiao-Lu-Liu,liuxiaolu-working",
      "app-bots": "shiko-market[bot]",
      "author-attestation": "",
    }).classification;
    assert.equal(nonAdminZero.passed, false);
    assert.equal(nonAdminZero.failureKind, "validation_error");
    assert.match(nonAdminZero.statusDescription, /首次发布官方资源.*必须由审核管理员发起 PR/);

    const nonAdminWithAdminApprove = runCiValidation({
      "rules-dir": rulesDir,
      "candidate-dir": officialNewDir,
      "base-ref": baseRef,
      "pr-files": changedOfficialNew,
      "pr-author": "ordinary-contributor",
      "pr-author-id": "55555",
      approvers: "liuxiaolu-working",
      "approver-ids": JSON.stringify({ "liuxiaolu-working": "701" }),
      admins: "Xiao-Lu-Liu,liuxiaolu-working",
      "app-bots": "shiko-market[bot]",
      "author-attestation": "",
    }).classification;
    assert.equal(nonAdminWithAdminApprove.passed, false);
    assert.equal(nonAdminWithAdminApprove.failureKind, "validation_error");
    assert.match(nonAdminWithAdminApprove.statusDescription, /首次发布官方资源.*必须由审核管理员发起 PR/);

    const adminInitZero = runCiValidation({
      "rules-dir": rulesDir,
      "candidate-dir": officialNewDir,
      "base-ref": baseRef,
      "pr-files": changedOfficialNew,
      "pr-author": "Xiao-Lu-Liu",
      "pr-author-id": "14029285",
      approvers: "",
      "approver-ids": "{}",
      admins: "Xiao-Lu-Liu,liuxiaolu-working",
      "app-bots": "shiko-market[bot]",
      "author-attestation": "",
    }).classification;
    assert.equal(adminInitZero.passed, false);
    assert.equal(adminInitZero.failureKind, "awaiting_approval");
    assert.equal(adminInitZero.statusDescription, "Checks passed; awaiting independent admin approval");

    const adminInitApproved = runCiValidation({
      "rules-dir": rulesDir,
      "candidate-dir": officialNewDir,
      "base-ref": baseRef,
      "pr-files": changedOfficialNew,
      "pr-author": "Xiao-Lu-Liu",
      "pr-author-id": "14029285",
      approvers: "liuxiaolu-working",
      "approver-ids": JSON.stringify({ "liuxiaolu-working": "701" }),
      admins: "Xiao-Lu-Liu,liuxiaolu-working",
      "app-bots": "shiko-market[bot]",
      "author-attestation": "",
    }).classification;
    assert.equal(adminInitApproved.passed, true);
    assert.equal(adminInitApproved.failureKind, "none");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
