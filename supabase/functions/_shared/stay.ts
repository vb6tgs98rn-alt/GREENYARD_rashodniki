/*!
 * Green Yard / Расходники — проприетарное ПО.
 * Copyright (c) 2026 Гусейнов Давид. Все права защищены.
 */
// stay.ts — даты проживания вместо номера брони в сообщениях менеджеру.
// Номер брони пользователю не показываем: только «проживание 20.11–22.11».

/** «20.11–22.11» (год добавляется, если проживание не в текущем году или переходит через год). */
export function stayRange(begin: string | null | undefined, end: string | null | undefined): string {
  const a = String(begin || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  const b = String(end || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!a && !b) return "";
  const nowY = String(new Date().getUTCFullYear());
  const fmt = (m: RegExpMatchArray, withYear: boolean) => `${m[3]}.${m[2]}${withYear ? "." + m[1].slice(2) : ""}`;
  if (a && b) {
    const y = a[1] !== b[1] || a[1] !== nowY;
    return `${fmt(a, y)}–${fmt(b, y)}`;
  }
  const one = (a || b)!;
  return (a ? "с " : "до ") + fmt(one, one[1] !== nowY);
}

/** «проживание 20.11–22.11» или «проживание без дат». */
export function stayText(begin: string | null | undefined, end: string | null | undefined): string {
  const r = stayRange(begin, end);
  return r ? `проживание ${r}` : "проживание без дат";
}

/** Даты проживания по номеру брони (rc_bookings). При ошибке — «проживание без дат». */
export async function stayTextById(sb: any, bookingId: unknown, userId?: string | null): Promise<string> {
  if (bookingId == null || bookingId === "") return "проживание без дат";
  try {
    let q = sb.from("rc_bookings").select("begin_date, end_date").eq("booking_id", Number(bookingId));
    if (userId) q = q.eq("user_id", userId);
    const { data } = await q.limit(1).maybeSingle();
    return stayText(data?.begin_date, data?.end_date);
  } catch (_e) {
    return "проживание без дат";
  }
}
