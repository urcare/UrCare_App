-- UrCare: treatment form, master admin, AI plan chats, 1/3-month plans and QR tracking.
-- Run once in the APP's Supabase project (SQL Editor -> New query -> paste -> Run).
-- Only adds new tables. Nothing existing is changed or removed, and running it twice is safe.

create table if not exists public.master_settings (
  key text primary key,
  value jsonb not null default '{}',
  updated_at timestamptz not null default now()
);

create table if not exists public.intake_submissions (
  id uuid primary key,
  urcare_id text not null unique,
  email text not null,
  phone_last10 text,
  full_name text,
  answers jsonb not null default '{}',
  files jsonb not null default '[]',
  form_labels jsonb not null default '{}',
  ai_consent boolean not null default false,
  qr_code text,
  user_id uuid references auth.users(id) on delete set null,
  link_status text not null default 'waiting' check (link_status in ('waiting', 'linked', 'skipped')),
  linked_at timestamptz,
  pending_plan jsonb,
  created_at timestamptz not null default now()
);
create index if not exists intake_submissions_email_idx on public.intake_submissions (email, created_at desc);
create index if not exists intake_submissions_user_idx on public.intake_submissions (user_id);
create index if not exists intake_submissions_created_idx on public.intake_submissions (created_at desc);

create table if not exists public.master_plan_chats (
  id uuid primary key default gen_random_uuid(),
  person_key text not null,
  title text,
  context text not null default '',
  files jsonb not null default '[]',
  messages jsonb not null default '[]',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists master_plan_chats_person_idx on public.master_plan_chats (person_key, updated_at desc);

create table if not exists public.app_plan_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  months int not null check (months between 1 and 24),
  amount_inr int not null default 0,
  method text not null check (method in ('razorpay', 'upi', 'admin')),
  status text not null default 'created' check (status in ('created', 'pending', 'active', 'rejected', 'cancelled')),
  razorpay_order_id text unique,
  razorpay_payment_id text unique,
  utr text,
  receipt_path text,
  starts_at timestamptz,
  ends_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists app_plan_subscriptions_user_idx on public.app_plan_subscriptions (user_id, status, ends_at desc);

create table if not exists public.qr_codes (
  code text primary key,
  label text not null,
  kind text not null default 'other' check (kind in ('kit', 'urcare', 'other')),
  dest text not null default 'choose' check (dest in ('choose', 'form')),
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create table if not exists public.qr_scans (
  id uuid primary key,
  code text not null references public.qr_codes(code) on delete cascade,
  visitor text,
  choice text check (choice in ('website', 'app', 'form')),
  user_id uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists qr_scans_code_idx on public.qr_scans (code, created_at desc);
create index if not exists qr_scans_user_idx on public.qr_scans (user_id);

insert into public.qr_codes (code, label, kind, dest) values
  ('KIT', 'Reversal Kit', 'kit', 'choose'),
  ('URCARE', 'UrCare medicine and general', 'urcare', 'choose'),
  ('FORM', 'Treatment form', 'urcare', 'form')
on conflict (code) do nothing;

-- Locked: only the server (service role) can read or write these tables.
alter table public.master_settings enable row level security;
alter table public.intake_submissions enable row level security;
alter table public.master_plan_chats enable row level security;
alter table public.app_plan_subscriptions enable row level security;
alter table public.qr_codes enable row level security;
alter table public.qr_scans enable row level security;
