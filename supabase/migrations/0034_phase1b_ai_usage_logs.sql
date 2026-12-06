-- Phase 1B: Persistent AI Usage & Cost Telemetry Table
create table if not exists public.ai_usage_logs (
  id uuid primary key default gen_random_uuid(),
  client_name text,
  feature text not null,
  model text not null,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  cache_read_tokens integer not null default 0,
  cache_creation_tokens integer not null default 0,
  estimated_cost_usd numeric(10, 6) not null default 0,
  duration_ms integer not null default 0,
  status text not null default 'ok',
  error_message text,
  user_email text,
  created_at timestamptz not null default now()
);

create index if not exists idx_ai_usage_logs_created_at
  on public.ai_usage_logs (created_at desc);

create index if not exists idx_ai_usage_logs_feature_created
  on public.ai_usage_logs (feature, created_at desc);

create index if not exists idx_ai_usage_logs_client_created
  on public.ai_usage_logs (client_name, created_at desc);

alter table public.ai_usage_logs enable row level security;
alter table public.ai_usage_logs force row level security;

revoke all on table public.ai_usage_logs from public, anon, authenticated;
grant all on table public.ai_usage_logs to postgres, service_role;
