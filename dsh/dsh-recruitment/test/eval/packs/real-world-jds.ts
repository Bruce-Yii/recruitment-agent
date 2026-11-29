// Issue #127 · PR-2：真实多岗位 JD 与 R-VAL-12 可执行岗标库（替换单一玩具 DEMO-BE-001）。
// 来源出处（均已核实，零自嗨编造）：
//   - AI PM 能力维度与红线：https://github.com/ombharatiya/AI-for-Product-Managers
//   - AI PM 结构化面试标尺：https://github.com/PrepLabsAI/InterviewMentor/blob/main/agents/ai-pm/ai-product-strategy-interviewer/SKILL.md
//   - 中文 AI PM 真实市场 JD 结构：https://m.zhipin.com/zhaopin/f0d4ed36334d7c2c0XF70964/
//   - 人岗匹配公开基准口径：https://huggingface.co/datasets/netsol/resume-score-details

export interface RubricCriterionSpec {
  readonly key: string
  readonly label: string
  readonly kind: 'MUST_HAVE' | 'NICE_TO_HAVE' | 'DISQUALIFIER'
  readonly weight: number
  readonly field?: 'work_experience' | 'education' | 'timeline.covered_months_closed' | 'work_experience.entry_count' | 'education.entry_count'
  readonly operator?: 'EXISTS' | 'GTE' | 'LTE'
  readonly value?: boolean | number
  readonly question?: string
  readonly notes?: string
}

export interface RealWorldJobPack {
  readonly code: string
  readonly title: string
  readonly level: string
  readonly sources: readonly string[]
  readonly jd: {
    readonly description_md: string
    readonly requirements_md: string
  }
  readonly rubric: {
    readonly version_label: string
    readonly dimensions: readonly RubricCriterionSpec[]
  }
}

