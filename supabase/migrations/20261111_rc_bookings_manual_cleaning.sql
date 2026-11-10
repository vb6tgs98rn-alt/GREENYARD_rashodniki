-- Ручная отметка «Уборка назначена» в карточке брони (раздел «Брони»).
-- Меняет только статус в приложении: бот горничным ничего не отправляет,
-- предложение уборки в боте не снимается. Если горничная потом примет уборку
-- в боте, приложение покажет назначение ботом (с чатом), а не ручную отметку.
-- Идемпотентно.
alter table public.rc_bookings
  add column if not exists manual_cleaning_at timestamptz;
comment on column public.rc_bookings.manual_cleaning_at is
  'Менеджер вручную отметил уборку после брони назначенной (горничная найдена вне бота). null — отметки нет';
grant select (manual_cleaning_at) on public.rc_bookings to authenticated;
grant update (manual_cleaning_at) on public.rc_bookings to authenticated;
