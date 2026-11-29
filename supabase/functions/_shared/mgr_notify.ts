/*!
 * Green Yard / Расходники — проприетарное ПО.
 * Copyright (c) 2026 Гусейнов Давид. Все права защищены.
 */
// mgr_notify.ts — уведомления менеджеру (29.11.2026).
//
// Маршрутизация:
//   • гостевой бот (botProfile "default") — гости, проживание, оплата, залог, договор;
//   • бот горничных (botProfile "maid") — уборки, сообщения горничных, расходники, бельё.
//     Менеджер подключает чат к боту горничных по одноразовой ссылке из приложения
//     (таблица manager_bot_links). Пока не подключил — уведомления идут в гостевой бот.
//
// Единый формат карточки: событие → квартира · даты проживания → гость · откуда бронь → результат.
// Повторы (повторные вебхуки Точки и ОкиДоки) отсекает журнал manager_notify_log (user_id + key).

import { htmlEscape, isChannel, sendMessage, type Btn, type ChannelId, type Recipient } from "./channels.ts";
import { stayRange } from "./stay.ts";
import { paidTochkaSum } from "./tochka_booking.ts";
import { depositAmountFor } from "./tochka_deposit.ts";

// ─── Получатели ──────────────────────────────────────────────────────

/** Получатели в гостевом боте: manager_recipients, иначе старые поля (один адресат). Без дублей. */
export function guestBotRecipients(s: any): Recipient[] {
  const list: Recipient[] = [];
  const seen = new Set<string>();
  const push = (channel: any, chatId: any) => {
    const ch = (isChannel(channel) ? channel : "telegram") as ChannelId;
    const id = chatId == null ? "" : String(chatId).trim();
    if (!id) return;
    const key = `${ch}:${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ channel: ch, chatId: id });
  };
  const raw = Array.isArray(s?.manager_recipients) ? s.manager_recipients : [];
  for (const r of raw) push(r?.channel, r?.chat_id ?? r?.chatId);
  if (list.length === 0) {
    const channel = isChannel(s?.manager_channel) ? s.manager_channel : "telegram";
    const chatId = s?.manager_channel_chat_id
      ?? (channel === "telegram" && s?.manager_tg_chat_id != null ? String(s.manager_tg_chat_id) : null);
    if (chatId) push(channel, chatId);
  }
  return list;
}

/** Чаты менеджера, подключённые к боту горничных (только этого аккаунта). */
export async function maidBotRecipients(sb: any, userId: string): Promise<Recipient[]> {
  const { data, error } = await sb.from("manager_bot_links")
    .select("channel, chat_id")
    .eq("user_id", userId)
    .eq("bot", "maid");
  if (error) { console.error("[mgr] maidBotRecipients:", error.message); return []; }
  const out: Recipient[] = [];
  const seen = new Set<string>();
  for (const r of data || []) {
    if (!isChannel(r.channel) || !r.chat_id) continue;
    const k = `${r.channel}:${r.chat_id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ channel: r.channel, chatId: String(r.chat_id) });
  }
  return out;
}

async function loadSettings(sb: any, userId: string): Promise<any> {
  const { data, error } = await sb.from("manager_settings").select("*").eq("user_id", userId).maybeSingle();
  if (error) console.error("[mgr] loadSettings:", error.message);
  return data;
}

// ─── Журнал (защита от дублей) ───────────────────────────────────────

/** true — ключ записан впервые (можно слать); false — уже было. При ошибке БД разрешаем отправку. */
export async function claimNotice(sb: any, userId: string, key: string, payload: any = null): Promise<boolean> {
  const { data, error } = await sb.from("manager_notify_log")
    .upsert({ user_id: userId, key, payload }, { onConflict: "user_id,key", ignoreDuplicates: true })
    .select("key");
  if (error) { console.error("[mgr] claimNotice:", error.message); return true; }
  return Array.isArray(data) && data.length > 0;
}

