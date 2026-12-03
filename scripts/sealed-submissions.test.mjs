import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { attestationMessage, attestationsFromBody, validAuthorAttestation } from "./author-attestation.mjs";
import { localPackageFiles } from "./catalog-source.mjs";
import { packageFilesHash } from "./catalog.mjs";
import { validateMcpRelease } from "./mcp-v4.mjs";
import { readUpstreamSkill, sealedSkillPayload, skillSubtreeDigest } from "./skill-v5.mjs";

const scripts = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(scripts, "fixtures");
const readJSON = file => JSON.parse(fs.readFileSync(file));
const runValidator = (root, args, env = {}) => spawnSync(process.execPath,
  [path.join(scripts, "validate.mjs"), "--root", root, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
const assertOK = result => assert.equal(result.status, 0, result.stderr + result.stdout);

function fixture(t, name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agora-sealed-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(path.join(fixtures, name), root, { recursive: true });
  fs.copyFileSync(path.join(scripts, "../taxonomy.json"), path.join(root, "taxonomy.json"));
  return root;
}

function hostedTemplate(t, id, entry) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agora-template-seal-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkg = path.join(root, id);
  fs.cpSync(path.join(scripts, "..", id), pkg, { recursive: true });
  fs.copyFileSync(path.join(scripts, "../taxonomy.json"), path.join(root, "taxonomy.json"));
  const manifestPath = path.join(pkg, "manifest.json"), entryPath = path.join(pkg, entry);
  const { upstream, ...original } = readJSON(manifestPath);
  const owner = "fixture-author", ownerId = "900000000000007";
  const manifest = { ...original, owner_github: owner, owner_github_id: ownerId };
  for (const dependency of manifest.dependencies?.identity_templates ?? []) {
    fs.cpSync(path.join(scripts, "..", dependency), path.join(root, dependency), { recursive: true });
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const proofFile = path.join(root, "proof.json"), changeFile = path.join(root, "changed");
  const attest = () => {
    const payload = { schema: "shiko-author-attestation-v1", item_id: id, version: manifest.version,
      owner_github: owner, owner_github_id: ownerId, package_files_hash: packageFilesHash(localPackageFiles(pkg)),
      upstream_commit: "", nonce: "template-qa", issued_at: "2026-12-01T00:00:00Z" };
    fs.writeFileSync(proofFile, JSON.stringify({ key_id: "qa", payload, signature: sign(null, attestationMessage(payload), privateKey).toString("base64") }));
  };
  attest();
  fs.writeFileSync(changeFile, id + "/" + entry + "\0");
  const env = { MARKET_INTAKE_PUBKEYS: JSON.stringify({ qa: publicKey.export({ type: "spki", format: "pem" }) }) };
  const args = ["--pr-files", changeFile];
  const admin = ["--approvers", "Xiao-Lu-Liu"];
  const viaApp = ["--pr-author", "shiko-market[bot]", "--app-bots", "shiko-market[bot]"];
  const proof = ["--author-attestation", proofFile];
  return { entryPath, owner, ownerId, attest, admin, viaApp, proof, validate: (...extra) => runValidator(root, [...args, ...extra], env) };
}

test("hosted identity binds the author's numeric GitHub ID and exact bytes to independent approval", t => {
  const { entryPath, owner, ownerId, attest, admin, viaApp, proof, validate } = hostedTemplate(t, "identity-templates/architect-lead", "identity.json");
  assertOK(validate(...viaApp, ...admin, ...proof));
  assert.match(validate(...viaApp, ...admin).stderr, /有效 author-attestation/);
  assert.equal(validate(...viaApp, ...proof).status, 1);
  assert.match(validate("--pr-author", owner, "--pr-author-id", "2345", ...admin).stderr, /有效 author-attestation/);
  assertOK(validate("--pr-author", owner, "--pr-author-id", ownerId, ...admin));
  const cleanBytes = fs.readFileSync(entryPath);
  fs.appendFileSync(entryPath, "\n");
  assert.match(validate(...viaApp, ...admin, ...proof).stderr, /有效 author-attestation/);
  for (const [field, value] of [["model", "local-qa-model"], ["local_id", "local-copy-1"], ["reasoningEffort", "high"], ["gateway", "local-gw"]]) {
    const privateDoc = { ...JSON.parse(cleanBytes.toString("utf8")), [field]: value };
    fs.writeFileSync(entryPath, JSON.stringify(privateDoc));
    attest();
    // Rejected as content error both before independent approval and with approval.
    assert.match(validate(...viaApp, ...proof).stderr, /identity 包含本机配置或未声明字段/);
    assert.match(validate(...viaApp, ...admin, ...proof).stderr, /identity 包含本机配置或未声明字段/);
  }
});

test("hosted group, secretary and provider templates require exact signed public payloads", async t => {
  const cases = [
    { id: "group-templates/software-delivery-team", entry: "group.json", forbid: /只能声明公开角色与锁定身份/,
      inject: d => { d.members[0].cwd = "/fixture/workspace"; } },
    { id: "secretary-templates/executive-chief", entry: "secretary.json", forbid: /包含本机配置或未声明字段/,
      inject: d => { d.nativeSessionId = "fixture-session"; } },
    { id: "provider-presets/openrouter", entry: "preset.json", forbid: /无凭据、查询或片段/,
      inject: d => { d.defaultUpstreamUrl += "?account=fixture"; } },
  ];
  for (const { id, entry, forbid, inject } of cases) {
    await t.test(id, sub => {
      const { entryPath, attest, admin, viaApp, proof, validate } = hostedTemplate(sub, id, entry);
      assertOK(validate(...viaApp, ...admin, ...proof));
      assert.match(validate(...viaApp, ...proof).stderr, /独立管理员批准/);
      fs.appendFileSync(entryPath, "\n");
      assert.match(validate(...viaApp, ...admin, ...proof).stderr, /有效 author-attestation/);
      const cleanDoc = readJSON(entryPath);
      const tag40 = "测".repeat(40);
      fs.writeFileSync(entryPath, JSON.stringify({ ...cleanDoc, tags: [tag40] }));
      attest();
      assertOK(validate(...viaApp, ...admin, ...proof));
      fs.writeFileSync(entryPath, JSON.stringify({ ...cleanDoc, tags: [tag40 + "超"] }));
      attest();
      assert.match(validate(...viaApp, ...proof).stderr, /单行标签列表/);
      fs.writeFileSync(entryPath, JSON.stringify(cleanDoc));
      const privateDoc = readJSON(entryPath);
      inject(privateDoc);
      fs.writeFileSync(entryPath, JSON.stringify(privateDoc));
      attest();
      assert.match(validate(...viaApp, ...admin, ...proof).stderr, forbid);
      if (entry === "preset.json") {
        privateDoc.defaultUpstreamUrl = "https://example.org/%2FUsers/qa/private";
        fs.writeFileSync(entryPath, JSON.stringify(privateDoc));
        attest();
        assert.match(validate(...viaApp, ...admin, ...proof).stderr, forbid);
      }
    });
  }
});

test("legacy template revisions preserve archived entrypoints and unchanged fields, while unlisting requires archived numeric author ID", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agora-legacy-template-rev-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "QA");
  git("config", "user.email", "qa@example.invalid");
  fs.copyFileSync(path.join(scripts, "../taxonomy.json"), path.join(root, "taxonomy.json"));

  const owner = "bob", ownerId = "22";
  // 1. Archive a legacy identity with nested entrypoint and historical model, plus a legacy group with patrol.
  const idSlug = "legacy-lead", idItem = `identity-templates/${idSlug}`;
  const idDir = path.join(root, idItem);
  fs.mkdirSync(path.join(idDir, "entries"), { recursive: true });
  const idManifest = {
    ...readJSON(path.join(scripts, "../identity-templates/architect-lead/manifest.json")),
    id: idItem, version: "1.0.0", owner_github: owner, owner_github_id: ownerId,
    entrypoints: { identity: "entries/lead.v1.json", readme: "readme.md" },
  };
  const idDoc = {
    ...readJSON(path.join(scripts, "../identity-templates/architect-lead/identity.json")),
    id: idSlug, model: "gpt-legacy-1",
  };
  fs.writeFileSync(path.join(idDir, "manifest.json"), JSON.stringify(idManifest));
  fs.writeFileSync(path.join(idDir, "entries/lead.v1.json"), JSON.stringify(idDoc));
  fs.writeFileSync(path.join(idDir, "readme.md"), "# Legacy Lead\n");

  const grpSlug = "legacy-team", grpItem = `group-templates/${grpSlug}`;
  const grpDir = path.join(root, grpItem);
  fs.cpSync(path.join(scripts, "../group-templates/software-delivery-team"), grpDir, { recursive: true });
  for (const dep of readJSON(path.join(grpDir, "manifest.json")).dependencies?.identity_templates ?? []) {
    fs.cpSync(path.join(scripts, "..", dep), path.join(root, dep), { recursive: true });
  }
  const grpManifest = {
    ...readJSON(path.join(grpDir, "manifest.json")),
    id: grpItem, version: "1.0.0", owner_github: owner, owner_github_id: ownerId,
  };
  const grpDoc = {
    ...readJSON(path.join(grpDir, "group.json")),
    id: grpSlug, patrol: { enabled: false, memberId: readJSON(path.join(grpDir, "group.json")).leadMemberId },
  };
  fs.writeFileSync(path.join(grpDir, "manifest.json"), JSON.stringify(grpManifest));
  fs.writeFileSync(path.join(grpDir, "group.json"), JSON.stringify(grpDoc));

  git("add", ".");
  git("commit", "-q", "-m", "archive legacy templates");
  execFileSync(process.execPath, [path.join(scripts, "build-manifest.mjs"), "--repo", root, "--git"]);

  const changeFile = path.join(root, "changed");
  const run = (...extra) => runValidator(root, ["--pr-files", changeFile, ...extra]);

  // Revise only public systemPrompt on legacy nested identity (keeping entries/lead.v1.json and unchanged model) -> PASS.
  fs.writeFileSync(path.join(idDir, "manifest.json"), JSON.stringify({ ...idManifest, version: "1.0.1" }));
  fs.writeFileSync(path.join(idDir, "entries/lead.v1.json"), JSON.stringify({ ...idDoc, systemPrompt: "updated public prompt" }));
  fs.writeFileSync(changeFile, `${idItem}/manifest.json\0${idItem}/entries/lead.v1.json\0`);
  assertOK(run("--pr-author", owner, "--pr-author-id", ownerId, "--approvers", "Xiao-Lu-Liu"));

  // Modifying or omitting historical model on revision -> REJECT before approval.
  fs.writeFileSync(path.join(idDir, "entries/lead.v1.json"), JSON.stringify({ ...idDoc, model: "gpt-new-tampered" }));
  assert.match(run("--pr-author", owner, "--pr-author-id", ownerId).stderr, /identity 包含本机配置或未声明字段/);
  const { model: _omittedModel, ...idWithoutModel } = idDoc;
  fs.writeFileSync(path.join(idDir, "entries/lead.v1.json"), JSON.stringify({ ...idWithoutModel, systemPrompt: "updated public prompt" }));
  assert.match(run("--pr-author", owner, "--pr-author-id", ownerId).stderr, /identity 包含本机配置或未声明字段/);

  // Moving archived nested entrypoint to another subpath or root identity.json on revision -> REJECT before approval.
  fs.writeFileSync(path.join(idDir, "entries/lead.v1.json"), JSON.stringify({ ...idDoc, systemPrompt: "updated public prompt" }));
  fs.writeFileSync(path.join(idDir, "entries/other.json"), JSON.stringify({ ...idDoc, systemPrompt: "updated public prompt" }));
  fs.writeFileSync(path.join(idDir, "manifest.json"), JSON.stringify({
    ...idManifest, version: "1.0.1", entrypoints: { identity: "entries/other.json", readme: "readme.md" },
  }));
  assert.match(run("--pr-author", owner, "--pr-author-id", ownerId).stderr, /须以 entries\/lead\.v1\.json 作为封存入口/);
  fs.rmSync(path.join(idDir, "entries/other.json"));
  fs.writeFileSync(path.join(idDir, "identity.json"), JSON.stringify({ ...idDoc, systemPrompt: "updated public prompt" }));
  fs.writeFileSync(path.join(idDir, "manifest.json"), JSON.stringify({
    ...idManifest, version: "1.0.1", entrypoints: { identity: "identity.json", readme: "readme.md" },
  }));
  assert.match(run("--pr-author", owner, "--pr-author-id", ownerId).stderr, /须以 entries\/lead\.v1\.json 作为封存入口/);
  fs.rmSync(path.join(idDir, "identity.json"));
  fs.writeFileSync(path.join(idDir, "manifest.json"), JSON.stringify({ ...idManifest, version: "1.0.1" }));

  // Revise only public rules on legacy group (keeping unchanged patrol) -> PASS.
  fs.writeFileSync(path.join(grpDir, "manifest.json"), JSON.stringify({ ...grpManifest, version: "1.0.1" }));
  fs.writeFileSync(path.join(grpDir, "group.json"), JSON.stringify({ ...grpDoc, rules: "updated rules" }));
  fs.writeFileSync(changeFile, `${grpItem}/manifest.json\0${grpItem}/group.json\0`);
  assertOK(run("--pr-author", owner, "--pr-author-id", ownerId, "--approvers", "Xiao-Lu-Liu"));

  // Modifying or omitting historical patrol on revision -> REJECT before approval.
  fs.writeFileSync(path.join(grpDir, "group.json"), JSON.stringify({ ...grpDoc, patrol: { enabled: true, memberId: grpDoc.leadMemberId } }));
  assert.match(run("--pr-author", owner, "--pr-author-id", ownerId).stderr, /group 包含本机配置或未声明字段/);
  const { patrol: _omittedPatrol, ...grpWithoutPatrol } = grpDoc;
  fs.writeFileSync(path.join(grpDir, "group.json"), JSON.stringify({ ...grpWithoutPatrol, rules: "updated rules" }));
  assert.match(run("--pr-author", owner, "--pr-author-id", ownerId).stderr, /group 包含本机配置或未声明字段/);
  fs.writeFileSync(path.join(grpDir, "group.json"), JSON.stringify({ ...grpDoc, rules: "updated rules" }));

  // Declared rollback from 1.0.9 (different historical model) back to archived 1.0.0 validates against 1.0.0 baseline.
  const idV9Manifest = { ...idManifest, version: "1.0.9" };
  const idV9Doc = { ...idDoc, model: "gpt-legacy-9" };
  fs.writeFileSync(path.join(idDir, "manifest.json"), JSON.stringify(idV9Manifest));
  fs.writeFileSync(path.join(idDir, "entries/lead.v1.json"), JSON.stringify(idV9Doc));
  git("add", idItem);
  git("commit", "-q", "-m", "archive legacy 1.0.9");
  execFileSync(process.execPath, [path.join(scripts, "build-manifest.mjs"), "--repo", root, "--git"]);
  fs.writeFileSync(path.join(idDir, "manifest.json"), JSON.stringify(idManifest));
  fs.writeFileSync(path.join(idDir, "entries/lead.v1.json"), JSON.stringify(idDoc));
  fs.writeFileSync(path.join(root, "rollbacks.json"), JSON.stringify({
    [idItem]: { from_version: "1.0.9", to_version: "1.0.0", reason: "restore verified 1.0.0" },
  }));
  fs.writeFileSync(changeFile, `${idItem}/manifest.json\0${idItem}/entries/lead.v1.json\0rollbacks.json\0`);
  const rbNoAdmin = run("--pr-author", owner, "--pr-author-id", ownerId);
  assert.equal(rbNoAdmin.status, 1);
  assert.doesNotMatch(rbNoAdmin.stderr, /包含本机配置或未声明字段/);
  assert.match(rbNoAdmin.stderr, /需要独立管理员批准/);
  assertOK(run("--pr-author", owner, "--pr-author-id", ownerId, "--approvers", "Xiao-Lu-Liu"));
  fs.rmSync(path.join(root, "rollbacks.json"));

  // Whole-package deletion/unlisting of a template with archived owner_github_id requires exact numeric author & independent admin IDs.
  fs.rmSync(idDir, { recursive: true, force: true });
  fs.writeFileSync(changeFile, `${idItem}/manifest.json\0`);
  const adminIds = JSON.stringify({ "xiao-lu-liu": "100" });
  const sameAdminIds = JSON.stringify({ "xiao-lu-liu": ownerId });
  assert.match(run("--pr-author", owner, "--approvers", "Xiao-Lu-Liu", "--approver-ids", adminIds).stderr, /必须获得原创建者/);
  assert.match(run("--pr-author", owner, "--pr-author-id", "999", "--approvers", "Xiao-Lu-Liu", "--approver-ids", adminIds).stderr, /必须获得原创建者/);
  assert.match(run("--pr-author", owner, "--pr-author-id", ownerId, "--approvers", "Xiao-Lu-Liu").stderr, /必须获得审核管理员/);
  assert.match(run("--pr-author", owner, "--pr-author-id", ownerId, "--approvers", "Xiao-Lu-Liu", "--approver-ids", sameAdminIds).stderr, /必须获得审核管理员/);
  assertOK(run("--pr-author", owner, "--pr-author-id", ownerId, "--approvers", "Xiao-Lu-Liu", "--approver-ids", adminIds));
});

