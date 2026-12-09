# Changelog

## [2.3.2] - 2026-12-09

### Fixed
- **适配新版 `PLANNER_RESPONSE.error` 与 `ERROR_MESSAGE` 内容安全过滤拦截并闭环熔断防空转**：
  - 升级 `plugin/scripts/hook-retry.mjs` 的安全拦截检测（`detectSafetyBlock`），在保留旧版正文尾标识别的同时，精准识别新版 Gemini 4 与 Claude 5.5 写入 `rec.error` 及 `ERROR_MESSAGE` 的 `blocked by content safety filters` 拦截，并修复 `isZeroOutputBlock` 对 `output_tokens === 0` 漏判的问题。
  - 新增 `hasExhaustedHostSafetyRetries` 判定：当宿主内置 `Retries remaining: 3 -> 2 -> 1` 已全部耗尽且持续零输出被拦时，直接落账 `context_locked` 熔断而不盲目返回 `decision: "continue"` 浪费配额，由下轮 `PreInvocation` 零配额弹出熔断接续卡；对产出有效前半段正文后遭遇 `error` 中段拦截的场景仍走分级落盘保护，工具报错（`GENERIC`）与未纳管普通会话保持零介入；同步新增 Ring 3 故障回放夹具 `R09`（`09-safety-error-and-host-retries.replay.json`）。
- **修复 `scripts/offload-miner.mjs` 在高子代理占比下的采样失真与工作台口径误差**：
  - `scanRecentTranscripts` 升级为主会话与子代理分层配额采样（`100` 主会话 + `60` 子代理，且必采状态库活跃会话）与头尾双窗口（`32 KB` 头 + `128 KB` 尾）读取，彻底解决子代理淹没 25 条采样窗与大文件漏检头部 `/note-offload` 的问题，并拆分统计 `safetyErrorSteps`、`safetyErrorRecovered` 与 `safetyErrorTerminal`。
  - `scanNoteRoot` 将 `largeFiles` 口径收敛为仅统计未归档活跃目录（归档目录大文件单列为 `archivedLargeFiles`），补充 `staleActive7d` 统计与滞留归档提案，并按受管/快出口与最大耗时分级汇报 `slow_operations`。
- **补齐 `agysum.mjs` 新版中段安全拦截标注**：在 `formatStepContent` 中对非空正文且 `error` 为安全过滤拦截的步骤自动追加 `[安全拦截]` 标记，避免中段截断步骤在摘要中混同为正常完整回复。

### Improved
- **Hook 热路径只读快出口与 `slow_hook` 阶段埋点**：
  - `plugin/lib/state.mjs` 的 `loadState` 改为先直接 `readFileSync` 解析，仅在 `ENOENT` 时回退 `ensureDataDir` 建目录与迁移探测，消除普通回合每次 6~7 次冗余同步磁盘调用。
  - `hook-notice.mjs` 增加无触发关键词预筛跳过正则与摘要计算；`hook-retry.mjs` 在普通未入账非拦截回合跳过 `housekeeping()`；两者均拆分 `stdinMs` 与 `execMs` 并将 `phase`（`fast_exit` / `managed`）写入 `slow_hook.detail`，同时对未入账快出口采用 `250ms` 阈值（`SLOW_FAST_EXIT_THRESHOLD_MS`）降低系统高负载抖动噪声。
- **无 `status.md` 工作台摘要优雅回退**：`plugin/lib/workspace.mjs` 的 `readStatusSummary` 在缺少 `status.md` 时自动回退提取最新非 `task.md` 的 Markdown 文件标题（如 `[handover-to-9th.md] ...`），并同步接入 `plugin/sidecars/board/main.mjs` 与 `agynote status`，改善总控交接及专题审计目录的可读性。

## [2.3.1] - 2026-12-02

### Improved
- **短回复免建碎文件**：更新 `hook-notice.mjs` 落盘规则与 `SKILL.md`，仅当本轮产生实质调研结论、代码改动、命令产物或阶段进展时才新建递增 `turn-N.md` 并更新 `status.md`；简短确认、追问澄清直接 1~3 行对话作答，避免生成数百字节的 `turn-N.md` 碎文件。
- **`agysum.mjs` 修复真实轨迹参数解包并适配 `agy-fast` 批量编辑**：自动解包 Antigravity 真实 `transcript.jsonl` 中二次 JSON 编码的 `tool_calls.arguments` 字符串（修复此前修改文件路径误带双引号并拼接当前目录的老问题），修改文件清单与 `--tools` 摘要新增支持 `mcp_agy-fast_fast_apply_edits` / `apply_edits`（含 `call_mcp_tool` 封装、`dryRun` 跳过及压缩轨迹截断兜底）；精准识别 Gemini 拦截后缀防止长文提及误报，并将空正文的模型 `error`（含内容安全拒答）清晰展示为 `[错误: ...]` 并单独统计 `safetyErrors`。