export async function releaseNotice(sb: any, userId: string, key: string): Promise<void> {
  await sb.from("manager_notify_log").delete().eq("user_id", userId).eq("key", key);
}

// ─── Отправка ────────────────────────────────────────────────────────

export type NotifyOpts = {
  /** Ключ защиты от дублей: одно и то же событие уходит один раз. */
  key?: string;
  buttons?: Btn[][];
  /** Флаг manager_settings: если он false — не отправляем. */
  flag?: string;
  settings?: any;
};

async function sendAll(rcpts: Recipient[], html: string, profile: "default" | "maid", buttons?: Btn[][]): Promise<number> {
  let ok = 0;
  await Promise.all(rcpts.map(async (to) => {
    try {
      const r = await sendMessage(to, html, { botProfile: profile, buttons });
      if ((r as any)?.ok) ok++;
    } catch (e) {
      console.error(`[mgr] send ${profile} (${to.channel}:${to.chatId}):`, e);
    }
  }));
  return ok;
}

async function deliver(sb: any, userId: string, html: string, bot: "guest" | "maid", opts: NotifyOpts): Promise<number> {
  const settings = opts.settings ?? await loadSettings(sb, userId);
  if (opts.flag && settings?.[opts.flag] === false) return 0;
  if (opts.key && !(await claimNotice(sb, userId, opts.key))) return 0;

  let sent = 0;
  if (bot === "maid") {
    const links = await maidBotRecipients(sb, userId);
    if (links.length) sent = await sendAll(links, html, "maid", opts.buttons);
    // Менеджер ещё не подключил бот горничных (или бот недоступен) — шлём в гостевой, чтобы не потерять.
    if (sent === 0) sent = await sendAll(guestBotRecipients(settings), html, "default", opts.buttons);
  } else {
    sent = await sendAll(guestBotRecipients(settings), html, "default", opts.buttons);
  }
  // Никому не ушло — снимаем отметку, чтобы при повторе события попробовать снова.
  if (sent === 0 && opts.key) await releaseNotice(sb, userId, opts.key);
  return sent;
}

/** Уведомление в гостевой бот (гости, проживание, оплата, залог, договор). */
export function notifyGuestBot(sb: any, userId: string, html: string, opts: NotifyOpts = {}) {
  return deliver(sb, userId, html, "guest", opts);
}

/** Уведомление в бот горничных (уборки, горничные, расходники, бельё). */
export function notifyMaidBot(sb: any, userId: string, html: string, opts: NotifyOpts = {}) {
  return deliver(sb, userId, html, "maid", opts);
}

// ─── Формат карточки ─────────────────────────────────────────────────

const SOURCE_TITLE: Record<string, string> = {
  avito: "Авито",
  "sutochno.ru": "Суточно.ру",
  sutochno: "Суточно.ру",
  cian: "Циан",
  "ostrovok.ru": "Островок",
  ostrovok: "Островок",
  yandextravel: "Яндекс Путешествия",
  bronevik: "Броневик",
  domclick: "ДомКлик",
  otello: "Отелло",
  onetwotrip: "OneTwoTrip",
  manual: "напрямую",
  widget: "сайт",
};

export function sourceTitle(src: string | null | undefined): string {
  const s = String(src || "").trim();
  if (!s) return "";
  return SOURCE_TITLE[s.toLowerCase()] || s;
}

export type Head = { apt?: string | null; stay?: string | null; guest?: string | null; source?: string | null };

/** Шапка по брони: квартира, даты проживания, гость, откуда бронь. */
export async function bookingHead(sb: any, userId: string, bookingId: unknown, guestFallback?: string | null): Promise<Head> {
  if (bookingId == null || bookingId === "") return { guest: guestFallback || null };
  try {
    const { data: bk } = await sb.from("rc_bookings")
      .select("apartment_title, begin_date, end_date, client_fio, source")
      .eq("user_id", userId)
      .eq("booking_id", Number(bookingId))
      .maybeSingle();
    if (!bk) return { guest: guestFallback || null };
    return {
      apt: bk.apartment_title || null,
      stay: stayRange(bk.begin_date, bk.end_date) || null,
      guest: (bk.client_fio && String(bk.client_fio).trim()) || guestFallback || null,
      source: sourceTitle(bk.source) || null,
    };
  } catch (_e) {
    return { guest: guestFallback || null };
  }
}

