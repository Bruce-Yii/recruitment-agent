# 真数据全漏斗卡（manual/，不进产品包、不进 CI）

本目录回答一个问题：**用真实产品把 S6→S10 跑一遍之后，P1–P6 各自是什么结果、卡在哪、慢在哪？**

## 组成

| 文件 | 作用 |
|---|---|
| `build-real-card.mjs` | 读 `work/` 下真实 hop 证据（`hop-*.json`）+ 真 Host `live-report.json`，产出 `evaluation-card.json`（V2 同款结构 + `firstBreakdowns` + `realEvidence`） |

## 用法

```powershell
# 1) 真实产品 S6→S10（每份简历一个一次性库，见 manual/golden-path/README.md）
$env:RECRUITMENT_TEST_DB='ra_realdata_a'
node manual/golden-path/run-golden-path-rerun.mjs   # 产出 work/.../run-*/hop-*.json（含 duration_ms）

# 2) 真 Host live 回合（TTFT / token / P6 判分）
node test/eval/run-eval-v2.mjs --gate=ALL --mode=live `
  --base-url=http://127.0.0.1:49349 --session=<sid> --pg-db=<db> --out=<dir>

# 3) 汇总成卡
node manual/real-data-funnel/build-real-card.mjs `
  --run=<gp run dir> [--run=<gp run dir>] --live=<dir> --out=<dir>
```

## 纪律

- **不伪造**：某评测点在业务表里没有 artifact（例如 P3 交接参考由 agent 会话生成、不落表）→ 标
  `NO_REAL_EVIDENCE` 且不计入 passRate 分母；不拿 fixture 冒充真实数据。
- `executionMode` 输出 `real_data_funnel`（V2 `EvaluationCard` 的联合类型只有 contract/real，这是
  manual 产物，不参与 CI 门禁）。
- 证据只留机器本地 `work/`；真实简历/个资绝不入库（R7）。
- 合成简历跑出的结论只覆盖**产品链路行为**，不代表真实候选人分布。