test("sealed Skill attestation requires current exact bytes and independent approval", t => {
  const root = fixture(t, "skill-v5"), id = "skills/v5-notes", pkg = path.join(root, id);
  const manifest = readJSON(path.join(pkg, "manifest.json")), proofFile = path.join(root, "author-attestation.json");
  const envelope = readJSON(proofFile), keyring = readJSON(path.join(root, "intake-pubkeys.json"));
  const env = { MARKET_INTAKE_PUBKEYS: JSON.stringify(keyring) };
  const digests = readJSON(path.join(root, "digests.json"));
  const files = localPackageFiles(pkg);
  assert.ok(Object.values(digests).includes(packageFilesHash(files)));
  assert.ok(Object.values(digests).includes(skillSubtreeDigest(sealedSkillPayload(manifest, files))));
  const parsed = attestationsFromBody("<!-- shiko-author-attestation " + Buffer.from(JSON.stringify(envelope)).toString("base64url") + " -->");
  assert.equal(validAuthorAttestation(parsed, keyring, manifest, files), true);

  const change = path.join(root, "changed");
  fs.writeFileSync(change, id + "/payload/SKILL.md\0");
  const args = ["--pr-files", change, "--pr-author", "shiko-market[bot]", "--app-bots", "shiko-market[bot]"];
  const admin = ["--approvers", "Xiao-Lu-Liu"], proof = ["--author-attestation", proofFile];
  assertOK(runValidator(root, [...args, ...admin, ...proof], env));
  assert.equal(runValidator(root, [...args, ...admin], env).status, 1);
  assert.equal(runValidator(root, [...args, ...proof], env).status, 1);
  fs.appendFileSync(path.join(pkg, "payload/SKILL.md"), "\n");
  assert.equal(runValidator(root, [...args, ...admin, ...proof], env).status, 1);
  const ownerId = JSON.stringify({ [manifest.owner_github]: manifest.owner_github_id });
  assertOK(runValidator(root, [...args, ...proof, "--approvers", "Xiao-Lu-Liu," + manifest.owner_github, "--approver-ids", ownerId], env));
});