/**
 * Карточка уведомления (HTML):
 *   <icon> <b>Событие</b>
 *   🏠 Квартира · 20.11–22.11
 *   👤 Гость · Авито
 *   строки результата
 */
export function card(icon: string, title: string, head: Head, lines: Array<string | null | undefined | false> = []): string {
  const out: string[] = [`${icon} <b>${htmlEscape(title)}</b>`];
  const place = [head.apt ? htmlEscape(head.apt) : "", head.stay ? htmlEscape(head.stay) : ""].filter(Boolean).join(" · ");
  if (place) out.push(`🏠 ${place}`);
  const who = [head.guest ? htmlEscape(head.guest) : "", head.source ? htmlEscape(head.source) : ""].filter(Boolean).join(" · ");
  if (who) out.push(`👤 ${who}`);
  const body = lines.filter((l) => typeof l === "string" && l.trim()) as string[];
  if (body.length) out.push(body.join("\n"));
  return out.join("\n");
}

// ─── Итог по проживанию: оплата, залог, договор ─────────────────────

export function rub(n: number): string {
  return Number(n || 0).toLocaleString("ru-RU", { maximumFractionDigits: 2 });
}

const DEPOSIT_DONE = new Set(["held", "capturing", "captured", "released", "expired"]);

export type StayStatus = {
  bk: any;
  pay: { need: boolean; done: boolean; amount: number };
  deposit: { need: boolean; done: boolean; amount: number };
  contract: { need: boolean; done: boolean };
};

/** Что требуется по брони и что уже сделано. */
export async function stayStatus(sb: any, userId: string, bookingId: number | string): Promise<StayStatus | null> {
  const { data: bk } = await sb.from("rc_bookings")
    .select("booking_id, realty_id, status, apartment_title, begin_date, end_date, client_fio, source, amount, prepayment, " +
      "okidoki_link, contract_signed_at, contract_status_internal, manual_paid_at, manual_signed_at, manual_deposit_at")
    .eq("user_id", userId)
    .eq("booking_id", Number(bookingId))
    .maybeSingle();
  if (!bk) return null;
  const { data: ms } = await sb.from("manager_settings")
    .select("tochka_enabled, okidoki_auto_send")
    .eq("user_id", userId)
    .maybeSingle();
  const tochkaOn = !!ms?.tochka_enabled;

  // Оплата: долг без учёта оплат Точки (иначе после оплаты «требования» исчезают).
  const debt = Math.round((Number(bk.amount || 0) - Number(bk.prepayment || 0)) * 100) / 100;
  const paid = tochkaOn && debt > 0 ? await paidTochkaSum(sb, userId, bk.booking_id) : 0;
  const pay = {
    need: tochkaOn && debt > 0,
    done: !!bk.manual_paid_at || paid >= debt - 0.01,
    amount: debt,
  };

  const depAmount = tochkaOn ? await depositAmountFor(sb, userId, bk.realty_id ?? null) : 0;
  let depDone = !!bk.manual_deposit_at;
  if (!depDone && depAmount > 0) {
    const { data: deps } = await sb.from("booking_deposits")
      .select("status").eq("user_id", userId).eq("booking_id", bk.booking_id);
    depDone = (deps || []).some((d: any) => DEPOSIT_DONE.has(String(d.status)));
  }
  const deposit = { need: depAmount > 0, done: depDone, amount: depAmount };

  let contractNeed = !!bk.okidoki_link;
  if (!contractNeed && ms?.okidoki_auto_send && bk.realty_id != null) {
    const { data: tpl } = await sb.from("apartment_contract_templates")
      .select("okidoki_template_id").eq("user_id", userId).eq("realty_id", bk.realty_id).maybeSingle();
    contractNeed = !!tpl?.okidoki_template_id;
  }
  const contract = {
    need: contractNeed,
    done: !!bk.manual_signed_at || !!bk.contract_signed_at || Number(bk.contract_status_internal) === 2,
  };
  return { bk, pay, deposit, contract };
}

