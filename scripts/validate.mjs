#!/usr/bin/env node
/**
 * 零依赖 Shiko 开源市场仓库校验器：
 *   node scripts/validate.mjs --all
 *   node scripts/validate.mjs --pr-files changed.txt --pr-author alice --approvers Xiao-Lu-Liu --admins Xiao-Lu-Liu,liuxiaolu-working
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareVersions, makeCatalog, packageFilesHash, validVersion } from "./catalog.mjs";
import { gitJson, localPackageFiles, readSnapshot } from "./catalog-source.mjs";
import { dependencyCategories, validatePayload } from "./resource-payloads.mjs";
import { validAuthorAttestation } from "./author-attestation.mjs";
import { githubId, githubLogin, readUpstreamSkill, sealedSkillPayload, v5Skill } from "./skill-v5.mjs";
import { v4Mcp } from "./mcp-v4.mjs";

export const DEFAULT_ADMINS = ["xiao-lu-liu", "liuxiaolu-working"];

export const CATEGORY_MAP = {
  channels: { type: "channel", group: "infra", executable: true },
  "harness-adapters": { type: "harness_adapter", group: "infra", executable: true },
  "provider-presets": { type: "provider_preset", group: "infra", executable: false },
  "group-templates": { type: "group_template", group: "people", executable: false },
  "identity-templates": { type: "identity_template", group: "people", executable: false },
  "secretary-templates": { type: "secretary_template", group: "people", executable: false },
  skills: { type: "skill", group: "gear", executable: true },
  mcps: { type: "mcp", group: "gear", executable: true },
};

const GENERATED_ROOT_FILES = new Set(["manifest.json", "owners.json"]);
const TEMPLATE_ENTRIES = { identity_template: "identity", group_template: "group", secretary_template: "secretary", provider_preset: "preset" };
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;
const TEXT_EXTS = new Set([".json", ".md", ".txt", ".yml", ".yaml", ".toml", ".js", ".mjs", ".ts", ".py", ".sh", ".env", ".pem", ".key"]);

const SECRET_PATTERNS = [
  { name: "OpenAI / generic sk- key", re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: "GitHub token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: "AWS Access Key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Private key header", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/ },
  {
    name: "Hardcoded credential assignment",
    re: /"(?:api_key|apiKey|access_token|secret_key|proxy_password|password)"\s*:\s*"(?!\s*$|your[_-]|YOUR[_-]|\$\{|<)[^"]{8,}"/i,
  },
];

const opts = parseArgs(process.argv.slice(2));
const ROOT = path.resolve(opts.root || path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));

const errors = [];
function fail(msg) {
  errors.push(msg);
}

function readJson(filePath, label) {
  try {
    if (!fs.lstatSync(filePath).isFile()) throw new Error("JSON 必须是普通文件");
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    fail(`${label}: JSON 解析失败 (${err.message})`);
    return null;
  }
}

function inside(dir, full) {
  const relative = path.relative(dir, full);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function checkLinks(dir, boundary = dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      checkLinks(full, boundary);
    } else if (entry.isSymbolicLink()) {
      const target = fs.readlinkSync(full);
      const lexical = path.resolve(dir, target);
      if (path.isAbsolute(target) || !inside(boundary, lexical)) {
        fail(`符号链接必须位于资源包内: ${path.relative(ROOT, full)}`);
        continue;
      }
      let next = path.relative(boundary, lexical).split(path.sep);
      let resolved = boundary;
      let hops = 0;
      while (next.length) {
        const component = next.shift();
        if (!component) continue;
        resolved = path.join(resolved, component);
        const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
        if (!stat) {
          fail(`失效的符号链接: ${path.relative(ROOT, full)}`);
          break;
        }
        if (stat.isSymbolicLink()) {
          const text = fs.readlinkSync(resolved);
          const dest = path.resolve(path.dirname(resolved), text);
          if (++hops > 40 || path.isAbsolute(text) || !inside(boundary, dest)) {
            fail(`符号链接目标越界或循环: ${path.relative(ROOT, full)}`);
            break;
          }
          next = [...path.relative(boundary, dest).split(path.sep), ...next];
          resolved = boundary;
        }
      }
    }
  }
}

function walkFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".DS_Store") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function parseArgs(argv) {
  const parsed = { all: false, prFiles: null, prAuthor: "", prAuthorId: "", approvers: [], admins: null, appBots: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--all") parsed.all = true;
    else if (a === "--root") parsed.root = argv[++i];
    else if (a === "--owners-file") parsed.ownersFile = argv[++i];
    else if (a === "--pr-files") parsed.prFiles = argv[++i];
    else if (a === "--pr-author") parsed.prAuthor = (argv[++i] || "").trim().toLowerCase();
    else if (a === "--pr-author-id") parsed.prAuthorId = argv[++i] || "";
    else if (a === "--approvers") parsed.approvers = (argv[++i] || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    else if (a === "--approver-ids") parsed.approverIds = JSON.parse(argv[++i] || "{}");
    else if (a === "--admins") parsed.admins = (argv[++i] || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    else if (a === "--app-bots") parsed.appBots = (argv[++i] || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    else if (a === "--author-attestation") parsed.authorAttestation = argv[++i];
    else if (a === "--upstream-fixtures") parsed.upstreamFixtures = argv[++i];
  }
  if (parsed.admins === null) parsed.admins = [...DEFAULT_ADMINS];
  return parsed;
}

function loadTaxonomy() {
  const taxPath = path.join(ROOT, "taxonomy.json");
  if (!fs.existsSync(taxPath)) {
    fail("缺少根目录 taxonomy.json");
    return { officialCategories: new Set(), allowedLicenses: new Set() };
  }
  const tax = readJson(taxPath, "taxonomy.json");
  if (!tax) return { officialCategories: new Set(), allowedLicenses: new Set() };
  const officialCategories = new Set(tax.officialCategories || []);
  const allowedLicenses = new Set(tax.allowedLicenses || []);
  if (officialCategories.size === 0) fail("taxonomy.json 至少需要定义 1 个 officialCategories");
  if (allowedLicenses.size === 0) fail("taxonomy.json 至少需要定义 1 个 allowedLicenses");
  return { officialCategories, allowedLicenses };
}

function discoverItems() {
  const items = new Map();
  for (const [catDir, expected] of Object.entries(CATEGORY_MAP)) {
    const absCat = path.join(ROOT, catDir);
    if (!fs.existsSync(absCat)) continue;
    if (!fs.lstatSync(absCat).isDirectory()) {
      fail(`${catDir} 必须是普通目录`);
      continue;
    }
    for (const entry of fs.readdirSync(absCat, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const slug = entry.name;
      const id = `${catDir}/${slug}`;
      const absDir = path.join(absCat, slug);
      items.set(id, { id, catDir, slug, absDir, expected });
    }
  }
  return items;
}

function validatePermissions(id, permissions) {
  if (!permissions || typeof permissions !== "object" || Array.isArray(permissions)) {
    fail(`${id}: 可执行装备必须声明 permissions 对象`);
    return;
  }
  if (typeof permissions.shell !== "boolean") fail(`${id}: permissions.shell 必须是布尔值`);
  if (typeof permissions.network !== "boolean") fail(`${id}: permissions.network 必须是布尔值`);
  if (!["none", "workspace", "full"].includes(permissions.filesystem)) {
    fail(`${id}: permissions.filesystem 必须为 none | workspace | full`);
  }
  if (permissions.filesystem_access !== undefined &&
    (permissions.filesystem === "none" || !["read-only", "read-write"].includes(permissions.filesystem_access))) {
    fail(`${id}: permissions.filesystem_access 必须标注有效的读写权限`);
  }
  if (!Array.isArray(permissions.env) || !permissions.env.every((e) => typeof e === "string" && /^[A-Z0-9_]+$/i.test(e))) {
    fail(`${id}: permissions.env 必须是环境变量名字符串数组`);
  }
}

function validateItem(item, taxonomy, allIds, released, activeItems) {
  const { id, slug, absDir, expected } = item;
  if (!SLUG_RE.test(slug)) {
    fail(`${id}: 目录名不合法，仅允许小写字母/数字/短横线且长度 3–64`);
  }

  const manifestPath = path.join(absDir, "manifest.json");
  const readmePath = path.join(absDir, "readme.md");
  if (!fs.existsSync(manifestPath)) fail(`${id}: 缺少必填文件 manifest.json`);
  if (!fs.lstatSync(readmePath, { throwIfNoEntry: false })?.isFile()) fail(`${id}: 缺少普通文件 readme.md`);

  const manifest = fs.existsSync(manifestPath) ? readJson(manifestPath, `${id}/manifest.json`) : null;
  if (manifest) {
    if (manifest.schema_version !== "1.0") fail(`${id}: schema_version 必须为 "1.0"`);
    if (manifest.id !== id) fail(`${id}: manifest.id (${manifest.id}) 必须与目录路径 "${id}" 一致`);
    if (manifest.type !== expected.type) fail(`${id}: type 必须为 "${expected.type}"`);
    if (manifest.market_group !== expected.group) fail(`${id}: market_group 必须为 "${expected.group}"`);
    if (!manifest.name || typeof manifest.name !== "string") fail(`${id}: 缺少有效 name`);
    if (!manifest.summary || typeof manifest.summary !== "string") fail(`${id}: 缺少有效 summary`);
    if (!manifest.owner_github || typeof manifest.owner_github !== "string") fail(`${id}: 缺少有效 owner_github`);
    if (!validVersion(manifest.version)) fail(`${id}: version (${manifest.version}) 必须符合 SemVer，市场版本不含构建元数据`);

    if (!manifest.license || !taxonomy.allowedLicenses.has(manifest.license)) {
      fail(`${id}: license (${manifest.license}) 必须在 taxonomy.json allowedLicenses 白名单内`);
    }

    if (!Array.isArray(manifest.categories) || manifest.categories.length === 0) {
      fail(`${id}: categories 必须为非空数组`);
    } else {
      for (const cat of manifest.categories) {
        if (!taxonomy.officialCategories.has(cat)) {
          fail(`${id}: categories 包含未在 taxonomy.json 登记的值 "${cat}"`);
        }
      }
    }

    if (expected.executable) {
      validatePermissions(id, manifest.permissions);
    }

    const deps = [];
    const dependencies = manifest.dependencies ?? {};
    if (!dependencies || typeof dependencies !== "object" || Array.isArray(dependencies)) {
      fail(`${id}: dependencies 必须是对象`);
    }
    for (const [kind, list] of Object.entries(dependencies)) {
      const category = Object.hasOwn(dependencyCategories, kind) ? dependencyCategories[kind] : undefined;
      if (!category || !Array.isArray(list)) {
        fail(`${id}: dependencies.${kind} 必须为已登记分类的数组`);
        continue;
      }
      for (const depId of list) {
        if (typeof depId !== "string" || depId.split("/").length !== 2 ||
          !depId.startsWith(category + "/") || !SLUG_RE.test(depId.slice(category.length + 1))) {
          fail(`${id}: dependencies.${kind} 必须使用完整市场 ID (${depId})`);
          continue;
        }
        deps.push(depId);
        const locked = released.get(id + "@" + manifest.version)?.dependency_lock;
        if (!allIds.has(depId) && !locked?.some((pin) => pin.id === depId)) {
          fail(`${id}: 依赖的内部资源 "${depId}" 不存在于仓库中`);
        }
      }
    }
    item.deps = deps;
    item.manifest = manifest;
    const prior = (manifest.version && released.get(id + "@" + manifest.version))
      || activeRelease(activeItems, released, id);
    const priorDoc = archivedTemplateDoc(id, prior, expected.type);
    try {
      validatePayload(item, manifest, priorDoc);
    } catch (error) {
      fail(`${id}: ${error.message}`);
    }
  }

  for (const file of walkFiles(absDir)) {
    const rel = path.relative(absDir, file).replaceAll("\\", "/");
    const ext = path.extname(file).toLowerCase();
    if (rel.startsWith("photo/")) {
      const st = fs.statSync(file);
      if (st.size > MAX_IMAGE_BYTES) {
        fail(`${id}/${rel}: 图片体积 ${(st.size / 1024 / 1024).toFixed(2)}MB 超出 2MB 限制`);
      }
    }
    if (TEXT_EXTS.has(ext)) {
      const content = fs.readFileSync(file, "utf8");
      for (const rule of SECRET_PATTERNS) {
        if (rule.re.test(content)) {
          fail(`${id}/${rel}: 疑似包含敏感密钥或明文凭据 (${rule.name})，已拦截`);
        }
      }
    }
  }
}

function checkCycles(items) {
  const visiting = new Set();
  const visited = new Set();
  function dfs(id, trail) {
    if (visiting.has(id)) {
      fail(`检测到循环依赖: ${[...trail, id].join(" -> ")}`);
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    const node = items.get(id);
    for (const dep of node?.deps || []) {
      if (items.has(dep)) dfs(dep, [...trail, id]);
    }
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of items.keys()) dfs(id, []);
}

function latestRelease(released, itemId) {
  return [...released.values()].filter(release => release.id === itemId).sort((a, b) => compareVersions(b.version, a.version))[0];
}

function activeRelease(activeItems, released, itemId) {
  const current = activeItems?.get(itemId);
  if (current?.version) {
    const match = released.get(itemId + "@" + current.version);
    if (match) return match;
    if (typeof current.commit_sha === "string") return { id: itemId, version: current.version, commit_sha: current.commit_sha };
  }
  return latestRelease(released, itemId);
}

function archivedManifest(itemId, release) {
  if (!release || !/^[0-9a-f]{40}$/.test(release.commit_sha) || !fs.existsSync(path.join(ROOT, ".git"))) return null;
  return gitJson(ROOT, release.commit_sha, itemId + "/manifest.json");
}

function archivedTemplateDoc(itemId, release, type) {
  const entry = Object.hasOwn(TEMPLATE_ENTRIES, type) ? TEMPLATE_ENTRIES[type] : undefined;
  if (!entry) return null;
  const old = archivedManifest(itemId, release);
  const rel = old?.entrypoints?.[entry];
  if (typeof rel !== "string" || !rel || rel.startsWith("/") || rel.includes("..")) return null;
  return gitJson(ROOT, release.commit_sha, `${itemId}/${rel}`);
}

function checkPrGovernance(parsed, items, released, activeItems) {
  if (!parsed.prFiles) return;
  const fileList = fs.readFileSync(parsed.prFiles, "utf8");
  const changed = fileList.split(fileList.includes("\0") ? "\0" : /\r?\n/).filter(Boolean);

  for (const f of changed) {
    if (GENERATED_ROOT_FILES.has(f)) {
      fail(`禁止在 PR 中手工修改自动生成文件: ${f}`);
    }
  }

  if (!parsed.admins.length) {
    fail("MARKET_ADMINS 尚未配置：投稿审批不能完成");
    return;
  }

  const protectedChange = (f) => f.startsWith(".github/") || f.startsWith("scripts/");
  const isSubmission = (f) => Object.hasOwn(CATEGORY_MAP, f.split("/")[0]) || f === "rollbacks.json";
  if (changed.some(protectedChange) && changed.some(isSubmission)) {
    fail("投稿内容和市场校验/发布规则应分别提交 PR");
  }

  const ownersPath = parsed.ownersFile || path.join(ROOT, "owners.json");
  const owners = fs.existsSync(ownersPath) ? readJson(ownersPath, "owners.json") || {} : {};
  const adminSet = new Set(parsed.admins);
  const approverSet = new Set(parsed.approvers);
  const reviewAdmins = [...approverSet].filter((a) => a !== parsed.prAuthor && adminSet.has(a));
  const proof = parsed.authorAttestation ? readJson(parsed.authorAttestation, "author-attestation") : [];
  const envelopes = Array.isArray(proof) ? proof : [proof];
  const keyring = process.env.MARKET_INTAKE_PUBKEYS ? JSON.parse(process.env.MARKET_INTAKE_PUBKEYS) : {};
  const fixtures = parsed.upstreamFixtures ? readJson(parsed.upstreamFixtures, "upstream fixtures") ?? {} : {};
  const preApprovalErrors = errors.length;
  if (!reviewAdmins.length) {
    fail(`需指定审核管理员 (${parsed.admins.join(", ")}) 审阅并批准当前 PR 提交`);
  }

  const touchedItemIds = new Set();
  for (const f of changed) {
    const parts = f.split("/");
    if (parts.length >= 2 && CATEGORY_MAP[parts[0]]) {
      touchedItemIds.add(`${parts[0]}/${parts[1]}`);
    }
  }

  for (const itemId of touchedItemIds) {
    const item = items.get(itemId);
    const submitted = item?.manifest;
    const prior = (submitted?.version && released.get(itemId + "@" + submitted.version))
      || activeRelease(activeItems, released, itemId);
    const old = archivedManifest(itemId, prior);
    const existingOwner = (owners[itemId] || old?.owner_github || "").toLowerCase();
    const templateEntry = submitted && Object.hasOwn(TEMPLATE_ENTRIES, submitted.type) ? TEMPLATE_ENTRIES[submitted.type] : undefined;
    const communityTemplate = Boolean(templateEntry && typeof submitted?.owner_github === "string" &&
      (submitted.owner_github.toLowerCase() !== "official" || Boolean(existingOwner && existingOwner !== "official")));
    if (submitted?.type === "skill" && !existingOwner && !v5Skill(submitted)) {
      fail(`${itemId}: 新投稿 Skill 必须封存为 payload/SKILL.md`);
    }
    if (submitted?.type === "mcp" && !existingOwner && !v4Mcp(submitted)) {
      fail(`${itemId}: 新投稿 MCP 必须声明 upstream 来源`);
    }
    if (submitted && (v5Skill(submitted) || v4Mcp(submitted) || communityTemplate)) {
      const m = submitted;
      try {
        const files = localPackageFiles(item.absDir);
        const payload = sealedSkillPayload(m, files);
        const owner = m.owner_github.toLowerCase();
        if (communityTemplate && (!githubLogin.test(owner) || typeof m.owner_github_id !== "string" || !githubId.test(m.owner_github_id))) {
          fail(`${itemId}: 社区模板必须声明 GitHub 作者和字符串 owner_github_id`);
        }
        const archivedEntry = old?.entrypoints?.[templateEntry];
        const expectedEntry = Boolean(prior) && typeof archivedEntry === "string"
          ? archivedEntry
          : `${templateEntry}.json`;
        if (communityTemplate && m.entrypoints?.[templateEntry] !== expectedEntry) {
          fail(`${itemId}: 社区模板须以 ${expectedEntry} 作为封存入口`);
        }
        const ownerMismatch = Boolean(
          existingOwner && (owner !== existingOwner || (old?.owner_github_id && old.owner_github_id !== m.owner_github_id)),
        );
        if (ownerMismatch) {
          fail(`${itemId}: 封存资源的原维护者身份不可在更新 PR 中替换`);
        }
        if (!reviewAdmins.some(admin => admin !== owner)) fail(`${itemId}: 需要独立管理员批准当前提交`);
        const direct = parsed.prAuthor === owner &&
          (parsed.prAuthorId === m.owner_github_id || (!communityTemplate && !parsed.prAuthorId));
        const reviewed = approverSet.has(owner) &&
          (parsed.approverIds ? parsed.approverIds[owner] === m.owner_github_id : !communityTemplate);
        const attested = parsed.appBots.includes(parsed.prAuthor) && validAuthorAttestation(envelopes, keyring, m, files);
        let officialInitiatorInvalid = false;
        if (owner === "official") {
          officialInitiatorInvalid = !existingOwner && !adminSet.has(parsed.prAuthor);
          if (officialInitiatorInvalid) {
            fail(`${itemId}: 首次发布官方资源 (owner_github=official) 必须由审核管理员发起 PR，请更正归属或由管理员提交`);
          }
        } else if (!direct && !reviewed && !attested) {
          fail(`${itemId}: 需要作者提交、当前提交的作者批准或有效 author-attestation`);
        }
        if (payload && m.upstream && preApprovalErrors === 0 && !ownerMismatch && !officialInitiatorInvalid) {
          const source = readUpstreamSkill(m.upstream, fixtures);
          if (packageFilesHash(source) !== packageFilesHash(payload)) fail(`${itemId}: 作者固定提交的文件、路径或模式与 payload 不一致`);
        }
        if (m.forked_from) {
          const from = m.forked_from;
          const release = released.get(from.id + "@" + from.version);
          const original = release?.commit_sha === from.commit && archivedManifest(from.id, release);
          if (!original || original.owner_github !== from.owner_github || original.license !== m.license) {
            fail(`${itemId}: Fork 必须引用已封存版本并保留原作者与许可证`);
          }
        }
      } catch (error) {
        fail(`${itemId}: ${error.message}`);
      }
      continue;
    }
    if (existingOwner) {
      const platformOwned = existingOwner === "official";
      const archivedOwnerId = typeof old?.owner_github_id === "string" && githubId.test(old.owner_github_id)
        ? old.owner_github_id
        : "";
      const directOwner = parsed.prAuthor === existingOwner &&
        (!archivedOwnerId || parsed.prAuthorId === archivedOwnerId);
      const reviewedOwner = approverSet.has(existingOwner) &&
        (!archivedOwnerId || parsed.approverIds?.[existingOwner] === archivedOwnerId);
      const ownerApproved = platformOwned
        ? reviewAdmins.length > 0
        : directOwner || reviewedOwner;
      if (!ownerApproved) {
        fail(`${itemId}: 修改已有资源必须获得原创建者 @${existingOwner} 的 Approve`);
      }
      if (!reviewAdmins.some((a) => a !== existingOwner && (!archivedOwnerId || (
        typeof parsed.approverIds?.[a] === "string"
        && githubId.test(parsed.approverIds[a])
        && parsed.approverIds[a] !== archivedOwnerId
      )))) {
        fail(`${itemId}: 修改已有资源必须获得审核管理员的 Approve（Owner + Admin 双审）`);
      }
      if (item?.manifest && item.manifest.owner_github.toLowerCase() !== existingOwner && !adminSet.has(parsed.prAuthor)) {
        fail(`${itemId}: 禁止擅自变更 owner_github（原 owner 为 @${existingOwner}）`);
      }
    } else if (item?.manifest) {
      if (parsed.prAuthor && !adminSet.has(parsed.prAuthor) && item.manifest.owner_github.toLowerCase() !== parsed.prAuthor) {
        fail(`${itemId}: 新增资源的 manifest.owner_github (${item.manifest.owner_github}) 必须与 PR 提交者 @${parsed.prAuthor} 一致`);
      }
    }
  }
}

if (opts.prFiles) {
  for (const cat of Object.keys(CATEGORY_MAP)) {
    const base = path.join(ROOT, cat);
    const stat = fs.lstatSync(base, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isDirectory()) {
      fail(`${cat} 必须是普通目录`);
      continue;
    }
    for (const item of fs.readdirSync(base, { withFileTypes: true })) {
      if (item.isDirectory()) checkLinks(path.join(base, item.name));
      if (item.isSymbolicLink()) fail(`${cat}/${item.name} 必须是普通资源目录`);
    }
  }
  for (const name of ["taxonomy.json", "manifest.json", "owners.json", "rollbacks.json"]) {
    if (fs.lstatSync(path.join(ROOT, name), { throwIfNoEntry: false })?.isSymbolicLink()) {
      fail(`${name} 必须是普通文件`);
    }
  }
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
}

const taxonomy = loadTaxonomy();
const items = discoverItems();
const allIds = new Set(items.keys());
const previousIndex = fs.existsSync(path.join(ROOT, "manifest.json"))
  ? readJson(path.join(ROOT, "manifest.json"), "manifest.json")
  : {};
const released = new Map((previousIndex?.releases || []).map((r) => [r.id + "@" + r.version, r]));
const activeItems = new Map((previousIndex?.items || []).map((entry) => [entry.id, entry]));

for (const item of items.values()) {
  validateItem(item, taxonomy, allIds, released, activeItems);
}
checkCycles(items);
checkPrGovernance(opts, items, released, activeItems);
if (!errors.length) {
  try {
    makeCatalog(readSnapshot(ROOT, null, previousIndex), previousIndex?.releases ? previousIndex : null);
  } catch (error) {
    fail(error.message);
  }
}

if (errors.length > 0) {
  console.error(`❌ 校验失败（共 ${errors.length} 项错误）：`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

console.log(`✅ 校验通过：共检查 ${items.size} 个资源包，无 Schema/依赖/密钥/权限违规。`);
