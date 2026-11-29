# Step 1 专项过关测评集：开岗位（2027 届本科校招 AI 产品经理 JD 与岗标）

本专项测评集聚焦招聘全链路的 **第 1 项（开岗位：JD 与岗标）**，逐条对齐 `Bruce-Yii/recruitment-agent` 仓库内 `recruitment_job_draft`、`recruitment_job_create`、`recruitment_job_update` 与 `recruitment_job_rubric_approve` 的真实契约。完整可执行 JSON 数据集见同目录 `step01-job-and-rubric-2027-campus.json`。

## 1. 五套 2027 届本科校招真实差异化 JD 与岗标库

- `AIPM-2027-GEN-001`：2027 届校招 AI 产品经理（大模型应用 / 智能体方向 · 6 维，和=1.0）
- `AIPM-2027-B2B-002`：2027 届校招 B 端企业 AI 产品经理（知识库 RAG / 工作流方向 · 5 维，和=1.0）
- `AIPM-2027-C2C-003`：2027 届校招 C 端 AI 应用产品经理（内容 / 效率工具方向 · 5 维，和=1.0）
- `AIPM-2027-EVAL-004`：2027 届校招 AI 评测与数据产品经理（评测集 / 幻觉治理方向 · 5 维，和=1.0）
- `AIPM-2027-INT-005`：2027 届 AI 产品实习生（原型协助与评测标注方向 · 4 维含 DISQUALIFIER，和=1.0）

## 2. 配套动态与护栏用例

- 6 组 `recruitment_job_draft` 草案反问与历史社招防继承用例（`DRAFT-01`..`DRAFT-06`）
- 3 组审批人类闸门、幂等重放与版本不可变用例（`LIFE-01`..`LIFE-03`）
- 8 条 R-VAL-1..14 负向防呆用例（`RVAL-NEG-01`..`RVAL-NEG-08`）

## 真实公开参考来源

- [彩讯科技 2027 校招 AI 产品经理](https://career.gdut.edu.cn/campus/view/id/1021025)
- [中控信息 2027 届校招 AI 产品经理](https://cug.91wllm.cn/campus/view/id/1002769)
- [海雀科技 2027 校招软件产品经理](https://www.yingjiesheng.com/job-008-082-609.html)
- [沐晨科技 2027 校招数据产品与研究实习生](https://www.wondercv.com/xiaozhao/muchen-tech-chongqing-2027-campus-recruitment-22123-ab654e/)
- [云智服科技 2027 届校招](https://www.wondercv.com/xiaozhao/tencent-yunzhifu-2027-campus-shenzhen-chengdu-22218-8d02ec/)
- [产品经理校招简历筛选标准（CSDN）](https://blog.csdn.net/xiugtt6141121/article/details/171111185)
- [AI-for-Product-Managers 作品集筛选指南](https://github.com/ombharatiya/AI-for-Product-Managers/blob/main/08-career/resume-portfolio.md)
- [PrepLabsAI AI PM 面试四维框架](https://github.com/PrepLabsAI/InterviewMentor/blob/main/agents/ai-pm/ai-product-strategy-interviewer/SKILL.md)
