-- Датчик двери (01.12.2026): ESP32 + Xiaomi MCCGQ02HL → функция door-sensor.
-- Тревога о подозрительном открытии, если контроль включён и нет разрешённого доступа
-- (проживание, уборка, временное разрешение владельца). Журнал хранится 48 часов.
-- Изоляция: всё привязано к user_id; браузер видит только свои строки, токен устройства — никогда.

-- Устройства (одно действующее на квартиру).
create table if not exists public.door_devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  apartment_id text not null,
  name text not null default 'Входная дверь',
  control_enabled boolean not null default true,
  -- rc — по броням и уборкам; manual — только временные разрешения (квартира без броней).
  schedule_mode text not null default 'rc' check (schedule_mode in ('rc', 'manual')),
  tz text not null default 'Europe/Moscow',
  revoked_at timestamptz,
  -- Связь с ESP32 и последнее состояние.
  link_state text not null default 'never' check (link_state in ('never', 'online', 'offline')),
  last_seen_at timestamptz,
  offline_since timestamptz,
  offline_notified boolean not null default false,
  link_notified_at timestamptz,
  last_sensor_at timestamptz,
  last_state text check (last_state in ('open', 'closed', 'left_open')),
  last_state_at timestamptz,
  battery smallint,
  fw text,
  rssi smallint,
  boot_id text,
  -- Текущая серия тревог (антиспам).
  alarm_started_at timestamptz,
  alarm_last_open_at timestamptz,
  alarm_count integer not null default 0,
  alarm_reported integer not null default 0,
  alarm_last_sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists door_devices_active_apt_uq
  on public.door_devices (user_id, apartment_id) where revoked_at is null;
alter table public.door_devices enable row level security;
drop policy if exists door_devices_select_own on public.door_devices;
create policy door_devices_select_own on public.door_devices
  for select to authenticated using (user_id = auth.uid());
drop policy if exists door_devices_update_own on public.door_devices;
create policy door_devices_update_own on public.door_devices
  for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Хеш токена устройства (только сервер, без политик).
create table if not exists public.door_device_secrets (
  device_id uuid primary key references public.door_devices(id) on delete cascade,
  token_hash text not null unique,
  created_at timestamptz not null default now()
);
alter table public.door_device_secrets enable row level security;

-- Временные разрешения владельца (мастер, свой визит и т. п.).
create table if not exists public.door_access_grants (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id uuid not null references public.door_devices(id) on delete cascade,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  note text,
  cancelled_at timestamptz,
  created_at timestamptz not null default now(),
  check (ends_at > starts_at),
  check (ends_at - starts_at <= interval '14 days')
);
create index if not exists door_access_grants_dev_idx on public.door_access_grants (device_id, ends_at);
alter table public.door_access_grants enable row level security;
drop policy if exists door_grants_select_own on public.door_access_grants;
create policy door_grants_select_own on public.door_access_grants
  for select to authenticated using (user_id = auth.uid());
drop policy if exists door_grants_insert_own on public.door_access_grants;
create policy door_grants_insert_own on public.door_access_grants
  for insert to authenticated with check (
    user_id = auth.uid()
    and exists (select 1 from public.door_devices d where d.id = device_id and d.user_id = auth.uid())
  );
drop policy if exists door_grants_update_own on public.door_access_grants;
create policy door_grants_update_own on public.door_access_grants
  for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Журнал событий (48 часов).
create table if not exists public.door_events (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id uuid not null references public.door_devices(id) on delete cascade,
  uid text not null,
  kind text not null check (kind in ('open', 'closed', 'left_open', 'reset', 'link_lost', 'link_restored')),
  sensor_counter bigint,
  event_at timestamptz not null,
  received_at timestamptz not null default now(),
  late boolean not null default false,
  verdict text not null default 'info'
    check (verdict in ('allowed', 'suspicious', 'unavailable', 'control_off', 'info')),
  basis text,
  notify_status text not null default 'none'
    check (notify_status in ('none', 'sent', 'series', 'failed', 'limited')),
  unique (device_id, uid)
);
create index if not exists door_events_dev_time_idx on public.door_events (device_id, event_at desc);
create index if not exists door_events_received_idx on public.door_events (received_at);
alter table public.door_events enable row level security;
drop policy if exists door_events_select_own on public.door_events;
create policy door_events_select_own on public.door_events
  for select to authenticated using (user_id = auth.uid());

-- Права (в проекте не выдаются по умолчанию). Браузер меняет только свои настройки и разрешения.
grant select, insert, update, delete on public.door_devices, public.door_device_secrets,
  public.door_access_grants, public.door_events to service_role;
grant select on public.door_devices, public.door_access_grants, public.door_events to authenticated;
grant update (name, control_enabled, schedule_mode, updated_at) on public.door_devices to authenticated;
grant insert (user_id, device_id, starts_at, ends_at, note) on public.door_access_grants to authenticated;
grant update (cancelled_at) on public.door_access_grants to authenticated;

-- Секрет фоновой проверки (генерируется в БД, в репозитории его нет).
insert into public.cron_config (key, secret, updated_at)
values ('door_tick', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), now())
on conflict (key) do nothing;

-- Каждые 5 минут: потеря связи, завершение серий тревог.
select cron.unschedule('door-sensor-tick') where exists (select 1 from cron.job where jobname = 'door-sensor-tick');
select cron.schedule('door-sensor-tick', '*/5 * * * *', $cron$
  select net.http_post(
    url := 'https://wpwuxcxmtvdxftqrrxuu.supabase.co/functions/v1/door-sensor/tick',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select secret from public.cron_config where key = 'door_tick')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
$cron$);

-- Каждый час: удаляем журнал старше 48 часов и прошедшие разрешения старше 7 дней.
select cron.unschedule('door-events-cleanup') where exists (select 1 from cron.job where jobname = 'door-events-cleanup');
select cron.schedule('door-events-cleanup', '17 * * * *', $cron$
  delete from public.door_events where received_at < now() - interval '48 hours';
  delete from public.door_access_grants where ends_at < now() - interval '7 days';
$cron$);

notify pgrst, 'reload schema';
