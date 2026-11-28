-- ============================================================================
-- Pastors LMS (Intentional Discipleship Africa) — Cloud Persistence & Security Migration
-- Run this ONCE in Supabase SQL Editor (Dashboard -> SQL Editor -> New Query).
-- Safe & idempotent: uses IF NOT EXISTS / DROP POLICY IF EXISTS everywhere.
-- ============================================================================

-- 1. Unified server-side JSONB state store for all Phase 2-5, Fees & Cohorts stores
--    Persists fees, cohorts, teaching-assignments, student-records, attendance,
--    timetable, reminders, practicums, terms, orientation, extensions,
--    extension-requests, registration-requests, withdrawals, course-evaluations,
--    enrolments, courses, activity-log, student-progress, and course-messages
--    across Vercel serverless cold starts.
create table if not exists public.lms_state_stores (
  store_key text primary key,
  payload jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create index if not exists lms_state_stores_updated_at_idx
  on public.lms_state_stores (updated_at desc);

-- Enable RLS AND revoke Data API privileges from anon/authenticated so ONLY the
-- Express backend (service_role / supabaseAdmin) can read or mutate app state.
alter table public.lms_state_stores enable row level security;
revoke all on table public.lms_state_stores from anon, authenticated;

-- 2. Additive columns on relational tables (Phases 1-4 alignment)
alter table if exists public.courses
  add column if not exists prerequisite_code text,
  add column if not exists grade_weights jsonb;

alter table if exists public.module_lessons
  add column if not exists is_practice boolean not null default false,
  add column if not exists min_progress_to_unlock integer not null default 0;

alter table if exists public.submissions
  add column if not exists is_practice boolean not null default false,
  add column if not exists pledge_accepted boolean not null default false,
  add column if not exists integrity_flagged boolean not null default false,
  add column if not exists integrity_flag_reason text;

alter table if exists public.peer_reviews
  add column if not exists rubric_scores jsonb,
  add column if not exists rubric_percent integer;

alter table if exists public.enrolments
  add column if not exists term_code text,
  add column if not exists withdrawn_at timestamptz;

do $$
begin
  if exists (
    select 1 from information_schema.table_constraints
    where table_schema = 'public'
      and table_name = 'enrolments'
      and constraint_name = 'enrolments_status_check'
  ) then
    alter table public.enrolments drop constraint enrolments_status_check;
  end if;
  if exists (
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'enrolments'
  ) then
    alter table public.enrolments
      add constraint enrolments_status_check
      check (status in ('active', 'completed', 'dropped', 'removed', 'withdrawn'));
  end if;
end $$;

-- 3. Fix RLS role policies to read app_metadata (never user_metadata or top-level JWT role)
do $$
begin
  if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'transcript_records') then
    drop policy if exists "Admins manage transcript records" on public.transcript_records;
    create policy "Admins manage transcript records" on public.transcript_records
      for all to authenticated
      using ((select auth.jwt() -> 'app_metadata' ->> 'role') in ('admin', 'super_admin'))
      with check ((select auth.jwt() -> 'app_metadata' ->> 'role') in ('admin', 'super_admin'));
  end if;

  if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'courses') then
    drop policy if exists "Admins manage courses" on public.courses;
    create policy "Admins manage courses" on public.courses
      for all to authenticated
      using ((select auth.jwt() -> 'app_metadata' ->> 'role') in ('admin', 'super_admin'))
      with check ((select auth.jwt() -> 'app_metadata' ->> 'role') in ('admin', 'super_admin'));
  end if;

  if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'submissions') then
    drop policy if exists "Admins manage submissions" on public.submissions;
    create policy "Admins manage submissions" on public.submissions
      for all to authenticated
      using ((select auth.jwt() -> 'app_metadata' ->> 'role') in ('teacher', 'admin', 'super_admin'))
      with check ((select auth.jwt() -> 'app_metadata' ->> 'role') in ('teacher', 'admin', 'super_admin'));
  end if;
end $$;