function statusLines(st: StayStatus): string[] {
  const l: string[] = [];
  if (st.pay.need) l.push(st.pay.done ? `Оплата ${rub(st.pay.amount)} ₽ ✓` : `Оплата ${rub(st.pay.amount)} ₽ — не оплачено ✗`);
  if (st.deposit.need) l.push(st.deposit.done ? `Залог ${rub(st.deposit.amount)} ₽ ✓` : `Залог ${rub(st.deposit.amount)} ₽ — не внесён ✗`);
  if (st.contract.need) l.push(st.contract.done ? "Договор подписан ✓" : "Договор не подписан ✗");
  return l;
}

/**
 * Проверка «всё ли сделано» по брони.
 *  • mode "event" — после оплаты, залога, подписи: если сделано всё — одно сообщение «Всё оплачено и подписано».
 *  • mode "deadline" — 14:00 дня заезда: если сделано не всё — один частичный итог.
 * Каждое из двух сообщений уходит по брони не больше одного раза.
 */
export async function checkStayDone(sb: any, userId: string, bookingId: number | string, mode: "event" | "deadline" = "event"): Promise<void> {
  try {
    const st = await stayStatus(sb, userId, bookingId);
    if (!st || st.bk.status !== "booked") return;
    const needs = [st.pay, st.deposit, st.contract].filter((x) => x.need);
    const markChecked = () => claimNotice(sb, userId, `stay_partial:${st.bk.booking_id}`, { silent: true });
    if (needs.length === 0) { if (mode === "deadline") await markChecked(); return; }
    const allDone = needs.every((x) => x.done);
    const head: Head = {
      apt: st.bk.apartment_title,
      stay: stayRange(st.bk.begin_date, st.bk.end_date),
      guest: st.bk.client_fio,
      source: sourceTitle(st.bk.source),
    };
    if (allDone) {
      // Если всё сделано к сроку без событий (ручные отметки) — менеджер и так знает, молчим.
      if (mode !== "event") { await markChecked(); return; }
      const parts: string[] = [];
      if (st.pay.need) parts.push("оплачено");
      if (st.deposit.need) parts.push("залог внесён");
      if (st.contract.need) parts.push("договор подписан");
      const title = st.pay.need || st.deposit.need
        ? (st.contract.need ? "Всё оплачено и подписано" : "Всё оплачено")
        : "Договор подписан";
      await notifyGuestBot(sb, userId, card("✅", title, head, statusLines(st)), { key: `stay_done:${st.bk.booking_id}` });
      return;
    }
    if (mode === "deadline") {
      const done: string[] = [];
      const todo: string[] = [];
      if (st.pay.need) (st.pay.done ? done : todo).push(st.pay.done ? "оплачено" : "не оплачено");
      if (st.deposit.need) (st.deposit.done ? done : todo).push(st.deposit.done ? "залог внесён" : "залог не внесён");
      if (st.contract.need) (st.contract.done ? done : todo).push(st.contract.done ? "договор подписан" : "договор не подписан");
      const summary = [done.join(", "), todo.join(", ")].filter(Boolean).join(", но ");
      const title = summary ? summary.charAt(0).toUpperCase() + summary.slice(1) : "Не всё готово к заезду";
      await notifyGuestBot(sb, userId, card("⏰", title, head, statusLines(st)), { key: `stay_partial:${st.bk.booking_id}` });
    }
  } catch (e) {
    console.error("[mgr] checkStayDone:", e);
  }
}

