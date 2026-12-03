import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runCiValidation } from "./ci-validate.mjs";
import { buildMinimalGitEnv, fetchPrCandidate } from "./fetch-pr-candidate.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

function git(cwd, args, encoding = "utf8") {
  return execFileSync(
    "git",
    [
      "--no-replace-objects",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgSign=false",
      "-c",
      "core.autocrlf=false",
      ...args,
    ],
    {
      cwd,
      encoding,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}

function buildMultiCommitForkFixture(dir) {
  const baseRepo = path.join(dir, "base");
  fs.mkdirSync(baseRepo, { recursive: true });
  git(baseRepo, ["init", "--quiet", "-b", "main"]);
  fs.cpSync(path.join(repoRoot, "scripts"), path.join(baseRepo, "scripts"), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, "taxonomy.json"), path.join(baseRepo, "taxonomy.json"));
  fs.writeFileSync(path.join(baseRepo, "README.md"), "# Isolated Base\n");
  fs.writeFileSync(path.join(baseRepo, "obsolete.txt"), "delete me\n");

  const officialId = "skills/official-baseline";
  const officialDir = path.join(baseRepo, officialId);
  fs.mkdirSync(officialDir, { recursive: true });
  fs.writeFileSync(
    path.join(officialDir, "manifest.json"),
    JSON.stringify(
      {
        id: officialId,
        schema_version: "1.0",
        market_group: "gear",
        type: "skill",
        version: "1.0.0",
        name: "Official Baseline",
        summary: "Baseline skill",
        license: "MIT",
        categories: ["研发"],
        owner_github: "official",
        permissions: { shell: false, network: false, filesystem: "workspace", env: [] },
        entrypoints: { skill: "SKILL.md" },
      },
      null,
      2,
    ) + "\n",
  );
  fs.writeFileSync(path.join(officialDir, "readme.md"), "# Official Baseline\n");
  fs.writeFileSync(path.join(officialDir, "SKILL.md"), "---\nname: official-baseline\ndescription: Baseline skill\n---\n");

  git(baseRepo, ["add", "-A"]);
  git(baseRepo, ["commit", "-m", "init base"]);
  const initSha = git(baseRepo, ["rev-parse", "HEAD"]).trim();
  execFileSync(process.execPath, ["scripts/build-manifest.mjs", "--repo", baseRepo, "--base-ref", initSha, "--source-ref", initSha], {
    cwd: baseRepo,
  });
  git(baseRepo, ["add", "manifest.json", "owners.json"]);
  git(baseRepo, ["commit", "-m", "index base"]);
  const baseSha = git(baseRepo, ["rev-parse", "HEAD"]).trim();

  // Bare server repo hosting main and refs/pull/5/merge
  const bareServer = path.join(dir, "server.git");
  execFileSync("git", ["clone", "--bare", "--no-local", "--quiet", baseRepo, bareServer]);

  // Multi-commit Fork PR:
  //   C1 adds skills/dep-a@1.0.0 (with CRLF CSV, 100755 script, 120000 relative symlink)
  //   C2 adds skills/app-b@1.0.0 depending on skills/dep-a (and deletes obsolete.txt)
  const forkWork = path.join(dir, "fork-work");
  execFileSync("git", ["clone", "--no-local", "--quiet", baseRepo, forkWork]);
  git(forkWork, ["checkout", "--quiet", "-b", "fork-multi"]);

  const depA = path.join(forkWork, "skills/dep-a");
  fs.mkdirSync(path.join(depA, "payload/assets"), { recursive: true });
  fs.writeFileSync(
    path.join(depA, "manifest.json"),
    JSON.stringify(
      {
        id: "skills/dep-a",
        schema_version: "1.0",
        market_group: "gear",
        type: "skill",
        version: "1.0.0",
        name: "Dep A",
        summary: "Dependency skill A",
        license: "MIT",
        categories: ["研发"],
        owner_github: "fork-author",
        owner_github_id: "77777",
        permissions: { shell: false, network: false, filesystem: "workspace", env: [] },
        entrypoints: { skill: "payload/SKILL.md", readme: "readme.md" },
      },
      null,
      2,
    ) + "\n",
  );
  fs.writeFileSync(path.join(depA, "readme.md"), "# Dep A\n");
  fs.writeFileSync(path.join(depA, "payload/SKILL.md"), "---\nname: dep-a\ndescription: Dependency skill A\n---\n");
  fs.writeFileSync(path.join(depA, "payload/assets/table.csv"), "a,b\r\n1,2\r\n");
  fs.writeFileSync(path.join(depA, "payload/run.sh"), "#!/bin/sh\necho ok\n", { mode: 0o755 });
  fs.symlinkSync("SKILL.md", path.join(depA, "payload/SKILL-link.md"));
  git(forkWork, ["add", "-A"]);
  git(forkWork, ["commit", "-m", "feat: add dep-a 1.0.0"]);
  const c1Sha = git(forkWork, ["rev-parse", "HEAD"]).trim();

  const appB = path.join(forkWork, "skills/app-b");
  fs.mkdirSync(path.join(appB, "payload"), { recursive: true });
  fs.writeFileSync(
    path.join(appB, "manifest.json"),
    JSON.stringify(
      {
        id: "skills/app-b",
        schema_version: "1.0",
        market_group: "gear",
        type: "skill",
        version: "1.0.0",
        name: "App B",
        summary: "App skill B depending on A",
        license: "MIT",
        categories: ["研发"],
        owner_github: "fork-author",
        owner_github_id: "77777",
        dependencies: { skills: ["skills/dep-a"] },
        permissions: { shell: false, network: false, filesystem: "workspace", env: [] },
        entrypoints: { skill: "payload/SKILL.md", readme: "readme.md" },
      },
      null,
      2,
    ) + "\n",
  );
  fs.writeFileSync(path.join(appB, "readme.md"), "# App B\n");
  fs.writeFileSync(path.join(appB, "payload/SKILL.md"), "---\nname: app-b\ndescription: App skill B\n---\n");
  fs.unlinkSync(path.join(forkWork, "obsolete.txt"));
  git(forkWork, ["add", "-A"]);
  git(forkWork, ["commit", "-m", "feat: add app-b 1.0.0 depending on dep-a"]);
  const c2Sha = git(forkWork, ["rev-parse", "HEAD"]).trim();

  // Real two-parent merge preview [baseSha, c2Sha] pushed to bareServer refs/pull/5/merge
  git(forkWork, ["checkout", "--quiet", "--detach", baseSha]);
  git(forkWork, ["merge", "--no-ff", "--quiet", c2Sha, "-m", "Merge multi-commit fork PR"]);
  const mergeSha = git(forkWork, ["rev-parse", "HEAD"]).trim();
  const mergeTreeSha = git(forkWork, ["rev-parse", `${mergeSha}^{tree}`]).trim();
  git(forkWork, ["push", "--quiet", bareServer, `${mergeSha}:refs/pull/5/merge`]);

  return { baseRepo, bareServer, forkWork, baseSha, c1Sha, c2Sha, mergeSha, mergeTreeSha };
}

test("buildMinimalGitEnv strips all GitHub tokens and Actions secrets", () => {
  const clean = buildMinimalGitEnv({
    PATH: "/usr/bin",
    HOME: "/tmp/home",
    GH_TOKEN: "gho_secret",
    GITHUB_TOKEN: "ghs_secret",
    ACTIONS_RUNTIME_TOKEN: "rt_secret",
    CUSTOM_SECRET: "nope",
  });
  assert.equal(clean.PATH, "/usr/bin");
  assert.equal(clean.GIT_TERMINAL_PROMPT, "0");
  assert.equal(clean.GH_TOKEN, undefined);
  assert.equal(clean.GITHUB_TOKEN, undefined);
  assert.equal(clean.ACTIONS_RUNTIME_TOKEN, undefined);
  assert.equal(clean.CUSTOM_SECRET, undefined);
});

test("fetchPrCandidate preserves real two-parent multi-commit pin & dependency_lock parity, CRLF, 100755, 120000, and passes ci-validate", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-fetch-pr-ok-"));
  try {
    const { baseRepo, bareServer, forkWork, baseSha, c1Sha, c2Sha, mergeSha, mergeTreeSha } = buildMultiCommitForkFixture(dir);
    const candidateDir = path.join(dir, "candidate");
    const changedPath = path.join(dir, "changed");

    const res = fetchPrCandidate({
      rulesDir: baseRepo,
      candidateDir,
      changedFilesOut: changedPath,
      remoteUrl: bareServer,
      prNumber: 5,
      baseSha,
      headSha: c2Sha,
      mergeCommitSha: mergeSha,
      mergeTreeSha,
      baseEnv: { ...process.env, GH_TOKEN: "must-not-leak", GITHUB_TOKEN: "must-not-leak", GIT_ALLOW_PROTOCOL: "file" },
    });

    assert.equal(res.ok, true);
    assert.equal(res.merge_commit_sha, mergeSha);
    assert.equal(res.tree_sha, mergeTreeSha);
    assert.equal(git(candidateDir, ["rev-parse", "HEAD"]).trim(), mergeSha);
    assert.equal(git(candidateDir, ["rev-parse", "HEAD^1"]).trim(), baseSha);
    assert.equal(git(candidateDir, ["rev-parse", "HEAD^2"]).trim(), c2Sha);
    assert.equal(git(candidateDir, ["rev-parse", "--is-shallow-repository"]).trim(), "false");
    assert.equal(git(candidateDir, ["remote"]).trim(), "", "预览仓库不应保留指向宿主规则目录的 origin");

    // Verify exact parity with the real two-parent merge preview for per-item commit_sha pins & dependency_lock!
    const candCatalogCopy = path.join(dir, "cand-build");
    const realCatalogCopy = path.join(dir, "real-build");
    execFileSync("git", ["clone", "--no-local", "--quiet", candidateDir, candCatalogCopy]);
    execFileSync("git", ["clone", "--no-local", "--quiet", forkWork, realCatalogCopy]);
    git(candCatalogCopy, ["checkout", "--quiet", "--detach", mergeSha]);
    git(realCatalogCopy, ["checkout", "--quiet", "--detach", mergeSha]);
    execFileSync(process.execPath, ["scripts/build-manifest.mjs", "--repo", candCatalogCopy, "--base-ref", baseSha, "--source-ref", mergeSha]);
    execFileSync(process.execPath, ["scripts/build-manifest.mjs", "--repo", realCatalogCopy, "--base-ref", baseSha, "--source-ref", mergeSha]);

    const candManifestBytes = fs.readFileSync(path.join(candCatalogCopy, "manifest.json"));
    const realManifestBytes = fs.readFileSync(path.join(realCatalogCopy, "manifest.json"));
    assert.equal(candManifestBytes.equals(realManifestBytes), true);

    const candManifest = JSON.parse(candManifestBytes.toString("utf8"));
    const depItem = candManifest.items.find((i) => i.id === "skills/dep-a");
    const appItem = candManifest.items.find((i) => i.id === "skills/app-b");
    assert.equal(depItem.commit_sha, c1Sha);
    assert.equal(appItem.commit_sha, c2Sha);
    assert.equal(appItem.dependency_lock.length, 1);
    assert.equal(appItem.dependency_lock[0].id, "skills/dep-a");
    assert.equal(appItem.dependency_lock[0].commit_sha, c1Sha);

    // Verify CRLF, executable mode, legal package symlink, and deletion on disk.
    assert.equal(fs.readFileSync(path.join(candidateDir, "skills/dep-a/payload/assets/table.csv"), "utf8"), "a,b\r\n1,2\r\n");
    assert.equal(fs.lstatSync(path.join(candidateDir, "skills/dep-a/payload/SKILL-link.md")).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(path.join(candidateDir, "skills/dep-a/payload/SKILL-link.md")), "SKILL.md");
    assert.equal(fs.statSync(path.join(candidateDir, "skills/dep-a/payload/run.sh")).mode & 0o111, 0o111);
    assert.equal(fs.existsSync(path.join(candidateDir, "obsolete.txt")), false);

    // Run real ci-validate on a clean multi-commit skill-only PR (without mixing root file deletion):
    const skillPrWork = path.join(dir, "skill-pr");
    execFileSync("git", ["clone", "--no-local", "--quiet", forkWork, skillPrWork]);
    git(skillPrWork, ["checkout", "--quiet", "-b", "skill-only", c1Sha]);
    const cleanMerge = (() => {
      git(skillPrWork, ["checkout", "--quiet", "--detach", baseSha]);
      git(skillPrWork, ["merge", "--no-ff", "--quiet", c1Sha, "-m", "Merge dep-a only"]);
      const m = git(skillPrWork, ["rev-parse", "HEAD"]).trim();
      git(skillPrWork, ["push", "--quiet", bareServer, `${m}:refs/pull/6/merge`]);
      return { m, tree: git(skillPrWork, ["rev-parse", `${m}^{tree}`]).trim() };
    })();

    const cand6 = path.join(dir, "cand6");
    const changed6 = path.join(dir, "changed6");
    fetchPrCandidate({
      rulesDir: baseRepo,
      candidateDir: cand6,
      changedFilesOut: changed6,
      remoteUrl: bareServer,
      prNumber: 6,
      baseSha,
      headSha: c1Sha,
      mergeCommitSha: cleanMerge.m,
      mergeTreeSha: cleanMerge.tree,
      baseEnv: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
    });

    const awaiting = runCiValidation({
      "rules-dir": baseRepo,
      "candidate-dir": cand6,
      "base-ref": baseSha,
      "pr-files": changed6,
      "pr-author": "fork-author",
      "pr-author-id": "77777",
      approvers: "",
      "approver-ids": "{}",
      admins: "Xiao-Lu-Liu,liuxiaolu-working",
      "app-bots": "shiko-market[bot]",
      "author-attestation": "",
    }).classification;
    assert.equal(awaiting.passed, false);
    assert.equal(awaiting.failureKind, "awaiting_approval");

    const approved = runCiValidation({
      "rules-dir": baseRepo,
      "candidate-dir": cand6,
      "base-ref": baseSha,
      "pr-files": changed6,
      "pr-author": "fork-author",
      "pr-author-id": "77777",
      approvers: "liuxiaolu-working",
      "approver-ids": JSON.stringify({ "liuxiaolu-working": "701" }),
      admins: "Xiao-Lu-Liu,liuxiaolu-working",
      "app-bots": "shiko-market[bot]",
      "author-attestation": "",
    }).classification;
    assert.equal(approved.passed, true);
    assert.equal(approved.failureKind, "none");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchPrCandidate rejects commit/parent/tree mismatch and blocks git submodules BEFORE checkout", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-fetch-pr-neg-"));
  try {
    const { baseRepo, bareServer, forkWork, baseSha, c2Sha, mergeSha, mergeTreeSha } = buildMultiCommitForkFixture(dir);
    const common = {
      rulesDir: baseRepo,
      remoteUrl: bareServer,
      prNumber: 5,
      baseSha,
      headSha: c2Sha,
      mergeCommitSha: mergeSha,
      mergeTreeSha,
      baseEnv: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
    };

    assert.throws(
      () => fetchPrCandidate({ ...common, candidateDir: path.join(dir, "bad-merge"), mergeCommitSha: "1".repeat(40) }),
      /合并预览提交已变化/,
    );
    assert.throws(
      () => fetchPrCandidate({ ...common, candidateDir: path.join(dir, "bad-head"), headSha: "2".repeat(40) }),
      /双亲.*不一致/,
    );
    assert.throws(
      () => fetchPrCandidate({ ...common, candidateDir: path.join(dir, "bad-tree"), mergeTreeSha: "3".repeat(40) }),
      /树摘要.*不一致/,
    );

    const emptyRules = path.join(dir, "empty-rules");
    git(dir, ["init", "--quiet", emptyRules]);
    const missingBase = path.join(dir, "unverified-base");
    assert.throws(() => fetchPrCandidate({ ...common, rulesDir: emptyRules, candidateDir: missingBase }));
    assert.equal(fs.existsSync(missingBase), false);

    // Submodule (160000) in PR tree MUST be rejected BEFORE checkout writes it to disk.
    const subWork = path.join(dir, "sub-work");
    execFileSync("git", ["clone", "--no-local", "--quiet", baseRepo, subWork]);
    git(subWork, ["checkout", "--quiet", "-b", "add-sub"]);
    git(subWork, ["update-index", "--add", "--cacheinfo", `160000,${baseSha},evil-submodule`]);
    const subTree = git(subWork, ["write-tree"]).trim();
    const subHead = git(subWork, ["commit-tree", subTree, "-p", baseSha, "-m", "add submodule"]).trim();
    const subMerge = git(subWork, ["commit-tree", subTree, "-p", baseSha, "-p", subHead, "-m", "merge submodule"]).trim();
    git(subWork, ["push", "--quiet", bareServer, `${subMerge}:refs/pull/9/merge`]);

    const subCand = path.join(dir, "cand-sub");
    assert.throws(
      () =>
        fetchPrCandidate({
          rulesDir: baseRepo,
          candidateDir: subCand,
          remoteUrl: bareServer,
          prNumber: 9,
          baseSha,
          headSha: subHead,
          mergeCommitSha: subMerge,
          mergeTreeSha: subTree,
          baseEnv: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
        }),
      /子模块/,
    );
    assert.equal(fs.existsSync(path.join(subCand, "evil-submodule")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
