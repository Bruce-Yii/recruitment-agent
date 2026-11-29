# Step 4 专项过关测评集：约面排期、碎片约束交接与面试官事前 Brief

本专项测评集聚焦招聘全链路的 **第 4 项（约面与事前准备）**，逐条对齐 `Bruce-Yii/recruitment-agent` 仓库内 `recruitment_interview_free_slots`、`recruitment_candidate_constraint`、`recruitment_interview_schedule` 与 `recruitment_interview_brief_save` 的真实契约。完整可执行 JSON 数据集见同目录 `step04-scheduling-and-briefs-2027-campus.json`。

## 核心覆盖

- **3 组空闲时段与碎片约束用例（`SLOT-01`、`CONST-01`、`CONST-NEG-01`）**
- **6 组 S8 约面排期与负向护栏场景（`SCH-01`..`SCH-NEG-06`）**
- **4 份通过 `validateBriefText` 生产正则校验的全候选人 Brief** + **3 条正则反例（`BRIEF-NEG-01`..`03`）**

## 真实公开参考来源

- [HR 面试体验与约面规范（LinkedIn Talent Blog）](https://business.linkedin.com/zh-cn/talent-solutions/talent-blog/hr-behaviour)
- [HR 面试官视角校招面试干货（牛客网）](https://www.nowcoder.com/feed/main/detail/438bb2887f49498fbc979f27b5805220)
- [校招产品经理核心追问清单（CSDN）](https://blog.csdn.net/xiugtt6141121/article/details/171111185)
