/*!
 * Green Yard / Расходники — проприетарное ПО.
 * Copyright (c) 2026 Гусейнов Давид. Все права защищены.
 */
// stay.js — даты проживания вместо номера брони в интерфейсе.
// Номер брони пользователю не показываем: только «20.11–22.11».
import { getSupabaseClient } from './supabase-client.js';

/** «20.11–22.11»; год добавляется, если проживание не в текущем году или переходит через год. */
export function stayRange(begin, end) {
  const a = String(begin || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  const b = String(end || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!a && !b) return '';
  const nowY = String(new Date().getFullYear());
  const fmt = (m, y) => `${m[3]}.${m[2]}${y ? '.' + m[1].slice(2) : ''}`;
  if (a && b) {
    const y = a[1] !== b[1] || a[1] !== nowY;
    return `${fmt(a, y)}–${fmt(b, y)}`;
  }
  const one = a || b;
  return (a ? 'с ' : 'до ') + fmt(one, one[1] !== nowY);
}

/** Map(booking_id → «20.11–22.11») по списку номеров броней. Ошибки не пробрасывает. */
export async function fetchStays(bookingIds) {
  const ids = [...new Set((bookingIds || []).filter(x => x != null && x !== '').map(x => Number(x)).filter(Number.isFinite))];
  const out = new Map();
  if (!ids.length) return out;
  try {
    const { data, error } = await getSupabaseClient().from('rc_bookings').select('booking_id, begin_date, end_date').in('booking_id', ids);
    if (error) { console.warn('[stay]', error.message); return out; }
    for (const r of data || []) {
      const s = stayRange(r.begin_date, r.end_date);
      if (s) out.set(String(r.booking_id), s);
    }
  } catch (e) { console.warn('[stay]', e); }
  return out;
}
