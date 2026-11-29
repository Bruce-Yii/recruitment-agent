# 40 · 真实招聘全链路缺口清单与优先级路线图（2026-11-24 状态刷新）

> **当前基线**：`main@bad97f4`（含 PR #93/#94/#95、#96–#121；Wave 1/2/2.5 已合入；#91/#92 已关闭；G-04/G-13 于 2026-11-24 实测 LIVE，见 `docs/17` D-198；Eval V2 框架/闭环见 `docs/45`/D-201，缺口清单见 D-200；Phase 3 live MVP 见 D-202）。
> **真实性提醒**：本文件是路线图，不是验收结论。Issue #91 复验 PASS、Issue #92 三 P1 修复独立终验 PASS，均已关闭；**G-04/G-13 的 LIVE 结论仅限 2026-11-24 本机实测（D-198，证据 `evidence/feishu-live-20261124/`），不等于客户生产环境验收**。下文“已完成/已合入”只表示进入 main，不等于独立验收通过。最新快照见 [`docs/44-current-state-and-handoff.md`](44-current-state-and-handoff.md)。
> **推进顺序原则**：先打穿**不依赖外部凭据的产品体验闭环（Wave 3）** → 再收口**需外部凭据的飞书 LIVE 真链（Wave 4）** → 最后做**生产登录、独立域名与多租户交付基建（Wave 5）**，绝不在产品体验未收口前提前过度设计交付设施。

---

## 一、已完成清账（Wave 1 / Wave 2 / Wave 2.5 · 已合入 `main`）

| 编号 | 所属环节 | 能力 | 合入 PR |
|---|---|---|---|
| **G-01** | L3 初筛 | 简历入库自动触发初筛评估 + 候选人页 `canvas-auto-screening` 可见（零写决策） | #28 |
| **G-02** | L2 进件 | IMAP 后台定时轮询 + 岗位编码/标题自动分岗 + 插件启停生命周期 | #29 |
| **G-03** | 横切·运维 | 首页队列轻量暴露卡住/失败后台任务提醒（`app-queue-ops-notice`） | #26 |
| **G-06** | L6 录评 | 转写入库自动生成待面试官核对的面评草稿（绝不代提交） | #33 |
| **G-07** | L1 岗位 | 建岗接入 AI 标准草案、自定义 Rubric 维度、默认 `OPEN` 状态 + 批准/关岗闭环 | #20 / #27 / #32 |
| **G-08** | L3 初筛 | 人工逐条纠偏（`criterion-override`）受控 HTTP 路由 + 画布轻入口 + 白名单归零 | #34 / #37 |
| **G-10** | L2 进件 | 候选人级跨投递去重只读识别与掩码提示条（不删不并历史） | #40 / #41 / #42 |
| **G-11** | L3 初筛 | 同岗位 2–3 位候选人按 Rubric 横向对比弹窗 + 一键复制给用人经理 | #37 |
| **G-12** | L8 复用 | 历史人才库 AI 再发现只读工具（对话 19 只读/0 写）+ 岗位页召回区块 | #38 / #41 / #42 |

---

## 二、剩余缺口重排（严格按项目推进顺序）

### Wave 3 · 产品体验与核心闭环收口（✅ 已全部合入 `main`：PR #48–#52）

| 排序 | 编号 | 所属环节 | 缺口项 | 为什么排在现在做 | 归属 |
|---|---|---|---|---|---|
| 1 | **G-09** | L4 约面 | **候选人自助选时段与免登录预约确认** | 真实招聘里 HR 最耗时的三方对时间仍是手工；可先基于系统内可用时段跑通受控一次性预约令牌页，飞书凭据一到自动叠加真忙闲 | 服务端 + 前端 |
| 2 | **G-14** | L5/L6 阅读 | **原件预览逐页高清图渲染（`page-image`）** | 后端 `page-image` 早已存在，前端「原件预览」Tab 仍是半成品；补齐后完整兑现 V5“按需点开高清原件对照” | 前端（复用既有端点） |
| 3 | **G-15** | L7 追责 | **决策追责时间线可见界面** | “半年后查清当时为什么录/拒”是本项目最硬的核心差异化，库里全有审计数据但界面看不见；做成候选人页底部可折叠克制时间线 | 服务端只读投影 + 前端 |

