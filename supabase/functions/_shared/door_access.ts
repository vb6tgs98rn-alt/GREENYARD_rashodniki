/*!
 * Green Yard / Расходники — проприетарное ПО.
 * Copyright (c) 2026 Гусейнов Давид. Все права защищены.
 */
// door_access.ts — разрешён ли доступ в квартиру в момент открытия двери (01.12.2026).
//
// Разрешено, если есть хотя бы одно основание:
//   • временное разрешение владельца (door_access_grants) — точно с начала до конца;
//   • проживание (rc_bookings, только status='booked'): от дня заезда «время заезда − 2 ч»
//     до дня выезда «время выезда + 1 ч». Все дни внутри проживания — разрешены;
//   • уборка (cleanings, кроме отменённых и отклонённых): со времени уборки − 1 ч на 5 ч,
//     без времени — от «выезд − 1 ч» до «заезд + 1 ч»; отметка «на месте» разрешает
//     с on_site − 30 мин до «выполнена» + 30 мин (без «выполнена» — до 8 ч после прихода).
// Время заезда/выезда: из брони → из инструкции квартиры → 14:00 / 12:00.
// Всё считается в часовом поясе устройства. Ошибка чтения расписания → «unavailable»,
// это отдельный результат, а не «разрешено» и не «тревога».

import { stayRange } from "./stay.ts";

export type AccessVerdict = {
  verdict: "allowed" | "suspicious" | "unavailable";
  basis: string;
};

export type DeviceRow = {
  id: string;
  user_id: string;
  apartment_id: string;
  schedule_mode: string;
  tz: string;
};

const DEF_CHECKIN = 14 * 60;
const DEF_CHECKOUT = 12 * 60;
const H = 3600_000;
const M = 60_000;

/** «14:00», «14:00:00», «14» → минуты от полуночи; иначе null. */
export function parseHm(v: unknown): number | null {
  const m = String(v ?? "").trim().match(/^(\d{1,2})(?::(\d{2}))?/);
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2] || 0);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

/** Смещение часового пояса (мс) в момент utcMs. */
function tzOffset(utcMs: number, tz: string): number {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(new Date(utcMs))) p[x.type] = x.value;
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** Местные дата (YYYY-MM-DD) + минуты → UTC мс. */
export function localToUtc(date: string, minutes: number, tz: string): number {
  const [y, mo, d] = date.split("-").map(Number);
  const guess = Date.UTC(y, mo - 1, d, 0, 0, 0) + minutes * M;
  let off = tzOffset(guess, tz);
  let utc = guess - off;
  const off2 = tzOffset(utc, tz);
  if (off2 !== off) utc = guess - off2;
  return utc;
}

/** Местная дата YYYY-MM-DD для момента utcMs. */
export function localDate(utcMs: number, tz: string): string {
  return new Date(utcMs + tzOffset(utcMs, tz)).toISOString().slice(0, 10);
}

