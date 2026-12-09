-- ============================================================================
-- Pastors LMS (Intentional Discipleship Africa) — Tier 2 Row-Level Scale Schema
-- Moves high-write operational tables (fees, attendance, cohorts, teacher
-- assignments, live sessions, practicums) to dedicated atomic Postgres rows
-- to eliminate concurrent last-write-wins overwrites at 200–10,000+ pastors.
--
-- Run ONCE in Supabase SQL Editor (safe & idempotent).
-- ============================================================================

-- 1. Cohorts
create table if not exists public.cohorts (
  id text primary key,
  code text unique not null,
  name text not null,
  location text not null default 'East Africa',
  created_at timestamptz not null default now()
);

alter table public.cohorts enable row level security;
revoke all on table public.cohorts from anon, authenticated;

-- 2. Teacher-to-Subject-per-Cohort Assignments
create table if not exists public.teaching_assignments (
  id text primary key,
  course_id bigint not null,
  course_code text,
  cohort_id text not null,
  term_code text not null default 'AY2027-T1',
  teacher_username text not null,
  teacher_name text,
  role text not null default 'lead' check (role in ('lead', 'assistant')),
  start_date date,
  end_date date,
  assigned_by text,
  created_at timestamptz not null default now()
);

create index if not exists teaching_assignments_course_cohort_idx
  on public.teaching_assignments (course_id, cohort_id, term_code);
create index if not exists teaching_assignments_teacher_idx
  on public.teaching_assignments (teacher_username);

alter table public.teaching_assignments enable row level security;
revoke all on table public.teaching_assignments from anon, authenticated;

-- 3. Student Fee Accounts (atomic per-student row; prevents duplicate M-Pesa codes at DB level)
create table if not exists public.fee_accounts (
  username text primary key,
  student_id text,
  student_name text,
  status text not null default 'unpaid' check (status in ('unpaid', 'pending', 'paid', 'exempt', 'blocked')),
  amount_due text not null default 'KES 2,000',
  term_code text not null default 'AY2027-T1',
  payment_method text,
  payment_reference text,
  submitted_at timestamptz,
  verified_at timestamptz,
  verified_by text,
  admin_note text,
  history jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);

create index if not exists fee_accounts_status_idx
  on public.fee_accounts (status);
create unique index if not exists fee_accounts_unique_ref_idx
  on public.fee_accounts (upper(payment_reference))
  where payment_reference is not null and payment_reference <> '';

alter table public.fee_accounts enable row level security;
revoke all on table public.fee_accounts from anon, authenticated;

-- 4. Online Attendance Records (atomic per student + course + session)
create table if not exists public.attendance_records (
  id text primary key,
  course_id bigint not null,
  course_code text,
  course_title text,
  session_id text not null,
  session_title text,
  session_date date not null,
  term_code text,
  student_username text not null,
  student_id text,
  student_name text,
  status text not null check (status in ('present', 'late', 'excused', 'absent')),
  note text,
  recorded_by text,
  recorded_at timestamptz not null default now(),
  updated_by text,
  updated_at timestamptz,
  unique (student_username, course_id, session_id)
);

create index if not exists attendance_records_course_date_idx
  on public.attendance_records (course_id, session_date desc);
create index if not exists attendance_records_student_idx
  on public.attendance_records (student_username);

alter table public.attendance_records enable row level security;
revoke all on table public.attendance_records from anon, authenticated;

-- 5. Live Session Timetable
create table if not exists public.live_sessions (
  id text primary key,
  course_id bigint not null,
  course_code text,
  course_title text,
  term_code text,
  title text not null,
  session_date date not null,
  start_time text not null,
  end_time text not null,
  mode text not null default 'Zoom / Online',
  venue_or_link text,
  lecturer_username text,
  lecturer_name text,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz
);

create index if not exists live_sessions_course_date_idx
  on public.live_sessions (course_id, session_date, start_time);

alter table public.live_sessions enable row level security;
revoke all on table public.live_sessions from anon, authenticated;

-- 6. Ministry Practicum Submissions
create table if not exists public.practicum_submissions (
  id text primary key,
  student_username text not null,
  student_id text,
  student_name text,
  course_id bigint not null,
  course_code text,
  course_title text,
  practicum_type text not null check (practicum_type in ('sermon_media', 'church_visit', 'elder_endorsement')),
  title text not null,
  ministry_date date not null,
  location_church text not null,
  hours_served numeric(5,2) not null check (hours_served > 0 and hours_served <= 100),
  hours_approved numeric(5,2) not null default 0 check (hours_approved >= 0 and hours_approved <= 100),
  evidence_url text,
  reflection text not null,
  elder_name text not null,
  elder_phone text not null,
  elder_confirmed boolean not null default false,
  status text not null default 'pending' check (status in ('pending', 'approved', 'needs_revision')),
  reviewer_feedback text,
  reviewer_name text,
  reviewed_at timestamptz,
  submitted_at timestamptz not null default now()
);

create index if not exists practicum_submissions_student_idx
  on public.practicum_submissions (student_username);
create index if not exists practicum_submissions_status_course_idx
  on public.practicum_submissions (status, course_id);

alter table public.practicum_submissions enable row level security;
revoke all on table public.practicum_submissions from anon, authenticated;
