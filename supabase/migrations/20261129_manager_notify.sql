-- Уведомления менеджеру (29.11.2026): бот горничных для менеджера, журнал против дублей,
-- отметка переноса уборки.

-- Чаты менеджера, подключённые к боту горничных (по аккаунту — изоляция данных).
create table if not exists public.manager_bot_links (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  bot text not null default 'maid' check (bot in ('maid')),
  channel text not null check (channel in ('telegram', 'max', 'whatsapp')),
  chat_id text not null,
  created_at timestamptz not null default now(),
  unique (user_id, bot, channel, chat_id)
);
create index if not exists manager_bot_links_chat_idx on public.manager_bot_links (bot, channel, chat_id);
alter table public.manager_bot_links enable row level security;
drop policy if exists manager_bot_links_select_own on public.manager_bot_links;
create policy manager_bot_links_select_own on public.manager_bot_links
  for select to authenticated using (user_id = auth.uid());
drop policy if exists manager_bot_links_delete_own on public.manager_bot_links;
create policy manager_bot_links_delete_own on public.manager_bot_links
  for delete to authenticated using (user_id = auth.uid());

-- Одноразовые ссылки для подключения (только сервер, без политик).
create table if not exists public.manager_bot_link_tokens (
  token text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  bot text not null default 'maid',
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
alter table public.manager_bot_link_tokens enable row level security;

-- Журнал отправленных уведомлений: одно событие — одно сообщение (только сервер).
create table if not exists public.manager_notify_log (
  user_id uuid not null references auth.users(id) on delete cascade,
  key text not null,
  payload jsonb,
  created_at timestamptz not null default now(),
  primary key (user_id, key)
);
create index if not exists manager_notify_log_created_idx on public.manager_notify_log (created_at);
alter table public.manager_notify_log enable row level security;

-- Дата уборки до переноса: менеджеру пишем только ответ горничной на перенос.
alter table public.cleanings add column if not exists rescheduled_from date;

-- Права (в проекте не выдаются по умолчанию).
grant select, insert, update, delete on public.manager_bot_links, public.manager_bot_link_tokens, public.manager_notify_log to service_role;
grant select, delete on public.manager_bot_links to authenticated;
notify pgrst, 'reload schema';
