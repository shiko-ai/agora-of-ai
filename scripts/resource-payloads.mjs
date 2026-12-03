import { execFileSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sha256, validVersion } from "./catalog.mjs";

const targetSources = JSON.parse(fs.readFileSync(new URL("./harness-targets.json", import.meta.url)));
const resourceId = /^[a-z0-9][a-z0-9-]{0,63}$/;
const reservedId = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
const protocols = new Set(["openai-chat", "openai-responses", "anthropic-messages"]);

export const dependencyCategories = {
  channels: "channels",
  harness_adapters: "harness-adapters",
  provider_presets: "provider-presets",
  group_templates: "group-templates",
  identity_templates: "identity-templates",
  secretary_templates: "secretary-templates",
  mcps: "mcps",
  skills: "skills",
};

const entryByType = {
  channel: "plugin",
  harness_adapter: "plugin",
  provider_preset: "preset",
  group_template: "group",
  identity_template: "identity",
  secretary_template: "secretary",
  skill: "skill",
  mcp: "mcp",
};

function check(condition, message) {
  if (!condition) throw new Error(message);
}
const record = value => value && typeof value === "object" && !Array.isArray(value);
const nonEmpty = value => typeof value === "string" && !!value.trim();
const id = value => typeof value === "string" && resourceId.test(value) && !reservedId.test(value);
const stringList = value => Array.isArray(value) && value.every(e => typeof e === "string");

