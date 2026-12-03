# AI集市广场 · Agora of AI (`shiko-ai/agora-of-ai`)

Shiko 生态独立开源社区市场仓库，与官方内置资源仓（`market-of-ai`）及底座运行时（`vortex-of-ai`）分离。

- **本仓库负责**：社区开源配置与扩展资源的本体托管、不可变版本历史、PR 规范与防密钥校验、审核治理、自动生成根目录索引 `manifest.json` 与 `owners.json`。
- **目录分类与 Shiko 组织保持完全对齐**。

## 目录结构

```text
.
├── taxonomy.json           # 官方分类标签（officialCategories）与开源协议白名单
├── manifest.json           # 【自动生成，禁止手改】不可变版本与全量资源索引
├── owners.json             # 【自动生成，禁止手改】资源创建者 Owner 映射
├── channels/               # 外部聊天渠道
├── harness-adapters/       # Harness 适配器
├── provider-presets/       # 模型网关供应商预设（严禁包含 API Key）
├── group-templates/        # 项目组模板
├── identity-templates/     # AI 身份模板
├── secretary-templates/    # 秘书模板
├── skills/                 # Skill 装备
└── mcps/                   # MCP 服务
```

## 审核人（Reviewers）

当前仓库仅配置以下 **2 位审核管理员**（见 `.github/CODEOWNERS` 与默认 `MARKET_ADMINS`）：

- `@Xiao-Lu-Liu`
- `@liuxiaolu-working`

## 提交流程（PR 规则）

1. Fork 本仓库，在对应分类目录下新建 `<slug>/`，至少包含 `manifest.json` 与 `readme.md`；
2. 严禁手工修改根目录 `manifest.json` 和 `owners.json`，严禁包含任何 API Key / Token / 私钥；
3. 可执行装备（`skills`、`mcps`、`channels`、`harness-adapters`）须在 `manifest.json` 中声明 `permissions`；
4. 提交 PR 后将自动运行 `market/pr-validate` 校验：
   - **新增资源**：校验通过 + 审核管理员（`@Xiao-Lu-Liu` 或 `@liuxiaolu-working`，且不能是 PR 提交人本人）批准后方可合入，合入后你的 GitHub 账号自动登记为唯一 `owner`；
   - **修改已有社区资源**：校验通过 + **原创建者（Owner）与一名独立审核管理员双方共同 Approve** 才可合入（Owner 本人提交即视为本人确认）；
   - **修改官方资源（`owner_github: official`）或仓库规则**：需另一位审核管理员批准（两人互审）。
5. 内容投稿与仓库规则维护（`.github/`、`scripts/`）须分开提 PR；审批仅对当前 PR 的 HEAD 生效，可在 PR 评论 `/market-recheck` 触发重查。
6. 合入 `main` 后，流水线自动校验并重建不可变索引 `manifest.json` 与 `owners.json`（如配置了 Webhook 则通知下游刷新）。

## 资源版本、依赖与回退

- 每个资源独立使用 [SemVer 2.0](https://semver.org/lang/zh-CN/) 版本号（省略 `v` 前缀与 `+build` 元数据），新版本必须高于该资源历史最高版本。
- 已发布版本的内容哈希、路径、文件模式与 `dependency_lock` 不可覆盖；下架后历史版本仍保留在 `releases` 中以供溯源。
- 如需回退到已发布旧版，在同一个 PR 中将该资源目录恢复至旧版原样，并在根目录 `rollbacks.json` 声明 `from_version`、`to_version` 与 `reason`。

## 已审发行的下载映射

平台可将 `MARKET_PUBLIC_DELIVERY_SOURCE` 指向已合并提交中的 [release-assets.json](release-assets.json)。这份清单把版本和发行提交绑定到实际下载文件及其 SHA-256。目录包含多文件 Skill 时，先把 GitHub 的不可变 Release 回执保存到 `RECEIPTS_JSON` 指向的文件，把回下载的原名 ZIP 放到 `ASSET_DIR` 指向的目录。用同一检出生成并复验完整映射。

```sh
node scripts/release-assets.mjs --snapshot manifest.json --scope github_release \
  --receipts "$RECEIPTS_JSON" --verified-assets-dir "$ASSET_DIR" --out release-assets.json
node scripts/release-assets.mjs --verify --in release-assets.json \
  --receipts "$RECEIPTS_JSON" --assets-dir "$ASSET_DIR"
```

发行器按固定 Git 树核对 ZIP 内各文件的路径、Unix 模式与原始字节，再核对回执中的资产 ID、大小和 SHA-256。仅含单文件下载的目录可省略回执和 ZIP 目录参数。部署时从同一已审快照读取目录和映射。

## 多文件 Skill 的发行 ZIP

发行人员可在 `main` 上运行 **Prepare reviewed Skill ZIP**，或从发行工作流调用它。输入根索引中的资源 ID、版本和完整发行提交。工作流读取该提交的 Git tree 和 blob，打包单个多文件 Skill，复验文件名、模式和内容摘要。交接产物保留一天，内含按原名保存的 ZIP 和 `local_dry_run` 构建清单。单文件 Skill 直接按发行提交取原件。 [只读打包工作流](.github/workflows/prepare-skill-zip.yml)

正式发布时，将内层 ZIP 附到指向该发行提交的草稿 Release，核对后发布。从目标仓读取不可变状态、Release ID、资产 ID、名称、字节数和 SHA-256，并回下载已发布资产到同一已核 ZIP 目录；随后使用 `--scope github_release --receipts <回执文件> --verified-assets-dir <回下载目录>` 生成映射，并用 `--verify --receipts <回执文件> --assets-dir <回下载目录>` 复验，使登记与回下载校验跨 Node/zlib 环境始终绑定同一份已核 ZIP。工作流返回的 `artifact_id` 仅用于领取 Actions 的临时交接件。 [发行器](scripts/release-assets.mjs) · [GitHub 不可变 Release](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases)

## 本地校验与测试

零外部依赖，直接使用 Node.js >= 20 运行：

```bash
node scripts/validate.mjs --all
node scripts/build-manifest.mjs
node --test scripts/*.test.mjs
```

各包的 `entrypoints` 声明可安装的载荷。身份、组、秘书、模型预设、MCP 和 Skill 分别使用
`identity`、`group`、`secretary`、`preset`、`mcp`、`skill`。插件使用 `plugin`、
`signature` 和 `publisher_key`，对应 Shiko 发布归档、签名 JSON 与 Ed25519 公钥。插件发布
身份由原审核规则和 Shiko 安装时的信任校验确认。身份采用 `compat.target_id` 声明推荐的
Harness 目标。新增目标在 [目标登记表](scripts/harness-targets.json) 留下适配器能力来源。

根索引在每个新发行版的 `releases` 条目中记录 `source`。升级和下架后，历史条目仍保留各自的官方或社区来源。

Shiko 多仓工作区可按 [M1 采用与验收](scripts/m1/README.md) 复跑本地验证。