### Fixed
- **`hook-notice.mjs` / `hook-retry.mjs` 回退边界与性能小修**：`Stop` 自动升级静默绑定会话为落盘态时补录 `offload_step = curStep`，同时修复 `hook-notice.mjs` 回退到“早于落盘步数但晚于静默绑定步数”区间时误删有效 `note_dir` 的边界漏洞；`hook-retry.mjs` 复用已加载的 `cfg` 传给 `applySanitizeIfEnabled`，消除锁内重复读盘。
- **修正 `plugin.json` 快捷提示词**：移除默认未软链的裸命令 `agysum` 字样，避免点击快捷提示词直接触发 `command not found`。
- **路径表面检测正则兼容正反斜杠**：`paths.mjs` 与 `conflicts.mjs` 统一匹配 `/` 与 `\` 分隔符。

## [2.3.0] - 2026-12-01

### Added
- **工作台批量逻辑归档（CLI + Sidecar）与目录体积统计**：
  - `plugin/lib/archive.mjs` 新增 `parseOlderThanDays` 与 `archiveWorkspacesBatch`，支持按最后更新时间阈值、前缀过滤与 `--dry-run` 预演批量归档（默认无损逻辑归档不断历史 `file://` 链接，自动跳过近期仍有活跃绑定的工作台）。
  - `plugin/scripts/agynote.mjs` 支持 `agynote archive --older-than <Nd> [--prefix <pfx>] [--dry-run] [--move] [--json]`。
  - Sidecar 后端新增 `POST /api/workspace/archive-batch`、工作台 `totalBytes` 与 `staleWorkspaceCount7d`/`staleWorkspaceBytes7d` 统计；前端卡片新增体积展示（`>= 5 MB` 醒目标签）及「逻辑归档 >7 天」两步点击确认条（严禁原生弹窗）。
- **未绑定工作台轻量状态推断与智能摘要提取**：`plugin/lib/workspace.mjs` 升级 `readStatusSummary`（自动跳过 `Mode`/`Work Directory` 等配置元信息行并识别 `# Status:` 标题与裸 `DONE` 首行），新增 `inferWorkspaceStatus` 为 Swarm/子代理自建工作台自动标注 `DONE`/`WIP`/`PENDING`/`BLOCKED`，同步接入 `agynote status` 与 Sidecar 看板。
- **新增 Ring 3 故障回放夹具 `R08`**（`08-midstream-block-and-subagent.replay.json`）及配套单元测试。

### Fixed
- **修复长前缀中段 Gemini 过滤拦截漏判**：`plugin/scripts/hook-retry.mjs` 用 `isGeminiFilterBlocked` 替代 `body.length <= 600` 粗判断，精准识别任意长度正文后追加官方拦截后缀的场景，同时杜绝正常回复中提及 `blocked by Gemini` 时的误触发。
- **支持 `invoke_subagent` 子代理 `[Message]` 落盘派单续跑**：当轨迹无 `USER_INPUT` 时，`hook-retry.mjs` 从非 Hook 自注入的 `[Message]` 派单内容提取显式 `/note-offload` 或命名工作台目录，普通无落盘需求的子代理继续保持零介入。
- **修复 `scripts/offload-miner.mjs` 三处遥测口径失真**：过滤已过 7 天 TTL 的旧状态条目、`large_workspace_scale` 提案改按未归档活跃目录数判定、脚本抽样改用精确 `PLANNER_RESPONSE` 拦截后缀并拆分统计 `claudeSafetyBlocks`。

### Changed
- **升级 GitHub Actions 至 Node 24 兼容主版本**：`.github/workflows/ci.yml` 与 `.github/workflows/release.yml` 升级至 `actions/checkout@v7`、`actions/setup-node@v7` 与 `softprops/action-gh-release@v3`，消除 Node 20 运行时弃用告警。

## [2.2.3] - 2026-11-27

### Fixed
- **修复消息撤回与中后段步数回退（`rewind_reset`）误清落盘态问题**：
  - 修复 `plugin/scripts/hook-notice.mjs` 在中后段发生 `initialNumSteps <= prevStep` 时整条删除 `state[conv]`，导致后续过滤受限回合无法自动续跑或重复注入 `[落盘模式]` 规则（`8dc44514` 与 `3c394ded` 实况故障）。
  - 修复 `plugin/scripts/hook-retry.mjs` 非受限快速路径 `rewound ? {}` 误清空持久字段的问题。
  - 引入启用步数边界追踪（`offload_step` / `rule_inject_step` / `bind_step`）：仅当步数回退至启用步数或更早之前才彻底重置落盘态，中后段回退仅清理重试与熔断计数并保留落盘开关及防重注状态；同步新增 Ring 3 回放夹具 `R07`（`07-rewind-preserves-offload.replay.json`）及单元测试。