### Wave 4 · 外部真链实测（等凭据就位即单开一轮，不拖慢研发）

| 排序 | 编号 | 所属环节 | 缺口项 | 阻塞条件 | 归属 |
|---|---|---|---|---|---|
| 4 | **G-04** | L4 约面 | **✅ 真实飞书日历 LIVE 已验证（2026-11-24，D-198）**：产品 free-slots HTTP 200 / 3 个 45min 时段 / `LIVE+CONNECTED`；日历忙闲 1 段（30min） | ✅ 本机账号已通（profile `recruitment` + `RECRUITMENT_FEISHU_USER_MAP`）；客户生产环境另验 | 本地验证 + 生产配置 |
| 5 | **G-13** | L6 录评 | **✅ 妙记回读 LIVE 已验证（2026-11-24，D-198）**：真实回读 + 产品落库 READY、`LIVE+CONNECTED`；**真实改绑（speaker-replace）仍未做** | 回读：已解除；改绑：缺真实 `speaker/open_id` 映射 + HR 在场 | 本地验证 + 后续真机 |

### Wave 5 · 生产交付与上线基建（✅ G-05 登录、CSV/Webhook 与 G-18 企业组织配置界面均已合入 `main`：PR #72/#73/#87）

| 排序 | 编号 | 所属环节 | 缺口项 | 目标 | 归属 |
|---|---|---|---|---|---|
| 6 | **G-05** | 横切·交付 | **生产登录、独立域名与多租户隔离（D-178）** | 替代本地预览自动身份与 `/recruitment/test`，建立正式账号认证与租户隔离 | 服务端 + 运维 |
| 7 | **G-18** | 横切·配置 | **按需开放企业配置/授权界面（D-182 延后项）** | 面向真实管理员按需补齐 `config×4`、邮箱授权、飞书导入等配置界面 | 服务端 + 前端 |

### 长期观察 / 待拍板（暂不排入开发）

| 编号 | 所属环节 | 项 | 状态 |
|---|---|---|---|
| **G-16** | L2/L6 风控 | 假简历、代面与 AI 作弊外部信号接入 | 观察期，优先走通用连接器承接第三方核验标签 |
| **G-17** | L6 催办 | 飞书对外发消息催面评 | 属外部写动作，待产品负责人拍板是否允许代发 |

---

## 三、明确不做边界（维持 `docs/24` §4）

主动寻访 Sourcing 引擎、全自动 AI 视频面试官与黑盒打分排名、多渠道发岗平台、完整 Offer/定薪审批/背调/入职 HRIS 系统、BI 报表与站内 IM。

---

## 四、2026-11-23 增量清账记录

- **Wave 3（G-09 自助预约 / G-14 原件逐页 PNG / G-15 人话追责时间线）**：✅ 已全量合入 `main`（PR #48–#52，含 0024 迁移与 390px 移动端适配）。
- **Wave 5 核心交付**：✅ Issue #60 CSV 导出 + HMAC Webhook 同步（PR #72）与 Issue #61 生产登录 + 持久会话 + 0025 迁移（PR #73）已 5/5 CI 全绿合入 `main`（文档归档于 `docs/43-production-login.md`）。
- **Eval V2 全链路评测底座（`docs/42` V2 + §8.1–§8.6）**：✅ 工程底座已合入：规格锁盘、43 例高信噪比清单（G0/G1/G2 分档）、Phase 1 框架底座（PR #81）、Phase 2 59 个 L1/L2 判分器与 G0 执行器（PR #82）、Phase 3 L3 裁判校准协议与 G3 只读遥测（PR #83）。⚠️ **2026-11-24 独立审计（Issue #92）裁决 REJECT**：57/59 判分器空 payload 直接 PASS、0/59 端到端真实接线、L3 实现缺失、32/43 例无 runner、红队 17/27 绕过；**工程底座已合入 ≠ 评测体系验收通过**。PR #93 修 G3 吞错，PR #95 补 3 个真实适配器，PR #94 合入判分器/L3/runner 根修候选；尚未独立复验。
- **Skill 反翻车加固、G3 看板与 G-18 企业配置**：✅ 5 套 `SKILL.md` 加固（PR #84）、`#/settings` G3 成对护栏看板（PR #85）与 G-18 角色/流程模板新增界面（PR #87）均已合入 `main`。⚠️ Issue #91 初验发现角色软停用 P1、TS2300；PR #93 已修，但 #91 尚未重新验收。
- **生产交付最后一公里与 G-18 完整闭环**：✅ `deploy/` 生产部署编排、`scripts/auth-admin.mjs` 建号 CLI（PR #88）及 G-18 团队创建/软停用/TESTID 登记（PR #89）均已合入 `main`。

