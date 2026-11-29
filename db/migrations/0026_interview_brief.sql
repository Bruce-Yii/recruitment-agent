-- =====================================================================
--  recruitment-agent · 0026_interview_brief.sql
--
--  主题：D-210 第一部分——面试官「前简报」写库面。
--  一张 append-only 表 `recruitment.interview_brief` 承载每个面试轮次的
--  **当前简报 + 全部历史版本**：
--
--    * 一行 = 一次简报写入事实；同一 (tenant_id, interview_id) 的 revision_no
--      单调递增，旧版本的 is_current 置 false，但任何历史行都不物理删除、不改正文。
--    * briefing_md 是给人看的中文 Markdown，禁命令式/评分泄露/机器文本
--      （fail-closed 校验在 src/domain/interview-brief.ts::validateBriefText；
--      DB 只守长度与来源闭集这两条可声明的形状约束）。
--    * uncovered_dims / recommended_dims 是维度键数组（jsonb），由服务端派生，
--      不接受模型传入服务端字段。
--    * 唯一允许 UPDATE 的业务列是 is_current（supersede 时把旧 current 置 false）；
--      其余列一律不可变（fn_interview_brief_guard_current，23514）。
--    * 禁删（fn_block_delete）：任何 DELETE 都 23514（与 0019/0021/0022 同款）。
--    * 唯一索引 uq_interview_brief_current 是**部分唯一索引**：
--      `where is_current`，保证同一 (tenant_id, interview_id) 至多一条当前行。
--      写路径先 UPDATE 旧行为 false，再 INSERT 新 current=true，同事务内不冲突。
--    * 视角字段只有本租户的 interview/application/rubric_version/actor，
--      全部服务端派生；工具层 RBAC 见 src/tools/interview-brief-save.ts。
--
--  幂等：create table / create index / create or replace function /
--        drop+create trigger 全部 guarded；台账自登记 version='0026_interview_brief'。
--  依赖：0001（organization / interview / application / rubric_version /
--        fn_block_delete）；0010（schema_migration 台账）。
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
--  interview_brief（面试前简报：当前行 + 不可变历史版本）
-- ---------------------------------------------------------------------
create table if not exists recruitment.interview_brief (
  id                    uuid primary key default gen_random_uuid(),
  tenant_id             uuid not null
                        constraint fk_interview_brief_tenant_org
                          references recruitment.organization (id),
  interview_id          uuid not null
                        constraint fk_interview_brief_interview
                          references recruitment.interview (id),
  application_id        uuid not null
                        constraint fk_interview_brief_application
                          references recruitment.application (id),
  rubric_version_id     uuid
                        constraint fk_interview_brief_rubric
                          references recruitment.rubric_version (id),
  revision_no           integer not null
                        constraint ck_interview_brief_revision check (revision_no >= 1),
  is_current            boolean not null default true,
  source                text not null
                        constraint ck_interview_brief_source check (source in ('AGENT','HUMAN','SYSTEM')),
  briefing_md           text not null
                        constraint ck_interview_brief_briefing_md
                          check (char_length(briefing_md) between 1 and 20000),
  uncovered_dims        jsonb not null default '[]'::jsonb,
  recommended_dims      jsonb not null default '[]'::jsonb,
  created_by_actor_id   uuid not null,
  created_at            timestamptz not null default now(),

  constraint uq_interview_brief_revision unique (tenant_id, interview_id, revision_no)
);

-- 当前行部分唯一索引（同一面试最多一条 is_current=true）。
create unique index if not exists uq_interview_brief_current
  on recruitment.interview_brief (tenant_id, interview_id) where is_current;

-- 按申请读回简报的时间线索引。
create index if not exists ix_interview_brief_application
  on recruitment.interview_brief (tenant_id, application_id, created_at desc);

-- ---------------------------------------------------------------------
--  不可变护栏：只许改 is_current，其余列一个都不许改（23514）。
--  写法与 0001::fn_guard_columns 同口径（逐列比对 to_jsonb(old/new)），但不放
--  record_version/updated_at 等自身维护列的口子——本表没有这些列。
-- ---------------------------------------------------------------------
create or replace function recruitment.fn_interview_brief_guard_current() returns trigger
language plpgsql as $$
declare
  k     text;
  j_old jsonb := to_jsonb(old);
  j_new jsonb := to_jsonb(new);
begin
  for k in select jsonb_object_keys(j_new) loop
    if k = 'is_current' then continue; end if;
    if (j_new ->> k) is distinct from (j_old ->> k) then
      raise exception
        'IMMUTABLE_COLUMN: %.% 的列 % 不允许修改（允许修改的列：is_current）',
        tg_table_schema, tg_table_name, k
        using errcode = '23514';
    end if;
  end loop;
  return new;
end $$;

-- append-only：任何 DELETE 都 23514。
drop trigger if exists trg_interview_brief_no_delete on recruitment.interview_brief;
create trigger trg_interview_brief_no_delete before delete on recruitment.interview_brief
  for each row execute function recruitment.fn_block_delete();

-- 不可变：只允许 UPDATE is_current（supersede 旧版本）。
drop trigger if exists trg_interview_brief_immutable on recruitment.interview_brief;
create trigger trg_interview_brief_immutable before update on recruitment.interview_brief
  for each row execute function recruitment.fn_interview_brief_guard_current();

-- ---------------------------------------------------------------------
--  迁移台账自登记（0010 §规则第 1 条；与 0019/0021/0022 同款）
-- ---------------------------------------------------------------------
do $$
begin
  if to_regclass('recruitment.schema_migration') is not null then
    insert into recruitment.schema_migration (version, note)
    values ('0026_interview_brief',
            'D-210 面试官前简报写库：interview_brief 版本化 + 部分唯一当前行 + 禁删/不可变（只许改 is_current）护栏')
    on conflict (version) do nothing;
  end if;
end $$;

commit;