## [2.2.2] - 2026-11-25

### Fixed
- **全面兼容新版双阶段 `Orchestrator`（`Neon`/`Carbon` + `Hydrogen`）**：
  - 修复 `hook-retry.mjs` 的 `isPlanMode`：精准识别 `exit_plan_mode` / `enter_plan_mode` 工具调用与 `[plan review] Plan mode is on:`，并在双阶段会话出现新一轮 `USER_INPUT` 时自动复位为 Plan Mode（不再跨 `lastUserIdx` 继承上一轮 `Plan mode is off:`，同时保持普通单模型 `Neon` 走正常阶梯续跑不误判）。
  - 修复 `hook-notice.mjs` 的 `isOrchestratorSession`：兼容新版轨迹中模型字段不再含 `orchestrator`/`worker` 字样的情形，通过 `Plan mode is off:` / `Plan mode is on:` / `[plan review]` 与 `exit_plan_mode`/`enter_plan_mode` 工具调用识别双阶段会话，同时尊重后续切回单模型的 `<USER_SETTINGS_CHANGE>`。
- **修复 `control-tower` 总控换届接班 Step-0 静默误绑**：`plugin/lib/conflicts.mjs` 新增 `isControlTowerHandoverPrompt` 与台账存在性联合守卫，在工作区确有 `SESSION-REGISTRY.md` 且接任首轮指令显式携带总控换届语义时豁免静默绑定，防止前任交接文档路径被误绑进状态账本（显式 `/note-offload` 仍正常弹出零配额确认卡）。
- **修复 GitHub Actions CI 与 Release `L3 UI` 冒烟偶发竞态**：`scripts/offload-ui-smoke.mjs` 在 `finally` 及超时失败分支等待 `chrome` 与 `sidecar` 子进程彻底退出后再清理临时沙箱目录，补充 `--disable-crash-reporter` 等无头稳定参数并将冷启动超时提升至 `25s`；`tests/helpers/sandbox.mjs` 为 `rmSync` 增加重试退避，消除 `ENOTEMPTY` 与残留进程问题。

### Changed
- **Hook 热路径性能剪枝（消除普通回合 `slow_hook` 警告）**：
  - `hook-notice.mjs` 提前处理 `/compact` 与未跟踪普通会话快出口：未含 `/note-offload`、退出开关及命名工作台路径且未入账会话直接零锁返回 `{}`，跳过全局配置读取与跨目录总控台账哈希扫描。
  - `hook-retry.mjs` 新增 `16 KB` 尾部单行快探针：未命中过滤受限标记且未入账会话直接跳过 `256 KB` 全窗 JSON 解析、配置加载与台账扫描。
- **补充 `enter_plan_mode` 回退交接规范**：更新 `OFFLOAD_RULE` 与 `SKILL.md`，要求执行阶段在调用 `enter_plan_mode` 回退规划复核前先将阶段进展写入 `turn-N.md` 与 `status.md`；补充 Ring 3 回放夹具 `R06`（`06-new-orchestrator-plan-mode.replay.json`）及对应单元测试。

## [2.2.1] - 2026-11-24

### Added
- **无锁 30 分钟节流 Hook 存活心跳（`heartbeat.json`）**：在 `plugin/lib/logger.mjs` 新增 `touchHookHeartbeat` 与 `readHookHeartbeat`，由 `SessionStart` / `PreInvocation` / `Stop` 钩子按文件 `mtimeMs` 每 30 分钟最多原子刷新一次，在不污染 `hook-invocations.log` 与 `offload-flight.jsonl` 的前提下，让 `npm run doctor`、`agynote.mjs doctor` 与 Sidecar 监控栏直观确认宿主正在持续正常拉起钩子。

## [2.2.0] - 2026-11-24