// ─── Время по Москве ─────────────────────────────────────────────────

export function mskNow(ms = Date.now()): { date: string; hour: number; minute: number } {
  const d = new Date(ms + 3 * 3600000);
  return { date: d.toISOString().slice(0, 10), hour: d.getUTCHours(), minute: d.getUTCMinutes() };
}

function addDays(iso: string, n: number): string {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function ddmm(iso: string | null | undefined): string {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}.${m[2]}` : "";
}

function hhmmMsk(ts: string | null | undefined): string {
  if (!ts) return "";
  const d = new Date(Date.parse(ts) + 3 * 3600000);
  return isNaN(d.getTime()) ? "" : d.toISOString().slice(11, 16);
}

/** Начало суток по Москве (UTC ISO). */
function mskDayStartUtc(date: string): string {
  return new Date(Date.parse(date + "T00:00:00Z") - 3 * 3600000).toISOString();
}

// ─── Частичный итог в 14:00 дня заезда ───────────────────────────────

export const STAY_DEADLINE_HOUR = 14;

/** Для всех аккаунтов: брони с заездом сегодня, после 14:00 — частичный итог, если сделано не всё. */
export async function runStayDeadline(sb: any): Promise<number> {
  const now = mskNow();
  if (now.hour < STAY_DEADLINE_HOUR || now.hour >= 23) return 0;
  const { data: bks, error } = await sb.from("rc_bookings")
    .select("user_id, booking_id")
    .eq("status", "booked")
    .eq("begin_date", now.date)
    .limit(500);
  if (error) { console.error("[mgr] runStayDeadline:", error.message); return 0; }
  let n = 0;
  for (const b of bks || []) {
    // Уже отправленный частичный итог или «всё сделано» — пропускаем без лишних запросов.
    const { data: seen } = await sb.from("manager_notify_log").select("key")
      .eq("user_id", b.user_id).in("key", [`stay_partial:${b.booking_id}`, `stay_done:${b.booking_id}`]).limit(1);
    if (seen?.length) continue;
    await checkStayDone(sb, b.user_id, b.booking_id, "deadline");
    n++;
  }
  return n;
}

// ─── Сводка по уборкам в 17:00 (бот горничных) ───────────────────────

export const MAID_DIGEST_HOUR = 17;

type CleanRow = {
  id: string; booking_id: string | null; apartment_title: string | null; maid_id: string | null;
  scheduled_date: string | null; status: string; on_site_at: string | null; completed_at: string | null;
  created_at: string | null; updated_at: string | null;
};

/** Текст сводки по уборкам для одного аккаунта или null, если сообщать нечего. */
export async function buildMaidDigest(sb: any, userId: string, today: string): Promise<string | null> {
  const tomorrow = addDays(today, 1);
  const weekAgo = addDays(today, -7);
  const dayStart = mskDayStartUtc(today);
  const cols = "id, booking_id, apartment_title, maid_id, scheduled_date, status, on_site_at, completed_at, created_at, updated_at";

  const [doneR, openR, tomR, newR, cancR, joinR, maidsR] = await Promise.all([
    sb.from("cleanings").select(cols).eq("user_id", userId).eq("status", "completed").gte("completed_at", dayStart),
    // Не закрыты: дата прошла или сегодня, горничная назначена, но «Завершила» не нажато.
    sb.from("cleanings").select(cols).eq("user_id", userId).in("status", ["accepted", "on_site"])
      .gte("scheduled_date", weekAgo).lte("scheduled_date", today),
    sb.from("cleanings").select(cols).eq("user_id", userId).neq("status", "cancelled").eq("scheduled_date", tomorrow),
    sb.from("cleanings").select(cols).eq("user_id", userId).neq("status", "cancelled").gte("created_at", dayStart).gte("scheduled_date", today),
    sb.from("cleanings").select(cols).eq("user_id", userId).eq("status", "cancelled").gte("updated_at", dayStart).gte("scheduled_date", today),
    sb.from("manager_notify_log").select("payload").eq("user_id", userId).like("key", "maid_joined:%").gte("created_at", dayStart),
    sb.from("maids").select("id, name").eq("user_id", userId),
  ]);
  const names = new Map<string, string>((maidsR.data || []).map((m: any) => [m.id, m.name || "горничная"]));
  const rows = (r: any): CleanRow[] => (r?.data || []) as CleanRow[];
  // Сегодняшние без горничной (ещё не ответили / все отказались).
  const { data: todayFree } = await sb.from("cleanings").select(cols).eq("user_id", userId)
    .in("status", ["pending_response", "declined"]).eq("scheduled_date", today);

  const all = [...rows(doneR), ...rows(openR), ...rows(tomR), ...rows(newR), ...rows(cancR), ...((todayFree || []) as CleanRow[])];
  const bids = [...new Set(all.map((c) => Number(c.booking_id)).filter((n) => Number.isFinite(n) && n > 0))];
  const stays = new Map<number, string>();
  if (bids.length) {
    const { data: bks } = await sb.from("rc_bookings").select("booking_id, begin_date, end_date")
      .eq("user_id", userId).in("booking_id", bids);
    for (const b of bks || []) stays.set(Number(b.booking_id), stayRange(b.begin_date, b.end_date));
  }
  const place = (c: CleanRow) => {
    const s = stays.get(Number(c.booking_id));
    return `${htmlEscape(c.apartment_title || "квартира")}${s ? ` · ${htmlEscape(s)}` : ""}`;
  };
  const maidOf = (c: CleanRow) => (c.maid_id ? htmlEscape(names.get(c.maid_id) || "горничная") : "");

  const sections: string[] = [];
  const problems: string[] = [];
  for (const c of rows(openR)) {
    const when = c.scheduled_date === today ? "сегодня" : ddmm(c.scheduled_date);
    if (c.status === "on_site") {
      problems.push(`• ${place(c)} — ${maidOf(c)} всё ещё «на месте»${c.on_site_at ? ` с ${hhmmMsk(c.on_site_at)}` : ""} (${when})`);
    } else {
      problems.push(`• ${place(c)} — ${maidOf(c)} не отметилась (${when})`);
    }
  }
  for (const c of (todayFree || []) as CleanRow[]) {
    problems.push(`• ${place(c)} — сегодня, горничная не назначена`);
  }
  if (problems.length) sections.push(`⚠️ <b>Проблемы со статусом</b>\n${problems.join("\n")}`);

  const done = rows(doneR).map((c) => `• ${place(c)} — ${maidOf(c) || "горничная"}`);
  if (done.length) sections.push(`✅ <b>Выполнено сегодня</b>\n${done.join("\n")}`);

  const tom = rows(tomR).map((c) =>
    ["accepted", "on_site", "completed"].includes(c.status) && c.maid_id
      ? `• ${place(c)} — ${maidOf(c)}`
      : `• ${place(c)} — <b>без горничной</b>`);
  if (tom.length) sections.push(`📅 <b>Завтра, ${ddmm(tomorrow)}</b>\n${tom.join("\n")}`);

  const fresh = rows(newR).filter((c) => c.scheduled_date !== tomorrow)
    .map((c) => `• ${place(c)} — уборка ${ddmm(c.scheduled_date)}`);
  if (fresh.length) sections.push(`🆕 <b>Новые уборки</b>\n${fresh.join("\n")}`);

  const canc = rows(cancR).map((c) => `• ${place(c)} — была на ${ddmm(c.scheduled_date)}`);
  if (canc.length) sections.push(`❌ <b>Отменены</b>\n${canc.join("\n")}`);

  const joined = (joinR.data || []).map((r: any) => `• ${htmlEscape(r?.payload?.name || "горничная")}${r?.payload?.channel ? ` (${htmlEscape(r.payload.channel)})` : ""}`);
  if (joined.length) sections.push(`👋 <b>Подключились к боту</b>\n${joined.join("\n")}`);

  if (!sections.length) return null;
  return `🧹 <b>Уборки: сводка на ${ddmm(today)}</b>\n\n${sections.join("\n\n")}`;
}

/** Для всех аккаунтов с горничными: одна сводка в день после 17:00. */
export async function runMaidDigest(sb: any, opts: { force?: boolean; userId?: string } = {}): Promise<number> {
  const now = mskNow();
  if (!opts.force && (now.hour < MAID_DIGEST_HOUR || now.hour >= 23)) return 0;
  let users: string[];
  if (opts.userId) users = [opts.userId];
  else {
    const { data } = await sb.from("maids").select("user_id").eq("active", true);
    users = [...new Set<string>((data || []).map((m: any) => String(m.user_id)))];
  }
  let n = 0;
  for (const userId of users) {
    try {
      const key = `maid_digest:${now.date}`;
      if (!opts.force) {
        const { data: seen } = await sb.from("manager_notify_log").select("key").eq("user_id", userId).eq("key", key).limit(1);
        if (seen?.length) continue;
      }
      const html = await buildMaidDigest(sb, userId, now.date);
      if (!html) { if (!opts.force) await claimNotice(sb, userId, key, { empty: true }); continue; }
      const sent = await notifyMaidBot(sb, userId, html, opts.force ? {} : { key });
      if (sent) n++;
    } catch (e) {
      console.error("[mgr] runMaidDigest:", e);
    }
  }
  return n;
}

// ─── Уборки: общие карточки (гостевой бот — старые горничные, бот горничных) ───

/** Шапка карточки по уборке: квартира и даты проживания брони, гость и источник. */
export async function cleaningHead(sb: any, userId: string, c: any): Promise<Head> {
  const h = c?.booking_id ? await bookingHead(sb, userId, c.booking_id) : {};
  if (!h.apt) h.apt = c?.apartment_title || null;
  return h;
}

/**
 * Горничная приняла уборку. Обычное принятие — только в сводку 17:00.
 * Если уборка была перенесена (cleanings.rescheduled_from) — сразу «согласна на перенос».
 */
export async function onCleaningAccepted(sb: any, userId: string, c: any, maidName: string): Promise<void> {
  const from = c?.rescheduled_from;
  if (!from) return;
  const head = await cleaningHead(sb, userId, c);
  await notifyMaidBot(sb, userId, card("✅", `${maidName || "Горничная"} согласна на перенос`, head, [
    `Уборка ${ddmm(from)} → <b>${ddmm(c.scheduled_date)}</b>`,
  ]), { flag: "notify_on_cleaning_response", key: `resched_ok:${c.id}:${c.scheduled_date}` });
  await sb.from("cleanings").update({ rescheduled_from: null }).eq("id", c.id);
}

/** Горничная отказалась от уборки — сразу. */
export async function onCleaningDeclined(sb: any, userId: string, c: any, maidName: string, nobodyLeft: boolean): Promise<void> {
  const head = await cleaningHead(sb, userId, c);
  const when = c?.rescheduled_from
    ? `Уборка <b>${ddmm(c.scheduled_date)}</b> (перенос с ${ddmm(c.rescheduled_from)})`
    : `Уборка <b>${ddmm(c.scheduled_date)}</b>`;
  await notifyMaidBot(sb, userId, card("❌", `${maidName || "Горничная"} не сможет убраться`, head, [
    when,
    nobodyLeft ? "⚠️ Больше никому не предложено — назначьте вручную." : "Предложено другим горничным.",
  ]), { flag: "notify_on_cleaning_response" });
}

/** Горничная подключилась к боту — только в сводку 17:00 (запись в журнале). */
export async function onMaidJoined(sb: any, userId: string, maidId: string, name: string, channel: string): Promise<void> {
  await claimNotice(sb, userId, `maid_joined:${maidId}:${Date.now()}`, { name, channel });
}
