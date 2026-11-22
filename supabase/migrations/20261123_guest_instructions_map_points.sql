-- Дополнительные точки на карте для инструкции гостю (парковка, магазин и т. п.).
-- Формат: [{ "label": "Парковка", "lat": 55.75, "lng": 37.61 }, ...]
-- Точка входа в дом по-прежнему хранится в geo_lat / geo_lng.
alter table public.guest_instructions
  add column if not exists map_points jsonb;

alter table public.guest_instructions
  drop constraint if exists guest_instructions_map_points_array;
alter table public.guest_instructions
  add constraint guest_instructions_map_points_array
  check (map_points is null or jsonb_typeof(map_points) = 'array');

comment on column public.guest_instructions.map_points is
  'Дополнительные точки на карте: массив {label, lat, lng}. Вход в дом — geo_lat/geo_lng.';
