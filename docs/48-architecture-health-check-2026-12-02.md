# 48 · 架构体检报告（2026-12-02）：按评测事故暴露的病根做全仓扫描

> **目的**：D-216/D-217 只处理了两起具体事故；本报告按这两起的**病根类型**（死代码替代模型、僵硬规则压常识、验收假绿、归因混层、权威漂移）对全仓做一次体检，找出“同类还会在哪爆”。
> **方法**：只读扫描 + 量化（文件行数、指令密度、门禁可跳过性、策略重复度），不凭印象；每条发现给文件/行号或计数。**不是**逐行业务审计，是架构风险清单。
> **结论**：同类病灶不止两处，至少 12 处；其中 3 处 P0 与本次事故同源。

---

## 0. 一句话结论

这个项目的“智能”不在代码里，但**判断性的东西被大量写进了代码**：14 个 src 子目录约 **12.7 万行 TS**，其中 tools 4.16 万、http 2.91 万、domain 1.16 万；45 个工具文件里最大的 4 个 **3.5–3.9k 行**。规则、话术、模板、判分、归因、审批分散在这些大文件里，没有统一策略层，所以**修一个地方不会自动修一类**——这正是“阳奉阴违”的架构土壤。

---

## 1. 发现清单（按严重度）

### P0-1｜模型替代型死代码不止 `job-draft`（同类高风险文件 5 个）

- `src/domain/job-draft.ts` **2,456 行**（Issue #158 的 2600 行说法的实测值），纯正则 + 写死模板。
- 同量级“业务判断塞代码”候选：
  - `src/tools/interview-schedule.ts` 3,939 行
  - `src/tools/decision-record.ts` 3,489 行
  - `src/tools/business-read.ts` 3,467 行
  - `src/tools/screening-evaluate.ts` 2,698 行
  - `src/domain/stage-advance.ts` 2,445 行
  - `src/domain/tenant-config.ts` 2,214 行
- **风险**：这些文件同时承载 schema、DB、策略、中文话术、渲染；规则改动不可审计，模型只能“照念”。**同类事故只是还没被触发。**

### P0-2｜“过度指令”主要不在 `SKILL.md`，而在超大 TS 文件里

- 5 个 `SKILL.md` 分别只有 **33/34/35/35/42 行**——Issue #158“全线瘦身 SKILL.md”只覆盖小头。
- 真正的指令密度在代码：含“必须/不得/禁止/逐条/逐维/话术”等字样次数：
  - `decision-record.ts` **54**、`scorecard-submit.ts` **38**、`screening-evaluate.ts` **30**、`job-draft.ts` **20**、`application-intake.ts` **17**、`transcript-import.ts` **19**。
- **风险**：提示词与校验规则混在 2–4k 行 TS 里，无法版本化、无法单独评审；改一句话要动工具代码，且容易把“建议”写成“强制”。

### P0-3｜同一语义（provenance/归因）在 3 层各写一遍

- converter 侧：`screening.identity_merge_eligible` / `identity_manual_review`（REAL_13 输出 `provenance=ocr`）。
- TS 侧：`application-intake.ts` 的 `AUTO_MERGE_PROVENANCE='native_text'`、`decideIdentity()`、`observeIdentity()`。
- 规则侧：D-67（OCR 不得自动归并）与 D-98（整页 OCR 恢复）叠加。
- **实证**：REAL_13 文本型 PDF 被 4 个坏字形触发整页 OCR → provenance=ocr → S6 判不可归因。**同一事实在两层得到相反结论**。
- **风险**：任何 provenance 语义变更都要改两处且没有 contract test 锁住，下一次还会“字段 present 但归因 blocked”。

### P0-4｜唯一的质量判分器是 3 个正则函数，且没有单测

- `test/eval/run-fullchain-2027-aipm.mjs`：`evaluateLocalResumeVerdict` 内 13 条正则（禁词、UUID、notMissing、verdict、noFalseReject…）；`evaluateS6PkResponse` 4 条正则。
- 全仓测试中对这三个判分函数的引用**只在这个 runner 自己文件里**（无独立单测、无金标准负例）。
- **实证**：Live Run 02/03/04 的误挂全部来自这里（禁“证据”、禁 prompt 自带的 UUID、把“严禁判 REJECT”当 REJECT）。
- **风险**：评测结论不可信 → 所有“通过率”都可能反着来。

### P1-5｜质量门可以合法跳过（false-green 的制度口子）

- `.github/workflows/ci.yml`：`corpus-acceptance` 仅在 `vars.CORPUS_AVAILABLE == 'true'` 时运行（第 79–90 行）；本地实测该 job 长期 `skipped`。
- 同一文件：L3 judge 未配置模型时 `SKIPPED`（第 ~303 行）；Tier1 corpus 未 READY 时“contract smoke only, NOT quality evidence”（第 ~306 行）。
- **风险**：仓库可以“CI 全绿”而真实语料/质量判分一次没跑；与 D-216 的“13/13 代表板块”同构。

### P1-6｜人类审批闸门策略分散，无统一拦截器

- `src/tools/**` 45 个文件中，出现 `approval` 的有 12 个，次数 161/130/63/50/49/47/41/37/36/25/22/21；逻辑各写各的。
- 没有中心化 `requireApproval(tool, action)` 装饰器/中间件；新增写工具靠自觉。
- **风险**：漏一个 = 不可逆动作无人类确认；测试里的 `approval: allowed-once` 桩也容易把“有审批”测成默认通过。

### P1-7｜模型/环境是隐式依赖，不是启动门

