#!/usr/bin/env node
/**
 * Trusted base-branch runner for Agora PR Market Validation CI.
 * Runs `validate.mjs` and `build-manifest.mjs --check` from the trusted `rules/`
 * checkout against untrusted `candidate/` data, classifies pass / awaiting-approval /
 * content-or-manifest failure, writes injection-safe GITHUB_OUTPUT fields and a
 * readable Job Summary, and leaves authoritative pass/fail status reporting to
 * the `report` job's single `market/pr-validate` Commit Status gate.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_STATUS_DESCRIPTION_LEN = 140;

const ADMIN_APPROVAL_PATTERNS = [
  /^需指定审核管理员 \([^)]+\) 审阅并批准当前 PR 提交$/,
  /^[^:\r\n]+: 需要独立管理员批准当前提交$/,
  /^[^:\r\n]+: 修改已有资源必须获得审核管理员的 Approve（Owner \+ Admin 双审）$/,
  /^[^:\r\n]+: 修改已有资源必须获得原创建者 @official 的 Approve$/,
];

const AUTHOR_APPROVAL_PATTERNS = [
  /^[^:\r\n]+: 需要作者提交、当前提交的作者批准或有效 author-attestation$/,
  /^[^:\r\n]+: 修改已有资源必须获得原创建者 @(?!official )[^ \r\n]+ 的 Approve$/,
];

export function sanitizeStatusDescription(text, maxLen = MAX_STATUS_DESCRIPTION_LEN) {
  const clean = String(text ?? "")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "Market validation failed";
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, Math.max(1, maxLen - 1)).trimEnd() + "…";
}

export function extractValidationErrors(output) {
  const lines = String(output ?? "").split(/\r?\n/);
  const bullets = [];
  for (const line of lines) {
    if (line.startsWith("  - ")) {
      const msg = line.slice(4).trim();
      if (msg) bullets.push(msg);
    }
  }
  if (bullets.length > 0) return bullets;
  return lines
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("✅") && !line.startsWith("❌ 校验失败"));
}

export function isAdminApprovalError(message) {
  const trimmed = String(message ?? "").trim();
  return ADMIN_APPROVAL_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function isAuthorApprovalError(message) {
  const trimmed = String(message ?? "").trim();
  return AUTHOR_APPROVAL_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function isApprovalOnlyError(message) {
  return isAdminApprovalError(message) || isAuthorApprovalError(message);
}

export function classifyValidationResult({
  validateExit,
  validateOutput = "",
  manifestExit,
  manifestOutput = "",
}) {
  if (validateExit === 0 && manifestExit === 0) {
    return {
      passed: true,
      failureKind: "none",
      statusDescription: "Market package and independent approvals verified",
      validateErrors: [],
      manifestErrors: [],
    };
  }

  const validateErrors = validateExit === 0 ? [] : extractValidationErrors(validateOutput);
  const manifestErrors =
    manifestExit === 0
      ? []
      : String(manifestOutput ?? "")
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);

  // Only classify as awaiting_approval when manifest check passed AND every single
  // validation error is strictly an approval gate requirement (zero content/rule errors).
  if (
    manifestExit === 0 &&
    validateExit !== 0 &&
    validateErrors.length > 0 &&
    validateErrors.every(isApprovalOnlyError)
  ) {
    const needsAuthor = validateErrors.some(isAuthorApprovalError);
    const needsAdmin = validateErrors.some(isAdminApprovalError);
    const statusDescription =
      needsAuthor && needsAdmin
        ? "Checks passed; awaiting author and independent admin approval"
        : needsAuthor
          ? "Checks passed; awaiting author approval"
          : "Checks passed; awaiting independent admin approval";
    return {
      passed: false,
      failureKind: "awaiting_approval",
      statusDescription,
      validateErrors,
      manifestErrors,
    };
  }

  const nonApprovalValidateErrors = validateErrors.filter((e) => !isApprovalOnlyError(e));
  if (nonApprovalValidateErrors.length > 0) {
    return {
      passed: false,
      failureKind: "validation_error",
      statusDescription: sanitizeStatusDescription("Validation failed: " + nonApprovalValidateErrors[0]),
      validateErrors,
      manifestErrors,
    };
  }

  if (manifestExit !== 0) {
    const first = manifestErrors[0] || `exit ${manifestExit}`;
    return {
      passed: false,
      failureKind: "manifest_error",
      statusDescription: sanitizeStatusDescription("Manifest check failed: " + first),
      validateErrors,
      manifestErrors,
    };
  }

  return {
    passed: false,
    failureKind: "validation_error",
    statusDescription: sanitizeStatusDescription("Validation failed: " + (validateErrors[0] || `exit ${validateExit}`)),
    validateErrors,
    manifestErrors,
  };
}

export function writeGithubOutputs(outputFile, fields) {
  if (!outputFile) return;
  const lines = [];
  for (const [key, rawValue] of Object.entries(fields)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw Error("非法 GITHUB_OUTPUT 键名: " + key);
    }
    const value = sanitizeStatusDescription(rawValue, 512);
    if (/[\r\n\x00]/.test(value)) {
      throw Error("GITHUB_OUTPUT 值包含非法换行或空字节: " + key);
    }
    lines.push(`${key}=${value}`);
  }
  fs.appendFileSync(outputFile, lines.join("\n") + "\n", "utf8");
}

function safeFence(content) {
  let fence = "````";
  while (content.includes(fence)) fence += "`";
  return fence;
}

export function formatStepSummary({
  classification,
  prAuthor = "",
  approvers = "",
  validateExit,
  validateOutput = "",
  manifestExit,
  manifestOutput = "",
}) {
  const badge = classification.passed
    ? "PASSED (`market/pr-validate` -> `success`)"
    : classification.failureKind === "awaiting_approval"
      ? "AWAITING INDEPENDENT APPROVAL (`market/pr-validate` -> `failure`)"
      : "FAILED (`market/pr-validate` -> `failure`)";

  const sections = [
    `### Agora PR Market Validation: ${badge}`,
    "",
    `- **Status description**: ${classification.statusDescription}`,
    `- **PR author**: \`${sanitizeStatusDescription(prAuthor || "(unknown)", 80)}\``,
    `- **Current head approvers**: \`${sanitizeStatusDescription(approvers || "(none)", 120)}\``,
    `- **\`validate.mjs\` exit**: \`${validateExit}\``,
    `- **\`build-manifest.mjs --check\` exit**: \`${manifestExit}\``,
    "",
  ];

  const vOut = String(validateOutput || "").trim();
  if (vOut) {
    const f = safeFence(vOut);
    sections.push("#### `validate.mjs` output", `${f}text`, vOut, f, "");
  }
  const mOut = String(manifestOutput || "").trim();
  if (mOut) {
    const f = safeFence(mOut);
    sections.push("#### `build-manifest.mjs --check` output", `${f}text`, mOut, f, "");
  }
  return sections.join("\n");
}

function parseCli(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) throw Error("未知位置参数: " + token);
    const key = token.slice(2);
    const val = argv[++i];
    if (val === undefined) throw Error(token + " 缺少参数值");
    opts[key] = val;
  }
  return opts;
}

export function runCiValidation(opts) {
  const rulesDir = path.resolve(opts["rules-dir"] || ".");
  const candidateDir = path.resolve(opts["candidate-dir"] || ".");
  const baseRef = opts["base-ref"];
  if (!baseRef) throw Error("缺少 --base-ref");

  const validateScript = path.join(rulesDir, "scripts", "validate.mjs");
  const buildManifestScript = path.join(rulesDir, "scripts", "build-manifest.mjs");
  const ownersFile = path.join(rulesDir, "owners.json");

  const validateArgs = [
    validateScript,
    "--root",
    candidateDir,
    "--owners-file",
    ownersFile,
    "--pr-files",
    opts["pr-files"] || "",
    "--pr-author",
    opts["pr-author"] || "",
    "--pr-author-id",
    opts["pr-author-id"] || "",
    "--approvers",
    opts["approvers"] || "",
    "--approver-ids",
    opts["approver-ids"] || "{}",
    "--admins",
    opts["admins"] || "",
    "--app-bots",
    opts["app-bots"] || "",
    "--author-attestation",
    opts["author-attestation"] || "",
  ];
  if (opts["upstream-fixtures"]) {
    validateArgs.push("--upstream-fixtures", opts["upstream-fixtures"]);
  }

  const valRes = spawnSync(process.execPath, validateArgs, { encoding: "utf8" });
  if (valRes.error || valRes.status === null) {
    throw Error("执行 validate.mjs 异常: " + (valRes.error?.message || `signal ${valRes.signal}`));
  }
  const validateOutput = [valRes.stdout, valRes.stderr].filter(Boolean).join("\n").trim();

  const buildRes = spawnSync(
    process.execPath,
    [buildManifestScript, "--repo", candidateDir, "--check", "--base-ref", baseRef],
    { encoding: "utf8" },
  );
  if (buildRes.error || buildRes.status === null) {
    throw Error("执行 build-manifest.mjs 异常: " + (buildRes.error?.message || `signal ${buildRes.signal}`));
  }
  const manifestOutput = [buildRes.stdout, buildRes.stderr].filter(Boolean).join("\n").trim();

  const classification = classifyValidationResult({
    validateExit: valRes.status,
    validateOutput,
    manifestExit: buildRes.status,
    manifestOutput,
  });

  const resultPayload = {
    validation_passed: classification.passed,
    failure_kind: classification.failureKind,
    status_description: classification.statusDescription,
  };
  if (opts["result-json"]) {
    fs.writeFileSync(opts["result-json"], JSON.stringify(resultPayload, null, 2) + "\n", "utf8");
  }

  writeGithubOutputs(opts["github-output"], {
    validation_passed: classification.passed ? "true" : "false",
    failure_kind: classification.failureKind,
    status_description: classification.statusDescription,
  });

  const summary = formatStepSummary({
    classification,
    prAuthor: opts["pr-author"],
    approvers: opts["approvers"],
    validateExit: valRes.status,
    validateOutput,
    manifestExit: buildRes.status,
    manifestOutput,
  });
  if (opts["summary-file"]) {
    fs.appendFileSync(opts["summary-file"], summary + "\n", "utf8");
  }

  if (validateOutput) console.log(validateOutput);
  if (manifestOutput) console.log(manifestOutput);
  console.log(JSON.stringify(resultPayload));

  return {
    validateExit: valRes.status,
    manifestExit: buildRes.status,
    classification,
  };
}

const ALLOWED_FAILURE_KINDS = new Set(["none", "awaiting_approval", "validation_error", "manifest_error", "infra_error"]);

// The container has exited before the host opens these two result files.
function readSandboxOutput(file, limit, truncate = false) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw Error("沙箱输出必须是普通文件");
    if (!truncate && stat.size > limit) throw Error("沙箱结果超过大小上限");
    const bytes = Buffer.alloc(Math.min(stat.size, limit));
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    return bytes.toString("utf8", 0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

export function emitHostOutputsFromResultJson({ resultJsonPath, summaryPath, githubOutputPath, stepSummaryPath }) {
  if (!resultJsonPath || !fs.existsSync(resultJsonPath)) {
    throw Error("沙箱未产出校验结果文件: " + resultJsonPath);
  }
  const raw = JSON.parse(readSandboxOutput(resultJsonPath, 16 * 1024));
  if (!raw || typeof raw !== "object" || typeof raw.validation_passed !== "boolean") {
    throw Error("沙箱结果缺少合法布尔字段 validation_passed");
  }
  if (!ALLOWED_FAILURE_KINDS.has(raw.failure_kind)) {
    throw Error("沙箱结果 failure_kind 非法: " + String(raw.failure_kind));
  }
  if (raw.validation_passed && raw.failure_kind !== "none") {
    throw Error("沙箱结果状态矛盾: validation_passed=true 时 failure_kind 必须为 none");
  }
  const description = sanitizeStatusDescription(raw.status_description || "Market validation finished");
  const summary = summaryPath && stepSummaryPath && fs.existsSync(summaryPath)
    ? readSandboxOutput(summaryPath, 128 * 1024, true) : undefined;
  writeGithubOutputs(githubOutputPath, {
    validation_passed: raw.validation_passed ? "true" : "false",
    failure_kind: raw.failure_kind,
    status_description: description,
  });
  if (summary !== undefined) {
    fs.appendFileSync(stepSummaryPath, summary + "\n", "utf8");
  }
  return {
    validation_passed: raw.validation_passed,
    failure_kind: raw.failure_kind,
    status_description: description,
  };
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
  try {
    if (process.argv.includes("--emit-host-outputs")) {
      const opts = parseCli(process.argv.slice(2).filter((a) => a !== "--emit-host-outputs"));
      const emitted = emitHostOutputsFromResultJson({
        resultJsonPath: opts["result-json"],
        summaryPath: opts["summary-file"],
        githubOutputPath: opts["github-output"],
        stepSummaryPath: opts["step-summary"],
      });
      console.log(JSON.stringify(emitted));
    } else {
      runCiValidation(parseCli(process.argv.slice(2)));
    }
  } catch (err) {
    console.error("✗ " + err.message);
    process.exit(1);
  }
}