test("author Git pin reads the precise path and modes while historical seal is standalone", t => {
  const root = fixture(t, "skill-v5"), repo = path.join(root, "author"), source = path.join(repo, "prompts/notes");
  const pkg = path.join(root, "skills/v5-notes"), payloadDir = path.join(pkg, "payload");
  fs.mkdirSync(repo);
  fs.cpSync(payloadDir, source, { recursive: true });
  fs.writeFileSync(path.join(source, "readme.md"), "Author attachment\n");
  fs.writeFileSync(path.join(source, "manifest.json"), '{"local":"author"}\n');
  fs.writeFileSync(path.join(source, "shell-script.sh"), "#!/bin/sh\n", { mode: 0o755 });
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Agora Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Original");
  const original = git("rev-parse", "HEAD");
  const manifestPath = path.join(pkg, "manifest.json"), manifest = readJSON(manifestPath);
  fs.cpSync(source, payloadDir, { recursive: true, force: true });
  manifest.permissions.shell = true;
  manifest.upstream = { repository: "example-author/demo-skills", path: "prompts/notes", commit: original,
    subtree_sha256: skillSubtreeDigest(localPackageFiles(payloadDir)) };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const fixturePath = path.join(root, "source-map.json");
  fs.writeFileSync(fixturePath, JSON.stringify({ [manifest.upstream.repository]: repo }));

  fs.appendFileSync(path.join(source, "SKILL.md"), "Author's newer edit\n");
  git("add", ".");
  git("-c", "user.name=Agora Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Later author edit");
  assert.equal(skillSubtreeDigest(readUpstreamSkill(manifest.upstream, readJSON(fixturePath))), manifest.upstream.subtree_sha256);
  const change = path.join(root, "changed");
  fs.writeFileSync(change, "skills/v5-notes/payload/SKILL.md\0");
  const args = ["--pr-files", change, "--pr-author", manifest.owner_github, "--pr-author-id", manifest.owner_github_id,
    "--approvers", "Xiao-Lu-Liu", "--upstream-fixtures", fixturePath];
  assertOK(runValidator(root, args));
  fs.chmodSync(path.join(payloadDir, "shell-script.sh"), 0o644);
  manifest.upstream.subtree_sha256 = skillSubtreeDigest(localPackageFiles(payloadDir));
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const wrong = runValidator(root, args);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /文件、路径或模式/);
  fs.chmodSync(path.join(payloadDir, "shell-script.sh"), 0o755);
  manifest.upstream.subtree_sha256 = skillSubtreeDigest(localPackageFiles(payloadDir));
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  fs.renameSync(repo, path.join(root, "author-unavailable"));
  assertOK(runValidator(root, ["--all"]));
});