### Added
- **全量可编辑配置中心与一键恢复默认**：扩展 `<PLUGIN_DATA>/config.json`（及 Sidecar 设置面板与 `agynote.mjs config`）支持在线编辑 `orchestratorConfirm`（`once` 默认 / `per_session` / `off`）、`maxRetry`（`1..5`）、`retryWindowMin`（`1..120`）、`zeroOutLimit`（`1..5`）、`longAnswerTokens`（`200..8000`）、`bigContextTokens`（`20000..1000000`）、`sanitizeEnabled` 与 `aliasEnabled`，并新增 `/api/config/reset` 与 `agynote config --reset` 一键恢复内置默认。
- **百级工作台增量缓存与逻辑/物理归档**：
  - 新增 `plugin/lib/archive.mjs`（`<PLUGIN_DATA>/archived.json`），默认采用**逻辑归档**（不移动磁盘目录，保证旧会话 `file://` 与 `SESSION-REGISTRY.md` 链接零断裂），Sidecar 列表与 `agynote status` 默认隐藏归档项并支持「已归档」筛选与一键恢复；`agynote archive <ws> --move` 支持可选物理移入 `~/agy-notes/_archive/`，`unarchive` 统一恢复。
  - Sidecar `/api/snapshot` 引入基于目录与 `task.md`/`status.md` 签名（`mtimeMs:size`）的内存增量缓存，避免 100+ 工作台下每 3 秒重复扫描未变更目录。
- **单工作台多会话历史关联**：Sidecar 工作台详情页与 `agynote show` 完整展示关联至同一工作台的所有历史会话（按最近活跃排序，支持一键切换/复制）。
- **CLI 工具全面增强**：
  - `agysum.mjs` 新增 `512 KB` 倍增尾部分块快读、默认修改文件清单页脚（最多 15 个唯一路径）、`--tools`、`--search <kw>` 与 `--json`；
  - `agynote.mjs` 新增 `reset <convPrefix>`、`archive <ws> [--move]`、`unarchive <ws>`、`status [all] [--archived] [--dead] [--filter <kw>] [--json]` 与完整 `config` 参数。

### Changed
- **`Orchestrator` 默认首启一次性确认（`once`）**：首次在 `Orchestrator` 启用落盘并确认后全局持久化 `orchestratorConfirmedOnce=true`，后续新会话不再重复打断（`per_session` 下回复「永久确认」亦可一键切回 `once`）；`control-tower` 现役总控确认继续坚持严格会话级保护。
- **插件版本感知的规则自动刷新**：`hook-notice.mjs` 将 `rule_version` 升级为 `<plugin.json version>#<RULE_REV>`，未来每次版本升级都会自动为存量活跃落盘会话平滑刷新一次规则。

## [2.1.0] - 2026-11-24

### Added
- **五环自进化工程基座**：
  - Ring 1：新增零依赖脱敏轮转黑匣子飞行记录仪 `plugin/lib/logger.mjs`（`<PLUGIN_DATA>/logs/offload-flight.jsonl`，2 MB x 3 轮转，自动脱敏主目录、私有网段与凭据），并在 Sidecar 监控页接入黑匣子飞行诊断抽屉与一键清空；
  - Ring 2：新增只读遥测矿机 `scripts/offload-miner.mjs`（`npm run mine`）；
  - Ring 3：新增 5 份脱敏真实故障回放夹具 `tests/replays/*.replay.json` 与回放器 `scripts/offload-replay.mjs`（`npm run replay`）；
  - Ring 4：抽离 Sidecar 纯前端逻辑 `plugin/sidecars/board/ui-logic.mjs` 与 L1 单测 `tests/ui-logic.test.mjs`，新增零依赖无头 Chrome CDP 真浏览器 Aux Pane 冒烟测试 `scripts/offload-ui-smoke.mjs`（`npm run test:ui`）与 L4 技能提示词行为契约评测 `scripts/offload-skill-eval.mjs`（`npm run test:eval`）；
  - Ring 5：新增实装前快照与秒级回滚工具 `scripts/offload-release.mjs`（`<PLUGIN_DATA>/releases/` 保留最近 3 份）及运行态体检探针 `scripts/offload-doctor.mjs`（`npm run doctor`）。
- **架构蓝图与多平台发布流水线**：新增 `docs/ARCHITECTURE-ROADMAP.md`、GitHub Actions `ubuntu-latest` + `macos-latest` CI 矩阵及 `v*` Release Tag 自动构建发布流水线 `.github/workflows/release.yml`。

### Changed
- **Sidecar UI 交互与视觉升级**：新增任务勾选进度统计、工作台状态筛选与排序、Markdown 表格与 Diff 富渲染、未保存防丢稿守卫、编辑态外部文件变更检测、可折叠设置抽屉与冲突条、`Cache-Control: no-store` 与资源版本戳防缓存。
- **Release ZIP 真压缩**：`scripts/build-release.mjs` 升级使用 Node 内置 `zlib.deflateRawSync` 压缩打包并增加无损解压单测校验。