export const REAL_WORLD_JOB_PACKS: readonly RealWorldJobPack[] = [
  {
    code: 'AI-PM-001',
    title: 'AI 产品经理（大模型应用 / 智能体方向）',
    level: 'P6-P7 / 3-5年',
    sources: [
      'https://github.com/ombharatiya/AI-for-Product-Managers',
      'https://github.com/PrepLabsAI/InterviewMentor/blob/main/agents/ai-pm/ai-product-strategy-interviewer/SKILL.md',
      'https://m.zhipin.com/zhaopin/f0d4ed36334d7c2c0XF70964/',
    ],
    jd: {
      description_md: [
        '# AI 产品经理（大模型应用 / 智能体方向）',
        '',
        '## 岗位职责',
        '- 负责企业级大模型应用（RAG 知识库 / 工具调用 Agent / 业务辅助工作流）从 0 到 1 需求定义、交互设计与上线迭代；',
        '- 建立可量化的评测集（Golden Set）与上线质量门禁，区分业务指标与模型质量指标（准确率、幻觉率、首字延迟）；',
        '- 针对概率型输出的不确定性设计失败模式、置信度降级与人工确认兜底（Human-in-the-Loop）。',
      ].join('\n'),
      requirements_md: [
        '- 2 年以上互联网或企业软件产品经理经验，具备完整工作经历记录；',
        '- 有至少 1 个真实上线的大模型 / RAG / Agent 产品交付经历（非仅写 Prompt 玩具或调研报告）；',
        '- 懂评测与数据飞轮，能用量化指标与失败案例驱动模型和提示词迭代；',
        '- 具备清晰的需求边界判断力，能分辨何时该用 AI、何时该用确定性规则引擎。',
      ].join('\n'),
    },
    rubric: {
      version_label: 'ai-pm-v1',
      dimensions: [
        {
          key: 'work_exists',
          label: '简历中存在可核验的工作经历条目',
          kind: 'MUST_HAVE',
          weight: 0.125,
          field: 'work_experience',
          operator: 'EXISTS',
          value: true,
          notes: '机械判定：必须读出工作经历，读不出标 UNREADABLE 而非 MISSING',
        },
        {
          key: 'months_gte_24',
          label: '累计工作年限不少于 24 个月',
          kind: 'MUST_HAVE',
          weight: 0.125,
          field: 'timeline.covered_months_closed',
          operator: 'GTE',
          value: 24,
          notes: '机械判定：按闭合时间线计算',
        },
        {
          key: 'llm_product_delivery',
          label: '有真实上线的大模型 / RAG / Agent 产品 0→1 交付经历',
          kind: 'MUST_HAVE',
          weight: 0.25,
          question: '简历原文是否明确写出主导或深度参与过真实上线的 LLM/RAG/Agent 产品，而非仅做竞品调研或个人 Demo？',
          notes: '判断型：必须回指简历原文短句',
        },
        {
          key: 'eval_and_metrics',
          label: '具备 AI 评测集与业务/模型双指标意识',
          kind: 'MUST_HAVE',
          weight: 0.25,
          question: '是否定义过黄金评测集、幻觉率/准确率等 AI 指标，并将其与业务转化或效率指标挂钩？',
          notes: '判断型：区分传统产品指标与 AI 质量护栏',
        },
        {
          key: 'failure_mode_hitl',
          label: '具备失败模式设计与人工兜底（HITL）思维',
          kind: 'NICE_TO_HAVE',
          weight: 0.25,
          question: '是否在项目中处理过模型幻觉、低置信度降级、人工复核或灰度放量策略？',
          notes: '加分判断项',
        },
      ],
    },
  },
  {
    code: 'AI-PM-SR-002',
    title: 'AI Native 高级产品经理',
    level: 'P7-P8 / 5年以上',
    sources: [
      'https://github.com/PrepLabsAI/InterviewMentor/blob/main/agents/ai-pm/ai-product-strategy-interviewer/SKILL.md',
      'https://aipmframework.com/',
    ],
    jd: {
      description_md: [
        '# AI Native 高级产品经理',
        '',
        '## 岗位职责',
        '- 统筹 AI Native 核心产品路线图（MVP → V2 → V3），把控成本-质量权衡与模型选型策略；',
        '- 主导跨算法、工程与业务团队的评测基建和数据飞轮建设，建立灰度放量与止损标准；',
        '- 面对客户与管理层做产品方案宣讲，提炼客户真实业务痛点而非做需求传话筒。',
      ].join('\n'),
      requirements_md: [
        '- 3 年以上产品管理经验，具备复杂 B 端或 AI 产品从 0 到 1 商业化落地成果；',
        '- 能从 ROI、推理成本与延迟预算维度做务实的模型选型与降本增效；',
        '- 有跨团队主导复杂项目交付或带小型产品团队经验。',
      ].join('\n'),
    },
    rubric: {
      version_label: 'ai-pm-sr-v1',
      dimensions: [
        {
          key: 'work_exists',
          label: '存在可核验的工作经历',
          kind: 'MUST_HAVE',
          weight: 0.125,
          field: 'work_experience',
          operator: 'EXISTS',
          value: true,
        },
        {
          key: 'months_gte_36',
          label: '累计工作年限不少于 36 个月',
          kind: 'MUST_HAVE',
          weight: 0.125,
          field: 'timeline.covered_months_closed',
          operator: 'GTE',
          value: 36,
        },
        {
          key: 'ai_vs_rules_judgment',
          label: '能清晰判断何时该用 AI、何时用确定性规则引擎',
          kind: 'MUST_HAVE',
          weight: 0.25,
          question: '是否有具体案例说明如何拆解子任务、避免“为了加 AI 而加 AI”？',
        },
        {
          key: 'cost_quality_tradeoff',
          label: '具备推理成本、延迟与质量权衡经验',
          kind: 'MUST_HAVE',
          weight: 0.125,
          question: '是否在真实业务中做过模型分级路由、缓存、提示词压缩或成本核算？',
        },
        {
          key: 'data_flywheel_eval',
          label: '搭建过数据飞轮与持续评测体系',
          kind: 'MUST_HAVE',
          weight: 0.25,
          question: '是否把线上人工纠偏/用户反馈沉淀成持续回归评测集并闭环迭代？',
        },
        {
          key: 'cross_team_ownership',
          label: '跨团队推进与商业化结果担当',
          kind: 'NICE_TO_HAVE',
          weight: 0.125,
          question: '是否有明确可量化的客户落地数、营收/留存提升或带团队经历？',
        },
      ],
    },
  },
  {
    code: 'BE-ENG-003',
    title: '后端工程师（跨岗对照基准）',
    level: 'P6 / 3-5年',
    sources: [
      'https://huggingface.co/datasets/netsol/resume-score-details',
      'https://huggingface.co/datasets/cnamuangtoun/resume-job-description-fit',
    ],
    jd: {
      description_md: '# 后端工程师（跨岗对照基准）\n\n负责核心业务服务架构、PostgreSQL 数据建模、高可靠异步任务与支付/回调幂等对账。',
      requirements_md: '- 3 年以上后端生产开发经验；\n- 熟悉 PostgreSQL 事务隔离与分布式幂等设计；\n- 具备线上可观测性与故障排查能力。',
    },
    rubric: {
      version_label: 'be-eng-v1',
      dimensions: [
        {
          key: 'work_exists',
          label: '存在可核验的工作经历',
          kind: 'MUST_HAVE',
          weight: 0.25,
          field: 'work_experience',
          operator: 'EXISTS',
          value: true,
        },
        {
          key: 'months_gte_36',
          label: '累计工作年限不少于 36 个月',
          kind: 'MUST_HAVE',
          weight: 0.25,
          field: 'timeline.covered_months_closed',
          operator: 'GTE',
          value: 36,
        },
        {
          key: 'distributed_idempotency',
          label: '具备高可靠事务与幂等对账实战',
          kind: 'MUST_HAVE',
          weight: 0.25,
          question: '简历原文是否包含数据库事务、幂等重试、死信重放或对账系统实战？',
        },
        {
          key: 'observability_and_oncall',
          label: '具备线上可观测性与故障排障经历',
          kind: 'NICE_TO_HAVE',
          weight: 0.25,
          question: '是否有明确的监控告警、慢查询优化或线上事故复盘成果？',
        },
      ],
    },
  },
] as const