const loadMcp = (root, slug) => {
  const base = path.join(root, "mcps", slug);
  return [readJSON(path.join(base, "manifest.json")), readJSON(path.join(base, "mcp.json"))];
};

test("MCP v4 examples validate and Registry coordinates bind the selected real carrier", t => {
  const root = fixture(t, "mcp-v4");
  assertOK(runValidator(root, ["--all"]));
  const [manifest, doc] = loadMcp(root, "filesystem-workspace-demo");
  const reference = "io.github.upstash/context7@1.0.0", identifier = "@upstash/context7-mcp";
  const source = { origin: "mcp-registry", reference, package_type: "npm", package_identifier: identifier, package_version: "1.0.25" };
  doc.args = ["dlx", identifier + "@1.0.25"];
  doc.command = "pnpm";
  validateMcpRelease({ ...manifest, upstream: source }, doc);
  assert.throws(() => validateMcpRelease({ ...manifest, upstream: { ...source, package_version: "1.0.0" } }, doc), /所选包/);
  assert.throws(() => validateMcpRelease({ ...manifest, upstream: { ...source, package_type: "pypi" } }, doc), /所选包/);

  const oci = "docker.io/ns/image", digest = "sha256:" + "a".repeat(64);
  for (const [coordinate, version] of [[oci + ":1.0.0", "1.0.0"], [oci + "@" + digest, digest]]) {
    const image = { origin: "mcp-registry", reference: "io.github.example/docs@2.0.0", package_identifier: coordinate, package_type: "oci" };
    const recipe = { ...doc, command: "docker", args: ["run", "--rm", "-i", coordinate] };
    validateMcpRelease({ ...manifest, upstream: image }, recipe);
    validateMcpRelease({ ...manifest, upstream: { ...image, package_identifier: oci, package_version: version } }, recipe);
    assert.throws(() => validateMcpRelease({ ...manifest, upstream: { ...image, package_version: "2.0.0" } }, recipe), /所选包/);
  }
});