### Fixed
- **修复独立普通文件误绑工作台**：`extractNoteDir` / `wsNameFromEntry` / `toAbsNoteDir` 新增 `isWorkspaceFileCandidate` 校验，拦截 `~/agy-notes/` 根目录下 `.md` 等独立文件与 `_archive` 目录被误绑为 `note_dir`。
- **消除高频噪声日志与冗余 `Stop` 触发**：`hook-retry.mjs` 早期跳过 `TERMINAL_CUSTOM_HOOK` 与 `INJECTED_RESPONSE`，`hook-notice.mjs` 与 `hook-retry.mjs` 不再在每轮 `skip_ct_controller` / `skip=unmanaged` / 正常回合刷屏写入 `hook-invocations.log` 与抢锁，并消除静默 `catch {}`。
- **加固文件锁超时可观测性**：`plugin/lib/lock.mjs` 新增 `onTimeout` 告警回调与 `strict` 严格抛错模式（`ELOCKTIMEOUT`），并在状态锁/日志锁超时时向黑匣子记录警告。

## [2.0.0] - 2026-11-22

### Changed
- **目录结构规范化**：工程开发文件与运行态插件包 `plugin/` 物理分离，`agy plugin validate ./plugin --strict` 零警告通过。
- **纯 Node.js ESM 零依赖共享内核**：彻底淘汰 Python + Bash + Node 三栈重复代码，收敛为 `plugin/lib/*.mjs` 统一内核（`paths` / `lock` / `config` / `sanitize` / `workspace` / `state` / `aliases` / `conflicts`），Hooks、CLI 与 Sidecar 共用排他文件锁，优先兼容官方 `PLUGIN_DATA` 多端隔离。
- **普通会话纯按需零污染与退出开关**：`SessionStart` 仅静默清理同会话残留状态，不再向日常会话注入全局约束；`Stop` 钩子收敛为仅服务已开启 `/note-offload` 或已绑定命名工作台的会话；支持 `/note-offload off`（及 `[退出落盘]`）同会话恢复常规详答。
- **`Orchestrator` 无损规划适配与首次确认**：首次在 `Orchestrator` 下显式启用 `/note-offload` 时由 `PreInvocation` 零配额弹卡确认并暂存原指令（回复「确认/继续」自动补发）；平时解除 `exit_plan_mode` 15 行纯路径限制以保留完整决策传递，仅在异常中断时才精简脱困；统一连续递增 `turn-N.md` 编号并修复跨轮 `Plan Mode` 识别。
- **`control-tower` 总控隔离与规则版本号升级（`RULE_REV`）**：精确对齐 `control-tower` 真实 `SESSION-REGISTRY.md` 与 `@plugin_data` 托管台账，现役总控会话单提子任务路径时不静默误绑、不进 `Stop` 托管（显式开启 `/note-offload` 时合并零配额确认）；新增 `RULE_REV=2` 自动为存量活跃落盘会话刷新新版无损规则。
- **熔断与防空转体验升级**：`/compact` 自动清除熔断计数；熔断卡片优先指向 `task.md` + `status.md` + 最新 `turn-N.md` 并区分原生「分支会话」与跨会话接力。
- **可选脱敏、冲突检测与 Sidecar 分片无拒读**：词表中性化与远端别名提示改为默认关闭的可选项（`agynote.mjs config` / Sidecar 开关 + `agynote.mjs doctor` 冲突扫描），保留常规工程术语；Sidecar 扩充支持 `.csv`/`.tsv`/`.yaml`/`.yml`/`.diff`/`.patch`，支持 `> 1 MB` 文件 `256 KB` 分片翻页预览（零 413 拒读）、`knownSig` 去重以及风险确认后解锁详稿在线编辑。
- **单包自包含 CLI 与数据目录统一**：CLI 迁入 `plugin/scripts/*.mjs`，通过 `SKILL.md` 相对路径与 `PLUGIN_ROOT` 调用，默认不再向 `~/.local/bin` 投放外部软链（保留 `--link-cli` 可选参数）；持久化数据自动平滑迁移旧版 `~/.local/share/agy-note-offload`。
- **跨端 `agysum` 寻址与工程化质量门禁**：支持跨三端 `brain/` 自动定位旧会话，引入 `sync-meta.mjs`、`check-privacy.mjs`、`build-release.mjs`、模块化 `node --test` 测试套件与 GitHub Actions CI。

## [1.0.1] - 2026-11-21

- 强化 `/note-offload` 独立词精准触发与静默工作台绑定、`AGY_NOTE_ROOT` 全局隔离、状态文件排他锁以及 Sidecar 接口鉴权与请求校验。