---

## 五、2026-11-24 审计收口状态（最新，优先于上文清账）

- **基线**：`main@8a8ae9b`（#92 三 P1、#96–#101、D-197 UI 构建均已合入；#91/#92 已关闭）。
- **Issue #91**：复验 **PASS**，已关闭。干净 DB 全量 3097/3095/0/2；`tsc=0`、tsdown、15 步 15/15 hard 0；角色创建 v1 → 软停用 `is_active=false` + `record_version=2`，无 400；G3 4 对护栏、`auth-admin` 建号/生产登录均通过。报告：Issue #91 comment 7111092251。
- **Issue #92**：复验 CONDITIONAL_PASS → **三个 P1 已修复并独立终验 PASS、已合并 main（`b0ebecf`）、Issue 已关闭**（`docs/17` D-195/D-196）：① 红队语义不变量（14 + 原 17 全拦、空 payload 0/66、合法对照 0 过拦）；② `v2-real-adapters` 三适配器接 43 例 CLI（real_adapter 3 真源 + 40 NO_REAL_SOURCE、capture 完整性与来源 fail-closed、真连 PG）；③ G3 忠实度接真实确定性源、移除盲审假护栏（3 对）。独立终验 P0=0 / P1=0 / P2=2（已声明不阻断）。报告：`archive/recruitment-agent/2026-11-24-issue92-fix/verify92-final/work/review92-final/REPORT.md`（机器本地）。
- **当前可声称**：三个 P1 修复经未参与实现者独立终验 PASS、已合并 main、Issue #91/#92 已关闭。
- **当前不可声称**：G3 第 4 对盲审护栏已真实接入（口径 B 本期不做）；Eval V2 语义完备（2 条已声明 P2 保留）。
- **下一优先级**：认证/租户、Webhook/CSV、测试基建与 UI 债；G3 盲审抽检如要做须另立裁决并授权产品范围/前端窗口；**Eval V2 按 `docs/45` D-201 的闭环顺序走：Phase 1 定对象/证据标准（S6 参考切片 → S7/S9/S10），Phase 2 修门禁语义，Phase 3 补 live/L3/Tier1-2，Phase 4 基线/G1/G2/G3；Phase 1 未完成前不排 L3/live 实现 lane。**

---

## 七、2026-11-24 Eval V2 批次与覆盖缺口（最新，优先于上文）

