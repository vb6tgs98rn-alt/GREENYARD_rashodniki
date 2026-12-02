/*!
 * Green Yard / Расходники — проприетарное ПО.
 * Copyright (c) 2026 Гусейнов Давид. Все права защищены.
 *
 * Копирование, распространение, переработка и обратная разработка
 * (reverse engineering) запрещены без письменного разрешения правообладателя.
 * Условия: см. файл LICENSE. Нарушение влечёт ответственность по ст. 1252,
 * 1301 ГК РФ.
 */
/**
 * config.js — конфигурация приложения Green Yard.
 * Если когда-нибудь добавите сборщик с env — замените на import.meta.env.VITE_*.
 */
// На российском посреднике (a-smena.ru) запросы к Supabase идут через тот же домен:
// nginx проксирует /rest, /auth, /functions, /storage, /realtime на supabase.co.
const SUPABASE_DIRECT_URL = 'https://wpwuxcxmtvdxftqrrxuu.supabase.co';
const PROXY_HOSTS = ['a-smena.ru', 'www.a-smena.ru'];
export const SUPABASE_URL = (typeof location !== 'undefined' && PROXY_HOSTS.includes(location.hostname))
  ? location.origin
  : SUPABASE_DIRECT_URL;
export const SUPABASE_ANON_KEY = 'sb_publishable_Wz2pHnvpDP0GcWZnWUOoGw_ETW8-v59';

/** Имя таблицы для хранения состояний пользователей (соответствует SQL: public.app_state) */
export const USER_STATES_TABLE = 'app_state';

/** Ключ localStorage для автосохранения */
export const LOCAL_STORAGE_KEY = 'green-yard-refactor-v2';