function inside(dir, file) {
  const rel = path.relative(dir, file);
  return rel && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function fileIn(dir, rel, field) {
  check(nonEmpty(rel) && !path.isAbsolute(rel), `${field} 必须指向包内文件`);
  const file = path.resolve(dir, rel);
  check(inside(dir, file) && fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()
    && inside(fs.realpathSync(dir), fs.realpathSync(file)), `${field} 指向的普通文件不存在或位于包外 (${rel})`);
  return file;
}

function recommendedTarget(compat, required) {
  check(compat === undefined || record(compat), "compat 必须是对象");
  const target = compat?.target_id;
  check(!Object.hasOwn(compat ?? {}, "ai_tool"), "compat.ai_tool 是旧 Harness 简称，请使用 compat.target_id");
  if (required || target !== undefined) {
    check(nonEmpty(target) && Object.hasOwn(targetSources, target), `compat.target_id 无适配器能力来源 (${target})`);
  }
  return target;
}

function json(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function references(dependencies) {
  return (kind, value) => {
    const category = dependencyCategories[kind];
    check(id(value), `${kind} 载荷引用必须是合法的原生本地 ID (${value})，完整市场 ID 请声明在 manifest.dependencies`);
    const full = `${category}/${value}`;
    check(dependencies[kind]?.includes(full), `未声明 ${kind} 依赖 ${full}`);
  };
}

function tools(value, requireRef) {
  if (value === undefined) return;
  check(Array.isArray(value), "tools 必须是数组");
  for (const tool of value) {
    check(record(tool) && ["skill", "mcp"].includes(tool.kind), "tools 只支持已声明的 Skill 或 MCP");
    check(tool.version === undefined || typeof tool.version === "string", "tools.version 必须是字符串");
    requireRef(tool.kind === "skill" ? "skills" : "mcps", tool.id);
  }
}

function validAvatar(avatar) {
  if (typeof avatar !== "string") return false;
  if (/^avatar:\/\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\.(?:png|jpg|jpeg|webp)$/.test(avatar) && !avatar.includes("..")) {
    return true;
  }
  if (avatar.startsWith("https://") && avatar.length <= 2048) {
    try {
      const url = new URL(avatar);
      if (url.protocol === "https:" && !url.username && !url.password) return true;
    } catch {}
  }
  const prefix = /^data:image\/(?:png|jpeg|webp);base64,/.exec(avatar)?.[0];
  const maxBytes = 64 * 1024;
  if (!prefix || avatar.length - prefix.length > Math.ceil(maxBytes / 3) * 4) return false;
  const encoded = avatar.slice(prefix.length);
  const bytes = Buffer.from(encoded, "base64");
  return bytes.length > 0 && bytes.length <= maxBytes && bytes.toString("base64") === encoded;
}

function checkTemplateLabels(entry, doc) {
  for (const key of ["categories", "tags"]) {
    const values = doc[key];
    check(values === undefined || stringList(values) && (key !== "categories" || values.length <= 16)
      && values.every(value => value.trim().length > 0 && [...value.trim()].length <= 40 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)),
    `${entry}.${key} 必须为有效的单行标签列表`);
  }
}

function identity(doc, target, manifest, requireRef) {
  check(doc.harness === target, "identity.harness 必须与 compat.target_id 一致");
  checkTemplateLabels("identity", doc);
  for (const key of ["model", "reasoningEffort", "systemPrompt"]) {
    check(doc[key] === undefined || typeof doc[key] === "string", `identity.${key} 必须是字符串`);
  }
  check(doc.avatar === undefined || validAvatar(doc.avatar), "identity.avatar 必须是安全的 avatar:// URI、无凭据 HTTPS URL 或 ≤ 64KB 栅格 data URL");
  check(doc.gateway === undefined || id(doc.gateway), "identity.gateway 必须是原生网关 ID");
  check(doc.login === undefined || ["identity", "harness"].includes(doc.login), "identity.login 无效");
  if (manifest.model_tier_binding) {
    requireRef("provider_presets", manifest.model_tier_binding.recommended_config);
    check(id(doc.gateway), "绑定模型档位的身份需要默认网关 ID");
  }
  tools(doc.tools, requireRef);
}

function group(doc, requireRef) {
  check(typeof doc.updatedAt === "string" && Number.isFinite(Date.parse(doc.updatedAt))
    && typeof doc.rules === "string", "group 需要 updatedAt 和 rules");
  check(Array.isArray(doc.members) && doc.members.length > 0, "group.members 必须为非空数组");
  const members = new Map();
  for (const member of doc.members) {
    check(record(member) && id(member.id) && !["user", "system", "secretary"].includes(member.id)
      && nonEmpty(member.name) && typeof member.role === "string"
      && (member.disabled === undefined || typeof member.disabled === "boolean")
      && (member.instructions === undefined || typeof member.instructions === "string"), "group.members 成员无效");
    check(!members.has(member.id), `成员 ID 重复 (${member.id})`);
    check((member.identity !== undefined) !== (member.harness !== undefined), `成员 ${member.id} 需要 identity 或 harness`);
    if (member.identity !== undefined) requireRef("identity_templates", member.identity);
    else recommendedTarget({ target_id: member.harness }, true);
    tools(member.tools, requireRef);
    members.set(member.id, member);
  }
  check(members.has(doc.leadMemberId) && members.get(doc.leadMemberId).disabled !== true,
    "group.leadMemberId 必须指向启用的成员");
  tools(doc.sharedTools, requireRef);
  if (doc.patrol !== undefined) {
    const patrol = doc.patrol;
    check(record(patrol) && (patrol.enabled === undefined || typeof patrol.enabled === "boolean")
      && (patrol.memberId === undefined || (members.has(patrol.memberId) && members.get(patrol.memberId).disabled !== true))
      && (patrol.intervalMinutes === undefined || (Number.isInteger(patrol.intervalMinutes)
        && patrol.intervalMinutes >= 1 && patrol.intervalMinutes <= 60)), "group.patrol 无效");
  }
}

function httpUrl(value) {
  if (!nonEmpty(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
}

function bindings(value, mcpId, field) {
  if (value === undefined) return;
  check(record(value), `mcp.${field} 必须是对象`);
  for (const [key, binding] of Object.entries(value)) {
    const reference = record(binding) && binding.$secret === `mcp/${mcpId}/${key}`;
    const sensitive = /^(?:authorization|x-api-key|proxy-authorization)$|(?:^|[_-])(?:api[_-]?key|token|password|secret)$/i.test(key);
    check(key && !/[\x00\r\n/=]/.test(key) && (reference || (!sensitive && typeof binding === "string")),
      `mcp.${field}.${key} 必须为有效值，敏感字段须使用 $secret`);
  }
}

function mcp(doc, slug) {
  check(!Object.hasOwn(doc, "mcpServers"), "mcp 必须使用 Shiko 原生格式，旧 mcpServers 包装不适用");
  check(doc.targetId === undefined || id(doc.targetId), "mcp.targetId 必须是原生 ID");
  if (doc.type === "stdio") {
    check(nonEmpty(doc.command) && (doc.args === undefined || stringList(doc.args))
      && (doc.cwd === undefined || nonEmpty(doc.cwd)) && doc.url === undefined && doc.headers === undefined,
    "mcp stdio 需要 command 和有效的 args/cwd");
    bindings(doc.env, slug, "env");
  } else {
    check(["http", "sse"].includes(doc.type) && httpUrl(doc.url)
      && doc.command === undefined && doc.args === undefined && doc.env === undefined && doc.cwd === undefined,
    "mcp HTTP/SSE 需要有效的 url 和 transport");
    bindings(doc.headers, slug, "headers");
  }
}

function preset(doc) {
  if (doc.tiers === undefined) {
    const { supportedProtocols, defaultUpstreamUrl, defaultAuthMode, capabilities } = doc;
    check(Array.isArray(supportedProtocols) && supportedProtocols.length
      && supportedProtocols.every(p => protocols.has(p)) && doc.protocol === undefined
      && (defaultUpstreamUrl === undefined || httpUrl(defaultUpstreamUrl))
      && ["api-key", "none", "subscription"].includes(defaultAuthMode)
      && record(capabilities) && Object.values(capabilities).every(v => typeof v === "boolean"),
    "preset 需要有效的供应商协议、认证方式和能力");
    return;
  }
  check(Array.isArray(doc.tiers) && doc.tiers.length > 0, "preset.tiers 必须为非空数组");
  const ids = new Set(), names = new Set();
  for (const tier of doc.tiers) {
    check(record(tier) && id(tier.id) && nonEmpty(tier.name) && !ids.has(tier.id) && !names.has(tier.name)
      && tier.entryKind === "group" && tier.strategy === "priority" && protocols.has(tier.protocol)
      && Array.isArray(tier.routes) && tier.routes.length > 0, "preset 档位必须是有效的优先模型组");
    const providers = new Set();
    for (const route of tier.routes) {
      check(record(route) && id(route.provider) && !providers.has(route.provider) && nonEmpty(route.model),
        `preset 档位 ${tier.name} 路线必须声明不重复的供应商与模型`);
      providers.add(route.provider);
    }
    ids.add(tier.id);
    names.add(tier.name);
  }
  check(names.has(doc.default_tier), "preset.default_tier 必须引用已有档位");
}

function skill(dir, file) {
  check(path.basename(file) === "SKILL.md", "skill 入口必须为 SKILL.md");
  const markdown = fs.readFileSync(file, "utf8");
  const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  check(front, "SKILL.md 缺少 frontmatter");
  for (const field of ["name", "description"]) {
    const lines = front[1].split(/\r?\n/);
    const at = lines.findIndex(line => line.startsWith(field + ":"));
    let value = at < 0 ? "" : lines[at].slice(field.length + 1).replace(/\s+#.*$/, "").trim();
    if (/^[>|][-+]?$/.test(value)) {
      value = "";
      for (const line of lines.slice(at + 1)) {
        if (line && !/^\s/.test(line)) break;
        value += line.trim();
      }
    } else if (/^(["']).*\1$/.test(value)) {
      value = value.slice(1, -1);
    }
    check(field === "name" ? id(value) : nonEmpty(value), `SKILL.md 缺少有效的 frontmatter.${field}`);
  }
  for (const match of markdown.slice(front[0].length).matchAll(/\!?(?:\[[^\]\r\n]*\])\(\s*(?:<([^>]+)>|([^\s)]+))/g)) {
    const href = match[1] ?? match[2];
    if (/^(?:#|[a-z][a-z0-9+.-]*:)/i.test(href)) continue;
    const rel = decodeURIComponent(href.split(/[?#]/, 1)[0]);
    fileIn(dir, path.relative(dir, path.resolve(path.dirname(file), rel)), "SKILL.md 附件 " + rel);
  }
}

function plugin(type, slug, version, archive, files) {
  check(archive.endsWith(".tar.gz") && files.signature && files.publisher_key,
    "插件需要 .tar.gz 载荷、signature 和 publisher_key 入口");
  const { pluginId, version: signedVersion, target, sha256: digest, signature } = json(files.signature);
  const expectedPluginId = (type === "channel" ? "shiko.channel-" : "vortex.adapter.") + slug;
  check(pluginId === expectedPluginId && validVersion(signedVersion) && signedVersion === version && nonEmpty(target)
    && sha256(fs.readFileSync(archive)) === digest && nonEmpty(signature), "插件签名元数据或摘要不匹配");
  const statement = { pluginId, version: signedVersion, target, sha256: digest };
  const pem = fs.readFileSync(files.publisher_key, "utf8").trim();
  check(/^-----BEGIN PUBLIC KEY-----\r?\n[\w+/=\r\n]+\r?\n-----END PUBLIC KEY-----$/.test(pem), "publisher_key 必须为公开的 SPKI PEM");
  const key = createPublicKey(pem);
  check(key.asymmetricKeyType === "ed25519" && verify(null, Buffer.from(JSON.stringify(statement)), key, Buffer.from(signature, "base64")),
    "插件 Ed25519 签名无效");
  const tar = args => execFileSync("tar", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const entries = tar(["-tf", archive]).split(/\r?\n/).filter(Boolean);
  check(entries.every(entry => entry.replace(/^\.\/|\/$/g, "").split("/").every(part =>
    part && part !== "." && part !== ".." && !/[\\:\x00-\x1f]/.test(part))), "插件归档包含非法路径");
  check(tar(["-tvf", archive]).split(/\r?\n/).filter(Boolean).every(line => line[0] === "-" || line[0] === "d"),
    "插件归档只允许普通文件和目录");
  const manifest = entries.find(entry => entry.replace(/^\.\//, "") === "plugin.json");
  check(manifest, "插件归档缺少 plugin.json");
  const doc = JSON.parse(tar(["-xOf", archive, "--", manifest]));
  const capability = type === "channel" ? "channel.provider" : "harness.adapter";
  const kind = type === "channel" ? "capability" : "harness-adapter";
  check(doc.id === pluginId && doc.version === signedVersion && doc.kind === kind && doc.manifestVersion === 1 && doc.protocolMajor === 1
    && doc.capabilities?.some(c => c.name === capability) && nonEmpty(doc.entry?.module)
    && entries.some(entry => entry.replace(/^\.\//, "") === doc.entry.module.replace(/^\.\//, "")),
  "插件归档缺少匹配的类型、能力或可执行入口");
}

const templateFields = {
  identity: ["harness", "systemPrompt"],
  group: ["updatedAt", "leadMemberId", "rules", "members"],
  secretary: ["identity", "bio", "soul", "memory"],
  preset: ["supportedProtocols", "defaultUpstreamUrl", "defaultAuthMode", "capabilities"],
};
const providerCapabilities = ["listModels", "queryQuota", "classifyError"];

function publicPresetUrl(value) {
  if (!httpUrl(value) || !/^https?:\/\//i.test(value) || /[?#\\\s]/u.test(value)) return false;
  try {
    const pathname = path.posix.normalize(decodeURIComponent(new URL(value).pathname));
    return !/^\/(?:Users\/|home\/|private\/|tmp\/|Volumes\/|var\/folders\/|[a-z]:[\\/])/i.test(pathname);
  } catch { return false; }
}

function legacyPreserved(obj, priorObj, key) {
  return record(priorObj) && Object.hasOwn(priorObj, key) && isDeepStrictEqual(obj[key], priorObj[key]);
}

function onlyPublicOrPreserved(obj, priorObj, allowed) {
  const keys = new Set([
    ...Object.keys(obj),
    ...(record(priorObj) ? Object.keys(priorObj) : []),
  ]);
  for (const key of keys) {
    if (allowed.includes(key)) continue;
    if (!Object.hasOwn(obj, key) || !legacyPreserved(obj, priorObj, key)) return false;
  }
  return true;
}

function publicTemplate(entry, doc, priorDoc) {
  checkTemplateLabels(entry, doc);
  const allowed = ["specVersion", "id", "name", "description", "categories", "tags", ...templateFields[entry]];
  check(onlyPublicOrPreserved(doc, priorDoc, allowed), `${entry} 包含本机配置或未声明字段`);
  if (entry === "group") {
    const priorMembers = new Map(
      Array.isArray(priorDoc?.members)
        ? priorDoc.members.filter(m => record(m) && typeof m.id === "string").map(m => [m.id, m])
        : [],
    );
    check(Array.isArray(doc.members) && doc.members.every(member => {
      if (!record(member)) return false;
      const priorMember = priorMembers.get(member.id);
      if (typeof member.identity !== "string" && !legacyPreserved(member, priorMember, "harness")) return false;
      return onlyPublicOrPreserved(member, priorMember, ["id", "name", "role", "identity"]);
    }), "group.members 只能声明公开角色与锁定身份");
  }
  if (entry === "preset") {
    const legacyTiered = doc.tiers !== undefined
      && legacyPreserved(doc, priorDoc, "tiers")
      && legacyPreserved(doc, priorDoc, "default_tier");
    if (!legacyTiered || doc.capabilities !== undefined || priorDoc?.capabilities !== undefined) {
      const priorCaps = record(priorDoc?.capabilities) ? priorDoc.capabilities : undefined;
      check(
        record(doc.capabilities) && onlyPublicOrPreserved(doc.capabilities, priorCaps, providerCapabilities),
        "preset.capabilities 包含未知能力",
      );
    }
    if (doc.defaultUpstreamUrl !== undefined && !legacyPreserved(doc, priorDoc, "defaultUpstreamUrl")) {
      check(publicPresetUrl(doc.defaultUpstreamUrl), "preset.defaultUpstreamUrl 必须是无凭据、查询或片段的公开 HTTP(S) 地址");
    }
  }
}

export function validatePayload({ slug, absDir, expected }, manifest, priorDoc = null) {
  const target = recommendedTarget(manifest.compat, expected.type === "identity_template");
  const entry = entryByType[expected.type];
  check(record(manifest.entrypoints) && Object.hasOwn(manifest.entrypoints, entry), `缺少 entrypoints.${entry}`);
  const files = Object.fromEntries(Object.entries(manifest.entrypoints)
    .map(([name, rel]) => [name, fileIn(absDir, rel, "entrypoints." + name)]));
  const file = files[entry];
  if (entry === "skill") return skill(manifest.entrypoints.skill === "payload/SKILL.md" ? path.dirname(file) : absDir, file);
  if (entry === "plugin") return plugin(expected.type, slug, manifest.version, file, files);
  const doc = json(file);
  check(record(doc), `${entry} 必须是对象`);
  if (entry === "mcp" && Object.hasOwn(doc, "mcpServers")) return mcp(doc, slug);
  check(/^1(?:\.\d+){0,2}$/.test(doc.specVersion) && typeof doc.specVersion === "string"
    && (doc.id === undefined || doc.id === slug) && nonEmpty(doc.name),
  `${entry} 需要有效的 specVersion、id 和 name`);
  if (doc.description !== undefined) check(nonEmpty(doc.description), `${entry}.description 无效`);
  if (doc.tags !== undefined) check(stringList(doc.tags), `${entry}.tags 必须是字符串数组`);
  if (manifest.owner_github !== "official" && Object.hasOwn(templateFields, entry)) {
    if (doc.categories !== undefined) check(stringList(doc.categories), `${entry}.categories 必须是字符串数组`);
    publicTemplate(entry, doc, priorDoc);
  }
  const requireRef = references(manifest.dependencies ?? {});
  switch (entry) {
    case "identity": return identity(doc, target, manifest, requireRef);
    case "group": return group(doc, requireRef);
    case "secretary":
      requireRef("identity_templates", doc.identity);
      check(["bio", "soul", "memory"].every(key => typeof doc[key] === "string"), "secretary 需要 bio、soul 和 memory");
      return;
    case "preset": return preset(doc);
    case "mcp": return mcp(doc, slug);
  }
}
