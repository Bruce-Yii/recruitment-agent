-- =====================================================================
--  recruitment-agent · db/verify-0026.sql
--  0026_interview_brief.sql 的专项自检（只读断言，不改任何数据）。
--
--  用法：
--    psql -v ON_ERROR_STOP=1 -d <db> -f db/verify-0026.sql          # 独立跑
--    也可由 db/verify.sql 用 \i 接入汇总（在同一事务内执行，结尾仍由 verify.sql ROLLBACK）
--
--  断言：表/列/外键/CHECK/唯一键/部分唯一索引/审计索引/禁删/不可变护栏/台账。
--  任何一条不满足都 RAISE EXCEPTION（exit != 0），不静默通过。
-- =====================================================================

\set ON_ERROR_STOP on
\echo ''
\echo ' 12. [0026 追加] interview_brief 的结构断言（D-210 第一部分）'

do $$
declare
  v_missing text := '';
  v_col     text;
  v_def     text;
begin
  if to_regclass('recruitment.interview_brief') is not null then
    -- IB-STRUCT-01 必需列（字段名冻结，多列不报错、少列必失败）
    for v_col in select unnest(array[
      'id','tenant_id','interview_id','application_id','rubric_version_id',
      'revision_no','is_current','source','briefing_md','uncovered_dims',
      'recommended_dims','created_by_actor_id','created_at'
    ]) loop
      if not exists (select 1 from pg_attribute
                      where attrelid = 'recruitment.interview_brief'::regclass
                        and attname = v_col and not attisdropped and attnum > 0) then
        v_missing := v_missing || v_col || ' ';
      end if;
    end loop;
    if coalesce(v_missing, '') <> '' then
      raise exception 'IB-STRUCT-01 interview_brief 缺列：%', v_missing;
    end if;

    -- IB-STRUCT-02 单列 uuid 主键 id + tenant_id NOT NULL + 外键到 organization
    if not exists (select 1 from pg_constraint p
                    where p.conrelid = 'recruitment.interview_brief'::regclass
                      and p.contype = 'p' and p.conname = 'interview_brief_pkey'
                      and array_length(p.conkey, 1) = 1
                      and (select a.attname from pg_attribute a
                            where a.attrelid = p.conrelid and a.attnum = p.conkey[1]) = 'id') then
      raise exception 'IB-STRUCT-02 interview_brief 主键不是单列 uuid 的 id';
    end if;
    if not exists (select 1 from pg_attribute
                    where attrelid = 'recruitment.interview_brief'::regclass
                      and attname = 'tenant_id' and attnotnull and not attisdropped) then
      raise exception 'IB-STRUCT-02 interview_brief.tenant_id 不是 NOT NULL';
    end if;
    if not exists (select 1 from pg_constraint p
                    where p.conrelid = 'recruitment.interview_brief'::regclass
                      and p.contype = 'f' and p.conname = 'fk_interview_brief_tenant_org'
                      and p.confrelid = 'recruitment.organization'::regclass) then
      raise exception 'IB-STRUCT-02 interview_brief.tenant_id 缺到 organization 的外键';
    end if;

    -- IB-STRUCT-03 四个外键（tenant / interview / application / rubric_version）
    select coalesce(string_agg(t.name, ' '), '') into v_missing
      from unnest(array[
        'fk_interview_brief_tenant_org','fk_interview_brief_interview',
        'fk_interview_brief_application','fk_interview_brief_rubric'
      ]) as t(name)
     where not exists (select 1 from pg_constraint p
                        where p.conrelid = 'recruitment.interview_brief'::regclass
                          and p.contype = 'f' and p.conname = t.name);
    if v_missing <> '' then
      raise exception 'IB-STRUCT-03 interview_brief 缺外键：%', v_missing;
    end if;

    -- IB-STRUCT-04 CHECK（revision>=1 / source 闭集 / briefing_md 长度）
    select coalesce(string_agg(t.name, ' '), '') into v_missing
      from unnest(array[
        'ck_interview_brief_revision','ck_interview_brief_source','ck_interview_brief_briefing_md'
      ]) as t(name)
     where not exists (select 1 from pg_constraint p
                        where p.conrelid = 'recruitment.interview_brief'::regclass
                          and p.contype = 'c' and p.conname = t.name);
    if v_missing <> '' then
      raise exception 'IB-STRUCT-04 interview_brief 缺 CHECK 约束：%', v_missing;
    end if;
    select pg_get_constraintdef(p.oid) into v_def
      from pg_constraint p
     where p.conrelid = 'recruitment.interview_brief'::regclass and p.conname = 'ck_interview_brief_source';
    foreach v_col in array array['AGENT','HUMAN','SYSTEM'] loop
      if position('''' || v_col || '''' in v_def) = 0 then
        raise exception 'IB-STRUCT-04 ck_interview_brief_source 缺取值 %：%', v_col, v_def;
      end if;
    end loop;

    -- IB-STRUCT-05 版本唯一键 (tenant_id, interview_id, revision_no)
    if not exists (select 1 from pg_constraint p
                    where p.conrelid = 'recruitment.interview_brief'::regclass
                      and p.contype = 'u' and p.conname = 'uq_interview_brief_revision'
                      and p.conkey = array[
                            (select attnum from pg_attribute
                              where attrelid = p.conrelid and attname = 'tenant_id'),
                            (select attnum from pg_attribute
                              where attrelid = p.conrelid and attname = 'interview_id'),
                            (select attnum from pg_attribute
                              where attrelid = p.conrelid and attname = 'revision_no')
                          ]::smallint[]) then
      raise exception 'IB-STRUCT-05 interview_brief 缺三列唯一键 uq_interview_brief_revision';
    end if;

    -- IB-STRUCT-06 当前行部分唯一索引 + 按申请的时间线索引
    select pg_get_indexdef(i.indexrelid) into v_def
      from pg_index i
     where i.indrelid = 'recruitment.interview_brief'::regclass
       and i.indexrelid = 'recruitment.uq_interview_brief_current'::regclass;
    if v_def is null or position('UNIQUE INDEX' in upper(v_def)) = 0 then
      raise exception 'IB-STRUCT-06 uq_interview_brief_current 不是唯一索引';
    end if;
    if v_def is null or position('is_current' in v_def) = 0 then
      raise exception 'IB-STRUCT-06 uq_interview_brief_current 缺 is_current 谓词：%', coalesce(v_def, 'none');
    end if;
    if not exists (select 1 from pg_index i
                    where i.indrelid = 'recruitment.interview_brief'::regclass
                      and i.indexrelid = 'recruitment.ix_interview_brief_application'::regclass) then
      raise exception 'IB-STRUCT-06 interview_brief 缺索引 ix_interview_brief_application';
    end if;

    -- IB-STRUCT-07 append-only：禁删 + 只许改 is_current 的不可变护栏
    select coalesce(string_agg(t.name, ' '), '') into v_missing
      from unnest(array['trg_interview_brief_no_delete','trg_interview_brief_immutable']) as t(name)
     where not exists (select 1 from pg_trigger g
                        where g.tgrelid = 'recruitment.interview_brief'::regclass
                          and not g.tgisinternal and g.tgname = t.name);
    if v_missing <> '' then
      raise exception 'IB-STRUCT-07 interview_brief 缺触发器：%', v_missing;
    end if;
    if not exists (select 1 from pg_trigger g
                    where g.tgrelid = 'recruitment.interview_brief'::regclass
                      and not g.tgisinternal and g.tgname = 'trg_interview_brief_no_delete'
                      and g.tgfoid = 'recruitment.fn_block_delete'::regproc) then
      raise exception 'IB-STRUCT-07 trg_interview_brief_no_delete 未挂 fn_block_delete';
    end if;
    if not exists (select 1 from pg_trigger g
                    where g.tgrelid = 'recruitment.interview_brief'::regclass
                      and not g.tgisinternal and g.tgname = 'trg_interview_brief_immutable'
                      and g.tgfoid = 'recruitment.fn_interview_brief_guard_current'::regproc) then
      raise exception 'IB-STRUCT-07 trg_interview_brief_immutable 未挂 fn_interview_brief_guard_current';
    end if;

    -- IB-STRUCT-08 台账自登记
    if not exists (select 1 from recruitment.schema_migration where version = '0026_interview_brief') then
      raise exception 'IB-STRUCT-08 schema_migration 缺 0026_interview_brief 自登记';
    end if;

    raise notice 'IB-STRUCT PASS interview_brief 列/外键/CHECK/版本唯一键/当前行部分唯一索引/禁删/不可变/台账齐全';
  else
    raise notice 'IB-STRUCT SKIP interview_brief 表不存在（0026 尚未应用）';
  end if;
end $$;