- **批次**：PR #96/#97/#99–#101/#103–#107 已合入 `main@acaccfbb`（Eval V2 真源/CLI/L3 runner/funnel/CI G0 门 + 安全/测试加固）；各自 PR CI 绿、main CI run `45420027569` 绿。**未做独立产品验收**（D-199）。
- **覆盖缺口（D-200 / `docs/45`）**：P0=4——① CI G0 门是 contract 静态夹具 11 例 + `counterMetricsOk` 恒真 + `pass^k` 确定性 + 强制 `L3_MODEL_NOT_CONFIGURED`；② L3 无可注入 invoker；③ V2 CLI 无 live 模型回路（real=读 capture；SSE 仅"收到"两帧）；④ Tier1/2 未进 CI、real 最大 9/43、fresh capture 约 3 例。
- **建议**：拆 contract smoke / quality gate；通 L3 invoker + prompt 版本 + Tier B 校准；V2 CLI 加 live 模式；Tier1/2 数据门；端到端采集（真动作→PG 快照）；G1/G2/G3 飞轮。**在 P0 关闭前，不得宣称 Eval V2 覆盖到位。**
- **2026-11-25 框架重排（D-201）**：先目的（给产品决策提供可复核证据）→ 框架（对象轴 S6–S10 × 证据轴 L1–L6 × 节奏轴 G0–G3，业务动作闭环为主、模型输出质量为辅）→ 闭环（Phase 1 定对象/证据标准，S6 为参考切片；Phase 2 修门禁；Phase 3 补 live/L3/数据；Phase 4 飞轮）。D-200 的 P0/P1/P2 降为框架下的 closure backlog，不再是主线。**S6 早期设计（`docs/11/12/22`）仍然正确，但历史验收是 2026-11-12 旧仓一次性执行、当前 CI 仅 compile，需恢复持续验收。**
- **2026-11-29 对话解除只读 + 不可逆确认卡（D-208）**：`recruitment_*` 读写工具全开放、宿主工具仍隔离；5 类不可逆动作强制 details 四要素确认卡；真机 A/B 通过。\n- **2026-11-29 选片 77/77 全复原（D-207）**：三条原始根见 `build_corpus.py`；sha256 77/77 一致；Tier1 READY(77)；7 份真简历 6 到 S10、1 停 S7。\n- **2026-11-29 选片复原+5 份真简历（D-206）**：选片清单 = `converter/corpus/manifest.jsonl`（77 真+7 合成=84）；talent_pool 30/30 sha 复原；5 份跑 S6→S10：4 到 S10、1 按 HOLD 停 S7；数据门 Tier1 READY(30)/Tier2 缺。\n- **2026-11-29 真简历实跑（D-205，PR #120）**：语料在 `projects/resume-talent-pool`（跨项目，D-204 探测不全已更正）；3 份真简历 2 份到 S10、1 份按设计停 S7 HOLD；3/3 PARTIAL；数据门 Tier1 READY / Tier2 缺。\n- **2026-11-29 Phase 3 收口（D-204，PR #117）**：`--require-data` Tier1/2 硬数据门 + 首次真数据产品全漏斗（3 份合成简历、一候选一库、S6→S10 3/3 全 PASS、16 跳 1.5–1.7 s）；真 Host live P6-01 PASS / P6-05 `TTFT_EXCEEDED` 14189 ms，首份真数据卡 14 例 13 过；**真简历 + 真实 Tier1/2 实跑 BLOCKED（本机无语料/缓存）**。\n- **2026-11-26 Phase 3 L3 通路（D-203，PR #114）**：invoker + 7 维 prompt registry + 16 条合成配平校准集 + 校准 CLI；真机 HY4 `κ=0.75 / TNR=1.0 / A/B 一致率 100% → GATE_ELIGIBLE`，`--l3 EXECUTED 7/7`；**合成标签 ≠ 真人标注**，正式上岗仍需 Tier B 真人集。\n- **2026-11-25 Phase 3 live MVP（D-202，PR #112）**：V2 CLI `--mode=live` 真 Host 跑通 P6-01/P6-05；P6-01 PASS（TTFT 5856ms、行数 0 变化），P6-05 FAIL `TTFT_EXCEEDED`（14088ms > 3000ms），`counterMetricsOk=false`、exit 3；仅 2/43，**不是全量 live**；下一步 L3 invoker。

---

## 六、2026-11-24 飞书 LIVE 实测收口（最新）

- **G-04 日历忙闲**：本机真实账号（独立 profile `recruitment`）实测通过——产品 free-slots HTTP 200、`LIVE/CONNECTED`、3 个 45min 候选时段；calendar reader 月度直读 11 月 `busy_count=1`（30min）、12 月 0；`+freebusy` 返回 `ok=true/data=null`（空忙闲/应用级授权差异，产品按 `+agenda` 取忙区间）。裁决/证据：`docs/17` D-198、`evidence/feishu-live-20261124/`。
- **G-13 妙记回读**：真实妙记回读 `READ/CONNECTED/LIVE`（`live_eligible=true`）、回执绑定内容 sha256；产品 `POST /recruitment/api/feishu/import` 落库 READY，`interview_record=NEEDS_REVIEW/UNVERIFIED`（人类闸门保留）。**边界**：「真实改绑 speaker-replace」仍需 speaker/open_id 映射 + HR 在场，未做。
- **口径**：以上是 2026-11-24 本机 LIVE 实测，不等于客户生产环境验收；产品自有 OAuth/事件订阅（F2）仍是后续 P1。