- `dsh/profile/recruitment/cordis.patch.yml` 仍把 `model: hy4-flash-free` / `model_route: opencode-go-openai/hy4-flash-free` 写死（第 16/259 行）；该模型已被 OpenCode Go 下架（D-215 实测 400）。
- 评测/子代理模型路由没有启动就绪检查；L3 judge 因此“合法跳过”。
- `work/d5/e2e-live/scripts/start-host.ps1` 第 30/67–68 行把三个允许根写死为 `d5-synthetic`（D-212 已踩）。
- **风险**：换机器/换套餐/换采集根就“看起来绿、实际没跑”。

### P1-8｜权威源漂移（台账/文档/脚本）

- 并行窗口写出两条 D-216、`${issueNum}` 占位符未展开（已改 D-217 修复）。
- `AGENTS.md` 基线/最新 D 号长期滞后（本轮修到 `D-217`/`main@6c4fe7b`）；`project.json` head 落后。
- `docs/25`/`docs/40`/`docs/41` 仍是旧数字，靠“已知陈旧”列表提醒。
- **风险**：下一位接手人按错数字开工；同一事故出现两套记录。

### P2-9｜超大文件的可审计性

- 全仓 TS 约 **126,623 行**；最大 4 个工具 3,489–3,939 行；`http/` 2.9 万行。
- `runtime-budget.mjs` 只管运行时预算，不管“单文件策略密度”。
- **风险**：规则藏在 4k 行里，评审只能看 diff，看不到“系统里到底有多少条硬规则”。

### P2-10｜测试数量大，但质量门偏机检

- 3000+ 测试与 15 步；但真实语料门槛依赖环境变量（`RECRUITMENT_CORPUS_ROOT`），CI 默认不跑；判分器无单测。
- **风险**：“全量绿”与“业务对”之间没有自动联系（docs/23 历史教训重现）。

### P2-11｜单一通过率混层

- Live Run 报告只给一个 `passRate`，runner/判分器/标注/Agent/解析五类问题混在一起；归因靠事后手工拆。
- **风险**：同一个 61.5% 可以被解释成五种故事，决策会错。

### P2-12｜BLOCKED 不是门，是注释

- `docs/18` 3 处 `⛔`、`docs/44` 2 处 BLOCKED；代码/文档里“未接线/未配置”没有机器门把它们变成“验收不通过”。
- **风险**：D-216 的“模型兜底 BLOCKED 但板块通过”会以别的形式复发。

---

## 2. 病根归纳（与 D-216/D-217 同源）

1. **双脑竞争**：模型 + 确定性脚手架；脚手架长到 12.7 万行，开始替模型做判断。
2. **策略无家**：话术/规则/模板/判分散落在超大 TS 与单个 runner 里，没有声明式策略层。
3. **门禁可选项**：真实语料、L3、Tier1、corpus acceptance 都能“合法跳过”，绿不代表跑过。
4. **语义多写**：provenance/归因/审批/状态各层各写一遍，没有 contract 锁。
5. **流程漂移**：台账/基线/环境/并行窗口无自动对账。

---

## 3. 整改路线（与 Issue #158 合并执行）

**Phase 0（止血，1–2 天）**
- 列“判断点清单”：把 `src/**` 里所有替模型做判断的硬规则标出来（先覆盖 P0 的 5 个文件 + 判分器 + 归因）；
- 给 REAL_13（文本型+坏字形）、REAL_17/18（图片型）、REAL_19/20（非简历）加回归测试/验收样例；
- 判分器加金标准单测（正确拒绝话术、prompt 自带 UUID、无申请措辞必须 PASS）。

**Phase 1（结构，3–5 天）**
- 拆 `job-draft` 死模板：模型起草 + `validateDimensions` 落库校验，保留人类审批；
- 建声明式 `policy/`（prompt 片段、禁令、话术）从 TS 里抽出，工具只做手脚；
- 抽 `provenance` / `approval` 两个中心模块 + contract test；
- 大文件拆分（策略/IO/渲染），设单文件行数/规则数棘轮。

**Phase 2（验收，2–3 天）**
- 解析板块输入矩阵验收（文字/图文/扫描/DOCX/RTF/加密/损坏/非简历）+ 兜底真实跑；
- 质量门强制：corpus acceptance 与 L3 不再默认跳过，跳过需显式 waiver；
- 报告改“分层归因 schema”；台账/基线加 CI 对账（唯一 D 号、无占位符、head 一致）。

---

## 4. 体检方法与复现

- 行数：`Get-ChildItem src -Recurse -Include *.ts | Get-Content | Measure-Object -Line` 按目录汇总；
- 指令密度：`Select-String -Pattern '你必须|不得|禁止|话术|逐条|逐维|严格执行|只能|务必'` 按文件计数；
- 判分器：直接读 `test/eval/run-fullchain-2027-aipm.mjs:50-85`；
- 门禁跳过：`.github/workflows/ci.yml` 第 79–90、300–310 行；
- 审批分布：`Select-String -Pattern 'approval'` 按文件计数；
- 环境：`dsh/profile/recruitment/cordis.patch.yml:16/259`、`work/d5/e2e-live/scripts/start-host.ps1:30/67-68`。

## 5. 局限

- 本报告是**架构风险扫描**，不是业务正确性审计；P0-1 的 5 个候选文件需要逐个读才知道哪些真替模型做判断。
- 未覆盖 DB 约束/索引、前端交互、连接器真实凭据、部署。
- 计数是“指令密度”代理指标，不等于“全部都有害”；但 2–4k 行文件里的规则都需要被看见。