test("MCP GitHub runners match the same pinned repository and remote sources require the selected transport", t => {
  const root = fixture(t, "mcp-v4");
  const [manifest, doc] = loadMcp(root, "filesystem-workspace-demo");
  const repo = "example-author/docs", sha = "a".repeat(40);
  const upstream = { origin: "github", reference: repo + "@" + sha, repository: "https://github.com/" + repo };
  validateMcpRelease({ ...manifest, upstream }, { ...doc, args: ["-y", "github:" + repo + "#" + sha] });
  validateMcpRelease({ ...manifest, upstream }, { ...doc, command: "uv", args: ["tool", "run", "--from", "git+" + upstream.repository + ".git@" + sha, "docs"] });
  assert.throws(() => validateMcpRelease({ ...manifest, upstream }, doc), /GitHub 来源/);
  assert.throws(() => validateMcpRelease({ ...manifest, upstream }, { ...doc, args: ["-y", "github:" + repo + "#" + "b".repeat(40)] }), /完整提交/);
  const [remote, rd] = loadMcp(root, "remote-docs-demo");
  assert.throws(() => validateMcpRelease({ ...remote, upstream }, rd), /裸 URL 或 Registry/);
  const registry = { origin: "mcp-registry", reference: "io.github.example/docs@1.0.0", remote_type: "streamable-http", remote_url: rd.url };
  validateMcpRelease({ ...remote, upstream: registry }, rd);
  assert.throws(() => validateMcpRelease({ ...remote, upstream: { ...registry, remote_type: "sse" } }, rd), /远程载体/);
  assert.throws(() => validateMcpRelease({ ...remote, upstream: { origin: "remote", reference: "https://127.0.0.1/mcp" } },
    { ...rd, url: "https://127.0.0.1/mcp" }), /非私网 HTTPS/);
  assert.throws(() => validateMcpRelease(remote, { ...rd, headers: { Authorization: "Bearer mock-value" } }), /\$secret/);
});