function addDays(iso: string, n: number): string {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** «01.12 03:14» в часовом поясе устройства. */
export function fmtLocal(utcMs: number, tz: string, withDate = true): string {
  const f = new Intl.DateTimeFormat("ru-RU", {
    timeZone: tz, hourCycle: "h23", hour: "2-digit", minute: "2-digit",
    ...(withDate ? { day: "2-digit", month: "2-digit" } : {}),
  });
  return f.format(new Date(utcMs)).replace(",", "");
}

export function tzLabel(tz: string): string {
  return tz === "Europe/Moscow" ? "МСК" : tz;
}

/** Квартира из app_state: название и ID объекта RealtyCalendar. */
export async function loadApartment(sb: any, userId: string, apartmentId: string):
  Promise<{ name: string; realtyId: number | null } | null> {
  const { data, error } = await sb.from("app_state").select("apartments:state->apartments").eq("user_id", userId).maybeSingle();
  if (error) throw new Error("app_state: " + error.message);
  const list = Array.isArray(data?.apartments) ? data.apartments : [];
  const apt = list.find((a: any) => String(a?.id) === String(apartmentId));
  if (!apt) return null;
  const rid = Number(apt?.externalIds?.realtyCalendarUnitId);
  return { name: String(apt.name || "Квартира").trim(), realtyId: Number.isFinite(rid) && rid > 0 ? rid : null };
}

/**
 * Проверка доступа в момент atMs. Не бросает исключений: любая ошибка чтения
 * расписания → verdict "unavailable" с причиной.
 */
export async function checkAccess(sb: any, dev: DeviceRow, atMs: number): Promise<AccessVerdict> {
  const tz = dev.tz || "Europe/Moscow";
  const atIso = new Date(atMs).toISOString();
  try {
    // 1. Временное разрешение владельца.
    const { data: grants, error: gErr } = await sb.from("door_access_grants")
      .select("starts_at, ends_at, note")
      .eq("device_id", dev.id).eq("user_id", dev.user_id)
      .is("cancelled_at", null)
      .lte("starts_at", atIso).gt("ends_at", atIso)
      .limit(1);
    if (gErr) throw new Error("разрешения: " + gErr.message);
    if (grants && grants.length) {
      const g = grants[0];
      const note = g.note ? ` (${String(g.note).slice(0, 60)})` : "";
      return { verdict: "allowed", basis: `Разрешение владельца до ${fmtLocal(Date.parse(g.ends_at), tz)}${note}` };
    }

    if (dev.schedule_mode === "manual") {
      return { verdict: "suspicious", basis: "Нет временного разрешения владельца (квартира без броней)" };
    }

    const apt = await loadApartment(sb, dev.user_id, dev.apartment_id);
    if (!apt) return { verdict: "unavailable", basis: "Квартира не найдена в приложении" };
    if (!apt.realtyId) return { verdict: "unavailable", basis: "Квартира не связана с RealtyCalendar — брони неизвестны" };

    const day = localDate(atMs, tz);

    // Время заезда/выезда из инструкции квартиры.
    const { data: gi, error: giErr } = await sb.from("guest_instructions")
      .select("checkin_from, checkout_until")
      .eq("user_id", dev.user_id).eq("apartment_id", dev.apartment_id).maybeSingle();
    if (giErr) throw new Error("инструкция: " + giErr.message);
    const aptIn = parseHm(gi?.checkin_from) ?? DEF_CHECKIN;
    const aptOut = parseHm(gi?.checkout_until) ?? DEF_CHECKOUT;

    // 2. Проживание. Берём брони, которые могут накрывать момент (±1 день на буферы).
    const { data: bks, error: bErr } = await sb.from("rc_bookings")
      .select("booking_id, begin_date, end_date, checkin_time, checkout_time, client_fio, status")
      .eq("user_id", dev.user_id).eq("realty_id", apt.realtyId).eq("status", "booked")
      .lte("begin_date", addDays(day, 1)).gte("end_date", addDays(day, -1));
    if (bErr) throw new Error("брони: " + bErr.message);
    for (const b of bks || []) {
      const cin = parseHm(b.checkin_time) ?? aptIn;
      const cout = parseHm(b.checkout_time) ?? aptOut;
      const from = localToUtc(b.begin_date, cin, tz) - 2 * H;
      const to = localToUtc(b.end_date, cout, tz) + 1 * H;
      if (atMs >= from && atMs <= to) {
        return { verdict: "allowed", basis: `Проживание ${stayRange(b.begin_date, b.end_date)}` };
      }
    }

    // 3. Уборка (сегодня или вчера — для поздних уборок после полуночи).
    const { data: cls, error: cErr } = await sb.from("cleanings")
      .select("scheduled_date, scheduled_time, status, on_site_at, completed_at")
      .eq("user_id", dev.user_id).eq("realty_id", apt.realtyId)
      .not("status", "in", "(cancelled,declined)")
      .gte("scheduled_date", addDays(day, -1)).lte("scheduled_date", day);
    if (cErr) throw new Error("уборки: " + cErr.message);
    for (const c of cls || []) {
      const done = c.completed_at ? Date.parse(c.completed_at) : null;
      if (c.on_site_at) {
        const s = Date.parse(c.on_site_at) - 30 * M;
        const e = (done ?? Date.parse(c.on_site_at) + 8 * H) + 30 * M;
        if (atMs >= s && atMs <= e) return { verdict: "allowed", basis: `Уборка ${ddmm(c.scheduled_date)} (горничная на месте)` };
      }
      const t = parseHm(c.scheduled_time);
      let s: number, e: number;
      if (t != null) {
        s = localToUtc(c.scheduled_date, t, tz) - 1 * H;
        e = localToUtc(c.scheduled_date, t, tz) + 5 * H;
      } else {
        s = localToUtc(c.scheduled_date, aptOut, tz) - 1 * H;
        e = localToUtc(c.scheduled_date, aptIn, tz) + 1 * H;
        if (e <= s) e = s + 5 * H;
      }
      if (done != null) e = Math.min(e, done + 30 * M);
      if (atMs >= s && atMs <= e) return { verdict: "allowed", basis: `Уборка ${ddmm(c.scheduled_date)}` };
    }

    return { verdict: "suspicious", basis: "Нет проживания, уборки или разрешения владельца" };
  } catch (e) {
    console.error("[door] checkAccess:", e);
    return { verdict: "unavailable", basis: "Не удалось прочитать расписание: " + String((e as any)?.message || e).slice(0, 120) };
  }
}

function ddmm(iso: string): string {
  const m = String(iso || "").match(/^\d{4}-(\d{2})-(\d{2})/);
  return m ? `${m[2]}.${m[1]}` : String(iso || "");
}
