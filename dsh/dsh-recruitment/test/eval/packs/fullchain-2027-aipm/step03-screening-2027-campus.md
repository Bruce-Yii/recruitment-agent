# Step 3 专项过关测评集：初筛（S7 只读评估、三态边界、人工纠偏与待追问清单）

本专项测评集聚焦招聘全链路的 **第 3 项（初筛）**，逐条对齐 `Bruce-Yii/recruitment-agent` 仓库内 `recruitment_screening_evaluate`、`recruitment_criterion_override` 与 `recruitment_decision_record(decision_scope='SCREENING')` 的真实契约。完整可执行 JSON 数据集见同目录 `step03-screening-2027-campus.json`。

## 核心覆盖

- **8 条可执行 S7 Golden 用例（`SCR-01`..`SCR-08`）**：覆盖强匹配、关键词流水账、无基线夸张数据 HOLD、无实习作品扎实、跨岗分流、技术偏科分流、`UNREADABLE` 禁拒红线与 `what_if` 只读试算
- **2 组逐条人工纠偏用例（`OVR-01`..`OVR-02`）**：封闭 5 入参、`IN_CHAT` 必填原话、幂等重放与服务端派生键拒收
- **4 类待追问质检标尺** + **4 条 S7 负向护栏**

## 真实公开参考来源

- [产品经理校招简历筛选标准与追问实录（CSDN）](https://blog.csdn.net/xiugtt6141121/article/details/171111185)
- [AI-for-Product-Managers 作品集筛选指南](https://github.com/ombharatiya/AI-for-Product-Managers/blob/main/08-career/resume-portfolio.md)
- [彩讯科技 2027 校招 AI 产品经理](https://career.gdut.edu.cn/campus/view/id/1021025)
- [沐晨科技 2027 校招数据产品与研究实习生](https://www.wondercv.com/xiaozhao/muchen-tech-chongqing-2027-campus-recruitment-22123-ab654e/)
