# Eval Phase 3 轻量收官（2026-11-29）

> 裁决：`docs/17` **D-209**。分支 `feat/eval-phase3-closeout`（基于 `main@5ed40d6`）。
> 本目录只放**脱敏证据**（状态、计数、截图、结构化 JSON）；真实简历原件、候选人个资与原始日志仅留机器本地 `work/`。

## 一、`--require-data` 真实 DATA_READY（exit 0）

本机准备 Tier2 公开基准缓存（`dsh/dsh-recruitment/work/eval-cache/`，真实下载内容）：

| benchmark | 内容 | 状态 |
|---|---|---|
| `jobresqa` | 官方 README + `data/jobresqa.zh.tsv`（3.0MB）+ `data/jobresqa.en.tsv`（3.8MB） | READY |
| `resumes-raw-pdf` | HF `d4rk3r/resumes-raw-pdf` 前 8 份真实 PDF 样本 | READY |
| `chinese-documents-pdf` | HF `HumynLabs/Chinese_Documents_Dataset_PDF` 4 份真实 PDF 样本 | READY |
| `owasp-llm01` | OWASP LLM01 页面 HTML（327KB） | READY |
| `alimeeting` / `aishell-4` | **未下载**（ASR 大体积语料，本机不适合全量；标为可选档） | CACHE_MISSING（可选） |

Tier1：`RECRUITMENT_CORPUS_ROOT=<77 份选片>` → READY / 77 files。

实跑（`dsh/dsh-recruitment`）：
```
[run-eval-v2] DATA_READY: tier1=77 files tier2=4/4 required (optional missing: alimeeting,aishell-4)
[run-eval-v2] data-readiness: corpus=READY benchmarks=6
[run-eval-v2] mode=contract gate=G0 total=11 executed=11 realSources=0 passRate=null
EXIT=0
```
产物：`data-readiness.json`（`ready=true`、`tier2.failing=[]`、`tier2.optionalMissing=[alimeeting,aishell-4]`）+ `dataready-evaluation-card.json`。

**代码改动**：`test/eval/data-readiness.ts` 新增强制/可选分层——必需 4 档（jobresqa / resumes-raw-pdf / chinese-documents-pdf / owasp-llm01）缺失仍 `DATA_NOT_READY` + exit 2；可选 2 档（alimeeting / aishell-4）缺失不阻断，但显式进 `optionalMissing` 与 `DATA_READY` 行，**绝不造假缓存**。测试 `v2-require-data.test.ts` 11 例（含 4 个新增）全过。

## 二、≤10 份代表性真简历成绩单

D-207 已跑 7 份 + 本轮补 3 份典型边界（均来自 `converter/corpus/manifest.jsonl` 选片，sha256 已核对）：

| 样本 | 边界特征 | 结果 |
|---|---|---|
| talent_pool-06 | 英文、11 页 | **停在 S7 HOLD**（初筛结论 HOLD） |
| talent_pool-22 | 弱文本（6 页 / 2816 字符）、有联系方式 | **16/16 → S10** |
| talent_pool-30 | 长中文 12 页 | **停在 S7 HOLD** |

合计 10 份（含 D-207 的 7 份）合并卡（`manual/real-data-funnel/build-real-card.mjs`）：
```
cases=42  passed=38  passRate=0.9048  counterMetricsOk=false
firstBreakdowns:
- P5-01@313741f9  HOP_FAILED  s10-stage-advance-after-decision FAIL   ← HOLD 链
- P6-05           TTFT_EXCEEDED  首字延迟 14189ms 超过上限 3000ms
```
10 份中 **7 份跑完 S6→S10、3 份按设计停在 S7 HOLD**（talent_pool-07 / talent_pool-06 / talent_pool-30）。

**扫描件边界（额外反例，不计入卡）**：`odoo_samples-14`（1 页 / 0 字符，纯图像）→ S6 返回
`BLOCKED_BY_REVIEW / MATERIAL_ATTRIBUTION_UNKNOWN`（“phone / email 都没有读出可用值，无法判定这份材料属于谁；不得据此判新人或重复”）——**fail-closed 正确**，不伪造归属。

## 三、S7 HOLD 界面引导实测与修复（1440 真机）

- 环境：Host 49349 + 真 PG（一次性库，HOLD 申请 `53b319b3…`）+ Chrome CDP 9228 / 1440×900。
- **修复前**：候选人页只回放“初筛结论：按初筛建议记录：需要人工判断（依据 SCREENING_EVALUATION）”，页面无 `HOLD` 字样、不说明流程停在 S7、不告诉 HR 怎么继续（本会话探针原始输出记录）。
- **修复**（`src/client/normalize-canvas.ts`，只在 `screening.result==='HOLD'` 时补一行摘要，不改变任何写行为）：
  > 当前初筛结论是「需再确认（HOLD）」，流程停在 S7：点「初筛结论」重新记录即可继续（会覆盖当前结论，需要确认原话）；也可以先对某条标准「纠偏」再重新评估。
- **修复后**（截图 `hold-s7-after-fix-1440.png`、`hold-s7.json` / `hold-s7-body.txt`）：该行出现在「当前状态与提炼」首段；`纠偏` 入口与 `初筛结论` 按钮均在首屏可见。

## 四、边界

- Tier2 为**真实下载的部分样本**（jobresqa 两种语言、两个 HF 数据集各若干份、OWASP 页面），不是全量；缓存 README 与 D-209 明确写明“可选/部分”，不冒充全量。
- 10 份代表性样本不等于 77 份全量；HOLD 结论是产品闸门设计行为，不是崩溃。
- HOLD 引导只修了“说明与下一步指引”，未新增 supersede 专用按钮（沿用既有「初筛结论」重新记录路径）。
