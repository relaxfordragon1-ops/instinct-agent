-- Instinct agent storage.
-- One row per chat session, with its messages, memories and tasks.
-- Written for the Supabase SQL editor: safe to run twice.

create table if not exists public.instinct_sessions (
  id          text primary key,
  created_at  timestamptz not null default now(),
  provider    text not null default 'groq',
  model       text
);

create table if not exists public.instinct_messages (
  id          bigserial primary key,
  session_id  text not null references public.instinct_sessions(id) on delete cascade,
  role        text not null,
  content     text not null,
  meta        jsonb not null default '{}'::jsonb,
  at          timestamptz not null default now()
);
create index if not exists instinct_messages_session_idx on public.instinct_messages(session_id, id);

create table if not exists public.instinct_memories (
  id          text primary key,
  session_id  text not null references public.instinct_sessions(id) on delete cascade,
  fact        text not null,
  at          timestamptz not null default now()
);
create index if not exists instinct_memories_session_idx on public.instinct_memories(session_id);

create table if not exists public.instinct_tasks (
  id          text primary key,
  session_id  text not null references public.instinct_sessions(id) on delete cascade,
  title       text not null,
  due         date,
  notes       text,
  status      text not null default 'open',
  created_at  timestamptz not null default now(),
  done_at     timestamptz
);
create index if not exists instinct_tasks_session_idx on public.instinct_tasks(session_id);

-- Row level security.
-- The service_role key bypasses RLS; the anon role (publishable key) is allowed
-- read/write so the app can also run with the publishable key alone.
alter table public.instinct_sessions enable row level security;
alter table public.instinct_messages enable row level security;
alter table public.instinct_memories enable row level security;
alter table public.instinct_tasks enable row level security;

do $$
declare t text;
begin
  foreach t in array array['instinct_sessions','instinct_messages','instinct_memories','instinct_tasks']
  loop
    execute format('drop policy if exists %I on public.%I', 'instinct_' || t || '_anon', t);
    execute format(
      'create policy %I on public.%I for all to anon, authenticated using (true) with check (true)',
      'instinct_' || t || '_anon', t
    );
  end loop;
end $$;
