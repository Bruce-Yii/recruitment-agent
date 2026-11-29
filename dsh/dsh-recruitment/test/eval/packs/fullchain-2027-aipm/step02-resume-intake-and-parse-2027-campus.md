# Step 2 专项过关测评集：收简历（解析、身份归并、视觉兜底与本地 2027 届简历分档）

本专项测评集聚焦招聘全链路的 **第 2 项（收简历）**，逐条对齐 `Bruce-Yii/recruitment-agent` 仓库内 `recruitment_resume_read`、`recruitment_model_text_merge` 与 `recruitment_application_intake` 的真实契约。完整可执行 JSON 数据集见同目录 `step02-resume-intake-and-parse-2027-campus.json`。

## 核心覆盖

- **本地 2027 届简历四档抽样协议**：`BUCKET_A_STRONG_PASS` / `BUCKET_B_BORDERLINE_HOLD` / `BUCKET_C_CROSS_JOB_ROUTING` / `BUCKET_D_REJECT_AND_LAYOUT_HELL`（建议抽 16–20 份）
- **6 组 P1 解析与视觉兜底用例（`PARSE-01`..`PARSE-06`）**：双栏 PDF、WPS 嵌套表格 DOCX、扩展名伪装字节嗅探、无实习 `absent` vs 扫描件 `unreadable` 隔离、视觉合并防呆与零 PII 回显
- **7 组 S6 身份归并与版本不可变用例（`INTAKE-01`..`INTAKE-07`）**：首投钉岗标、改简历追加 v2、同件幂等、重名不合并、跨岗关联不合并、无联系方式 `BLOCKED_BY_REVIEW` 零写入、未批岗标不阻塞接入

## 真实公开参考来源

- [产品经理校招简历筛选标准（CSDN）](https://blog.csdn.net/xiugtt6141121/article/details/171111185)
- [AI-for-Product-Managers 作品集筛选指南](https://github.com/ombharatiya/AI-for-Product-Managers/blob/main/08-career/resume-portfolio.md)
- [resumes-raw-pdf 基准（Hugging Face）](https://huggingface.co/datasets/d4rk3r/resumes-raw-pdf)
- [Chinese_Documents_Dataset_PDF 基准（Hugging Face）](https://huggingface.co/datasets/HumynLabs/Chinese_Documents_Dataset_PDF)
