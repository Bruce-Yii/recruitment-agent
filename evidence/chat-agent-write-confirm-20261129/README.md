# 对话 Agent 解除只读 + 不可逆操作详尽确认卡（2026-11-29）

> 裁决：`docs/17` **D-208**。基线：`main@40abebe` 起的分支 `feat/chat-agent-full-tools`。
> 本目录是**真机**核查材料：真 Host（49349、HY4）+ 真 PG17（`ra_chat_tools_demo`，0001→0025 + `bootstrap-demo`）+ 无头 Chrome CDP 9228 / 1440×900。

## 一、改了什么（产品行为）

1. **解除对话只读**：`src/http/agent-turn.ts` 不再按"只读 allow-list"收敛工具面，改为**开放全部 `recruitment_*` 工具（读 + 写）**；宿主通用工具（shell/file/web…）仍不可见（不在 allow 全集内），拿不到注册表/限制不可用则拒绝创建 Agent（fail-closed）。
2. **写身份不绕过**：agent 的 `sessionId` = 本 HTTP 的 `x-dsh-session`（`sid`），写工具仍走各自 `resolveWriteActor(exec, identity)`；未绑定 / alias 无映射 → `DEMO_ACTOR_UNMAPPED`，本文件不造 actor。
3. **可逆/草稿类直接执行**：置顶提醒、交接追问、初筛建议、草稿等由 Agent 直接调用对应写工具，执行后前端画布刷新（画布轮询/事件驱动既有逻辑）。
4. **不可逆/对外触达走详尽确认卡**：`src/tools/ui-dispatch.ts` 的 `propose_write` 扩展 4 个 intent（`job_rubric_approve` / `email_send` / `scorecard_submit` / `org_config_disable`），并与既有 `decision_record` 一起**强制 `details` 四要素**：`操作对象 / 具体变更 / 核心依据 / 影响范围`（4..6 条，label ≤12 字、value ≤120 字、禁 UUID/机器码；缺一即 `INVALID_ARGS`、零写库、不下发 SSE）。
5. **确认后执行 / 取消零写入**：`src/app/InlineConfirmCard.tsx` 渲染 `app-chat-confirm-details`「确认要点」区块；确认按 intent 调既有同源 action（rubric-approve / email preview+send / scorecard form+submit / config update；取消只改本地状态，不发任何写请求）。
6. **提示词硬规则**：`dsh/profile/recruitment/cordis.patch.yml` 两处 persona 增加一条：不可逆动作必须先 `recruitment_ui_dispatch(action="propose_write")` 并带 details 四要素，禁止直接调不可逆写工具；可逆/草稿类可直接执行。

## 二、真机结果（截图 + 探针 JSON + 独立 psql 读回）

### A. 可逆操作：对话直接落库（无确认卡）

- 输入（候选人页，app `779f5ffc…`）：`给这位候选人添加一条置顶提醒：二面重点追问带团队细节。`
- 对话日志：`已添加置顶提醒："二面重点追问带团队细节。"并已确认该申请当前有 1 条置顶提醒。` + `已完成 · recruitment_candidate_constraint` + `已完成 · recruitment_application_get`
- DOM：`hasProposalCard=false`，页面出现置顶行。
- **独立 psql 读回**：`candidate_constraint` 新增 1 行，`PIN|二面重点追问带团队细节。|created_by=…0103`，时间 08:07:49。
- 截图：`A-reversible-pin-1440.png`

### B. 不可逆操作：详尽确认卡 + 取消零写入 + 确认后落库

- 输入（岗位页 `DEMO-BE-001`，rubric 第 3 版为 PENDING）：`请批准这个岗位的新版评分标准（第 3 版），批准后立即生效，后续所有面试按新标准执行。`
- 确认卡（截图 `B-irreversible-card-1440.png`）实际文案：
  - 标题：`批准第3版评分标准`；雏形行：岗位 / 版本 / 变更
  - **确认要点**（`app-chat-confirm-details`）：
    - `操作对象` 岗位“后端工程师（演示）”的第 3 版评分标准
    - `具体变更` 批准该版本，并将岗位当前评分标准指针更新为第 3 版，批准后生效
    - `核心依据` 第 3 版可执行，包含工作经历、教育经历及带团队经验三项标准
    - `影响范围` 该岗位后续面试按第 3 版执行；已有申请仍保留各自钉住的评分标准，不会回溯改写
  - 「确认执行」可点、「取消」存在。
- **取消**：卡片变 `已取消本次建议（批准第3版评分标准）`，提交按钮消失（截图 `B-cancelled-1440.png`）。
  **零写入证据（间接，口径如实）**：取消点击发生在 08:12:57；`approval` 上 v3 唯一的 APPROVED 记录 `decided_at=2026-11-29 08:15:29` 晚于取消约 2.5 分钟，且该版本无其它 APPROVED 行；`job.current_rubric_version_id` 在确认后才是 v3。**未在取消瞬间做 DB 快照**（真机流程限制），因此该项以"时间序 + 唯一审批行 + 前端取消分支零 fetch（代码路径）"三证支撑，不夸大为"取消瞬间 psql 快照"。
- **确认**：再次取卡 → 点「确认执行」→ 页面出现批准成功（截图 `B-confirmed-1440.png`）；**psql 读回**：
  - `approval` 新增 `v3 | 027dffcc… | APPROVED | decided_at=2026-11-29 08:15:29`
  - `job.current_rubric_version_id = 027dffcc…`（v3）
- 全部读回见 `db-readback.txt`；探针步骤见 `probe-steps.json`。

## 三、边界与未覆盖

- `email_send` / `scorecard_submit` / `org_config_disable` 三个 intent 的**前端请求构造**已按源码真实契约实现并有离线单测（`test/unit/chat-confirm-bodies.test.ts` 7 例），但**本轮真机只验了 `job_rubric_approve`**（email 因本机未配置邮箱连接器、scorecard 需要 interviewer 身份、config 需先建团队，均未做端到端）。
- `lib/app.js` / `lib/client.js` 由本次源码重建（前端确认卡必须构建后才在真机生效）。
- CI 不受影响：`--require-data` 等既有 flag 未动；分支仅本 PR 范围内的测试/源码。
