/*!
 * Green Yard / Расходники — проприетарное ПО.
 * Copyright (c) 2026 Гусейнов Давид. Все права защищены.
 *
 * Копирование, распространение, переработка и обратная разработка
 * (reverse engineering) запрещены без письменного разрешения правообладателя.
 * Условия: см. файл LICENSE. Нарушение влечёт ответственность по ст. 1252,
 * 1301 ГК РФ.
 */
// =============================================================================
// Supabase Edge Function: realtycalendar-webhook (v5)
// =============================================================================
// Принимает POST от RealtyCalendar, нормализует, сохраняет в rc_bookings.
// v5: при новой брони или изменении дат — создаёт/обновляет уборку в cleanings,
// шлёт уведомление горничным (через TG).
// RC ждёт HTTP 200 — иначе будет ретраить с задержками до 2 суток.
// =============================================================================

// deno-lint-ignore-file no-explicit-any
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.2";
import {
  type Btn,
  type ChannelId,
  htmlEscape,
  isChannel,
  type Recipient,
  sendMessage,
} from "../_shared/channels.ts";
import { ensureBookingPayment, paymentMessage } from "../_shared/tochka_booking.ts";
import { cleaningAddress, cleaningGuestTimes, placeLines } from "../_shared/cleaning_address.ts";
import { cancelNoticeHtml, objectName, cancelKeyboard } from "../_shared/cancel_report.ts";
import { stayText, stayTextById } from "../_shared/stay.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, authorization, apikey",
};

function ok(body: any = { ok: true }, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...corsHeaders },
  });
}

// ─── Отправка сообщений (Telegram / MAX / WhatsApp) ──────────────────────────

/** Получатель-горничная: новый канал, с фолбэком на старое поле Telegram. */
function maidRcpt(m: any): Recipient | null {
  const channel = (isChannel(m?.channel) ? m.channel : "telegram") as ChannelId;
  const chatId = m?.channel_chat_id
    ?? (channel === "telegram" && m?.tg_chat_id != null ? String(m.tg_chat_id) : null);
  return chatId ? { channel, chatId } : null;
}

/** Получатель-менеджер: новый канал, с фолбэком на старое поле Telegram. */
function managerRcpt(s: any): Recipient | null {
  const channel = (isChannel(s?.manager_channel) ? s.manager_channel : "telegram") as ChannelId;
  const chatId = s?.manager_channel_chat_id
    ?? (channel === "telegram" && s?.manager_tg_chat_id != null ? String(s.manager_tg_chat_id) : null);
  return chatId ? { channel, chatId } : null;
}

/** Отправка горничной — через бот горничных (@A_smena_bot). */
async function sendMaid(to: Recipient | null, html: string, buttons?: Btn[][]) {
  if (!to) return null;
  return await sendMessage(to, html, { buttons, botProfile: "maid" });
}

/** Отправка менеджеру — через общий бот (где он сидит). */
async function sendManager(to: Recipient | null, html: string, buttons?: Btn[][]) {
  if (!to) return null;
  return await sendMessage(to, html, { buttons, botProfile: "default" });
}

/** Уведомление об уборке всем получателям-менеджерам (дублируется во все каналы). */
async function sendManagerAll(ms: any, html: string) {
  for (const to of managerRecipientsAll(ms)) {
    try { await sendManager(to, html); }
    catch (e) { console.error("[rc-webhook] manager notify failed:", e); }
  }
}

/** Сегодняшняя дата по Москве (YYYY-MM-DD). */
function mskTodayIso(): string {
  return new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
}

// Формат даты дд.ММ.гггг
function fmtDate(iso: string | null): string {
  if (!iso) return "?";
  const d = new Date(iso);
  if (isNaN(+d)) return String(iso);
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const yy = d.getUTCFullYear();
  return `${dd}.${mm}.${yy}`;
}

// ─── Уборки ──────────────────────────────────────────────────────────────────

/** Сохраняем исходящее сообщение бота в чат менеджер↔горничная (чистый текст без HTML). */
async function logMaidOutbound(userId: string, maidId: string, to: Recipient, r: any, html: string) {
  try {
    await admin.from("maid_messages").insert({
      user_id: userId,
      maid_id: maidId,
      tg_chat_id: to.channel === "telegram" ? Number(to.chatId) : null,
      tg_message_id: to.channel === "telegram" && r?.messageId != null ? Number(r.messageId) : null,
      channel: to.channel,
      channel_chat_id: to.chatId,
      direction: "outbound",
      sender: "bot",
      text: html.replace(/<[^>]+>/g, ""),
    });
  } catch (e) {
    console.error("[rc-webhook] maid_messages log failed:", e);
  }
}

/** Кому из горничных сейчас относится уборка: назначенная или все, кому её предложили. */
function cleaningMaidIds(c: any): string[] {
  if (c?.maid_id) return [c.maid_id];
  return Array.isArray(c?.offered_to) ? c.offered_to.filter(Boolean) : [];
}

/**
 * Все получатели-менеджеры: manager_recipients, иначе старый одиночный адресат.
 * Та же логика, что в telegram-bot (managerRecipients).
 */
function managerRecipientsAll(s: any): Recipient[] {
  const raw = Array.isArray(s?.manager_recipients) ? s.manager_recipients : [];
  const list: Recipient[] = [];
  const seen = new Set<string>();
  const push = (channel: any, chatId: any) => {
    const ch = (isChannel(channel) ? channel : "telegram") as ChannelId;
    const id = chatId == null ? "" : String(chatId).trim();
    if (!id || seen.has(`${ch}:${id}`)) return;
    seen.add(`${ch}:${id}`);
    list.push({ channel: ch, chatId: id });
  };
  for (const r of raw) push(r?.channel, r?.chat_id ?? r?.chatId);
  if (list.length === 0) {
    const legacy = managerRcpt(s);
    if (legacy) push(legacy.channel, legacy.chatId);
  }
  return list;
}

/**
 * Бронь отменена или удалена: просим менеджера написать причину (ответом на сообщение)
 * или нажать «Игнорировать». Спрашиваем один раз на бронь (cancel_asked_at).
 */
async function askCancelReason(userId: string, bookingId: number, deleted: boolean) {
  // Атомарно «занимаем» запрос: если уже спрашивали или причина есть — ничего не шлём.
  const { data: claimed, error } = await admin
    .from("rc_bookings")
    .update({ cancel_asked_at: new Date().toISOString() })
    .eq("user_id", userId)
    .eq("booking_id", bookingId)
    .is("cancel_asked_at", null)
    .is("cancellation_reason", null)
    .select("booking_id, realty_id, apartment_title, source, begin_date, end_date, amount, platform_tax, raw_payload, client_fio");
  if (error) { console.error("[rc-webhook] cancel ask claim failed:", error.message); return; }
  const b = claimed?.[0];
  if (!b) return;

  const { data: ms } = await admin
    .from("manager_settings")
    .select("manager_tg_chat_id, manager_channel, manager_channel_chat_id, manager_recipients")
    .eq("user_id", userId)
    .maybeSingle();
  const { data: st } = await admin
    .from("app_state").select("apartments:state->apartments").eq("user_id", userId).maybeSingle();
  const apts = Array.isArray(st?.apartments) ? st.apartments : [];

  const html = cancelNoticeHtml(b, objectName(apts, b), deleted);
  const kb: Btn[][] = cancelKeyboard(b.booking_id);
  let sent = 0;
  for (const to of managerRecipientsAll(ms)) {
    try {
      const r = await sendManager(to, html, kb);
      if (r?.ok) sent++;
    } catch (e) {
      console.error(`[rc-webhook] cancel ask send failed (${to.channel}:${to.chatId}):`, e);
    }
  }
  // Никому не ушло — снимаем отметку, чтобы спросить при следующем событии.
  if (sent === 0) {
    await admin.from("rc_bookings").update({ cancel_asked_at: null }).eq("user_id", userId).eq("booking_id", bookingId);
  }
}

async function createOrUpdateCleaning(userId: string, booking: any) {
  if (!booking.realty_id || !booking.end_date) return;

  // Ищем существующую уборку по booking_id (booking_id хранится как text)
  const bookingIdStr = String(booking.booking_id);
  const { data: existing } = await admin
    .from("cleanings")
    .select("id, status, scheduled_date, maid_id, offered_to, tg_message_id")
    .eq("user_id", userId)
    .eq("booking_id", bookingIdStr)
    .maybeSingle();

  // Настройки менеджера
  const { data: ms } = await admin
    .from("manager_settings")
    .select("cleaning_default_time, manager_tg_chat_id, manager_channel, manager_channel_chat_id, manager_recipients")
    .eq("user_id", userId)
    .maybeSingle();

  const cleaningTime = (ms?.cleaning_default_time as string | undefined) || "12:00:00";
  // Уборка в прошлом (загрузка старых броней): запись создаём, но горничным и менеджеру не пишем.
  const isPast = String(booking.end_date) < mskTodayIso();

  if (existing) {
    // Перенос даты (например, продление или ранний выезд). Завершённые и отменённые не трогаем.
    if (
      existing.scheduled_date !== booking.end_date &&
      existing.status !== "completed" && existing.status !== "cancelled"
    ) {
      const oldDate = existing.scheduled_date as string | null;

      // Кого спрашиваем заново: назначенную горничную, иначе тех, кому уже предлагали,
      // иначе (все отказались) — всех активных горничных, закреплённых за квартирой.
      let askIds = cleaningMaidIds(existing);
      if (askIds.length === 0) {
        const { data: links } = await admin
          .from("maid_apartments").select("maid_id")
          .eq("user_id", userId).eq("realty_id", booking.realty_id);
        askIds = (links || []).map((l: any) => l.maid_id);
      }
      const { data: askMaids } = askIds.length
        ? await admin.from("maids").select("id, name, tg_chat_id, channel, channel_chat_id").in("id", askIds).eq("active", true)
        : { data: [] as any[] };

      // Уборка снова ждёт ответа: горничная должна подтвердить новую дату.
      const resetPatch: Record<string, unknown> = {
        scheduled_date: booking.end_date,
        apartment_title: booking.apartment_title,
        status: "pending_response",
        maid_id: null,
        accepted_at: null,
        declined_at: null,
        reminded_at: null,
        offered_to: (askMaids || []).map((m: any) => m.id),
        updated_at: new Date().toISOString(),
      };
      const { error: upErr } = await admin.from("cleanings").update(resetPatch).eq("id", existing.id);
      if (upErr) {
        // На случай отсутствия какой-то колонки — хотя бы дату и статус обновим.
        console.error("[rc-webhook] reschedule update failed:", upErr.message);
        await admin.from("cleanings").update({
          scheduled_date: booking.end_date,
          apartment_title: booking.apartment_title,
          status: "pending_response",
          maid_id: null,
          offered_to: resetPatch.offered_to,
          updated_at: resetPatch.updated_at,
        }).eq("id", existing.id);
      }

      const address = await cleaningAddress(admin, userId, booking.realty_id);
      const html =
        `⚠️ <b>Уборка перенесена</b>\n` +
        `${placeLines(booking.apartment_title, address)}\n` +
        `📅 Было: ${fmtDate(oldDate)}\n` +
        `📅 Стало: <b>${fmtDate(booking.end_date)}</b>, ${(cleaningTime as string).slice(0, 5)}\n\n` +
        `Сможете убраться в новую дату?`;
      const kb: Btn[][] = [[
        { text: "✅ Принять", data: `maid_accept:${existing.id}` },
        { text: "❌ Отказаться", data: `maid_decline:${existing.id}` },
      ]];
      if (isPast) return;
      const asked: string[] = [];
      for (const m of askMaids || []) {
        const to = maidRcpt(m);
        if (!to) continue;
        const r = await sendMaid(to, html, kb);
        if (r?.ok) {
          asked.push(m.name);
          await logMaidOutbound(userId, m.id, to, r, html);
        }
      }

      await sendManagerAll(
        ms,
        `📅 Уборка (${stayText(booking.begin_date, booking.end_date)}) перенесена: ${fmtDate(oldDate)} → ${fmtDate(booking.end_date)} (${htmlEscape(booking.apartment_title || "")}).\n` +
        (asked.length
          ? `Запрос на подтверждение отправлен: ${htmlEscape(asked.join(", "))}.`
          : `⚠️ Горничным не отправлено — назначьте вручную.`)
      );
    }
    return;
  }

  // Создаём новую уборку
  const { data: inserted, error: insErr } = await admin
    .from("cleanings")
    .insert({
      user_id: userId,
      booking_id: bookingIdStr,
      realty_id: booking.realty_id,
      apartment_title: booking.apartment_title,
      scheduled_date: booking.end_date,
      scheduled_time: cleaningTime,
      status: "pending_response",
    })
    .select("id")
    .single();

  if (insErr || !inserted) {
    console.error("[rc-webhook] insert cleaning failed:", insErr?.message);
    return;
  }

  const cleaningId = inserted.id;
  if (isPast) return;

  // Ищем закреплённых горничных за квартирой
  const { data: maidLinks } = await admin
    .from("maid_apartments")
    .select("maid_id")
    .eq("user_id", userId)
    .eq("realty_id", booking.realty_id);

  const maidIds = (maidLinks || []).map(m => m.maid_id);

  if (maidIds.length === 0) {
    // Нет закреплённой горничной — уведомляем менеджера
    await sendManagerAll(
      ms,
      `⚠️ Новая бронь (${stayText(booking.begin_date, booking.end_date)}) — <b>${htmlEscape(booking.apartment_title || "")}</b>, выселение ${fmtDate(booking.end_date)}.\nЗа этой квартирой не закреплена ни одна горничная. Назначьте вручную в приложении.`
    );
    return;
  }

  // Достаём контакты и имена
  const { data: maids } = await admin
    .from("maids")
    .select("id, name, tg_chat_id, channel, channel_chat_id")
    .in("id", maidIds)
    .eq("active", true);

  const address = await cleaningAddress(admin, userId, booking.realty_id);
  // Время уборки и время гостей (если менеджер указал в брони) — чтобы было понятно, насколько срочно.
  const guestTimes = await cleaningGuestTimes(admin, userId, bookingIdStr, booking.realty_id, booking.end_date);
  const offerTime = String(cleaningTime || "").slice(0, 5);
  const offered: string[] = [];
  for (const m of maids || []) {
    const to = maidRcpt(m);
    if (!to) continue;
    const kb: Btn[][] = [[
      { text: "✅ Принять", data: `maid_accept:${cleaningId}` },
      { text: "❌ Отказаться", data: `maid_decline:${cleaningId}` },
    ]];
    const text = `Следующая уборка <b>${fmtDate(booking.end_date)}${offerTime ? ", " + offerTime : ""}</b>\n${placeLines(booking.apartment_title, address)}${guestTimes ? "\n" + guestTimes : ""}`;
    const r = await sendMaid(to, text, kb);
    if (r?.ok) {
      offered.push(m.id);
      // Логируем первое предложение в чат менеджер↔горничная, чтобы в UI приложения было видно приглашение.
      // Текст без HTML-тегов — в базе храним чистый текст, как в остальных местах (см. logMaidMessage в telegram-bot).
      const plainText = text.replace(/<[^>]+>/g, "");
      await admin.from("maid_messages").insert({
        user_id: userId,
        maid_id: m.id,
        tg_chat_id: to.channel === "telegram" ? Number(to.chatId) : null,
        tg_message_id: to.channel === "telegram" && r.messageId != null ? Number(r.messageId) : null,
        channel: to.channel,
        channel_chat_id: to.chatId,
        direction: "outbound",
        sender: "bot",
        text: plainText,
      });
      // Если только одна горничная — сохраняем id сообщения для последующего редактирования
      if ((maids?.length || 0) === 1) {
        const patch: Record<string, unknown> = {
          maid_id: m.id,
          channel: to.channel,
          channel_message_id: r.messageId != null ? String(r.messageId) : null,
        };
        if (to.channel === "telegram" && r.messageId != null) patch.tg_message_id = Number(r.messageId);
        await admin.from("cleanings").update(patch).eq("id", cleaningId);
      }
    }
  }

  if (offered.length > 0) {
    await admin
      .from("cleanings")
      .update({ offered_to: offered })
      .eq("id", cleaningId);
  }

  // Уведомление менеджеру
  {
    // Перечисляем только тех, кому сообщение реально ушло.
    const maidNames = (maids || []).filter(m => offered.includes(m.id)).map(m => m.name).join(", ");
    await sendManagerAll(
      ms,
      `🧹 Уборка (${stayText(booking.begin_date, booking.end_date)}) — <b>${htmlEscape(booking.apartment_title || "")}</b>, ${fmtDate(booking.end_date)}. ` +
      (maidNames
        ? `Отправлено горничным: ${htmlEscape(maidNames)}.`
        : `⚠️ Горничным не отправлено — они не подключены к боту. Назначьте вручную.`)
    );
  }
}

async function cancelCleaning(userId: string, bookingId: number) {
  const bookingIdStr = String(bookingId);
  const { data: cleaning } = await admin
    .from("cleanings")
    .select("id, status, maid_id, offered_to, realty_id, apartment_title, scheduled_date")
    .eq("user_id", userId)
    .eq("booking_id", bookingIdStr)
    .maybeSingle();

  if (!cleaning || cleaning.status === "completed" || cleaning.status === "cancelled") return;
  // Уборка в прошлом — просто отменяем запись, никому не пишем.
  const pastCleaning = !!cleaning.scheduled_date && String(cleaning.scheduled_date) < mskTodayIso();
  // Если все отказались — горничных уведомлять не нужно.
  const notifyIds = cleaning.status === "declined" || pastCleaning ? [] : cleaningMaidIds(cleaning);

  await admin
    .from("cleanings")
    .update({ status: "cancelled", updated_at: new Date().toISOString() })
    .eq("id", cleaning.id);

  // Уведомляем назначенную горничную или всех, кому уборка была предложена.
  if (notifyIds.length) {
    const { data: maids } = await admin
      .from("maids").select("id, tg_chat_id, channel, channel_chat_id, name").in("id", notifyIds);
    const address = await cleaningAddress(admin, userId, cleaning.realty_id);
    const html =
      `❌ <b>Уборка отменена</b>\n${placeLines(cleaning.apartment_title, address)}\n` +
      `📅 ${fmtDate(cleaning.scheduled_date)}\nБронь отменена — приезжать не нужно.`;
    for (const m of maids || []) {
      const to = maidRcpt(m);
      if (!to) continue;
      const r = await sendMaid(to, html);
      if (r?.ok) await logMaidOutbound(userId, m.id, to, r, html);
    }
  }

  // Менеджеру
  if (pastCleaning) return;
  const { data: ms } = await admin
    .from("manager_settings")
    .select("manager_tg_chat_id, manager_channel, manager_channel_chat_id, manager_recipients")
    .eq("user_id", userId)
    .maybeSingle();
  await sendManagerAll(
    ms,
    `❌ Уборка (${await stayTextById(admin, bookingIdStr, userId)}) отменена (${htmlEscape(cleaning.apartment_title || "")}, ${fmtDate(cleaning.scheduled_date)}).`
  );
}

// ---------------------------------------------------------------------------
// Парсер payload от RealtyCalendar
// ---------------------------------------------------------------------------

interface RcBookingNormalized {
  booking_id: number;
  agency_id: number;
  realty_id: number | null;
  apartment_title: string | null;
  begin_date: string | null;
  end_date: string | null;
  amount: number;
  prepayment: number;
  status: string;
  source: string | null;
  client_fio: string | null;
  client_phone: string | null;
  booking_url: string | null;
  rc_created_at: string | null;
  rc_updated_at: string | null;
}

/**
 * Продление после оплаты: если end_date вырос по сравнению с прежним,
 * и по брони уже есть оплата (tochka_payments.status="paid"), — создаём
 * новую ссылку на доплату и шлём гостю в его канал.
 */
async function handleExtensionAfterPayment(
  sb: any,
  userId: string,
  booking: any,
  oldEnd: string | null,
): Promise<void> {
  if (!oldEnd) return; // Новая бронь — не продление.
  const newEnd = booking?.end_date;
  if (!newEnd) return;
  if (new Date(newEnd).getTime() <= new Date(oldEnd).getTime()) return;

  // Гость уже оплатил?
  const { data: paid } = await sb
    .from("tochka_payments")
    .select("id")
    .eq("user_id", userId)
    .eq("booking_id", booking.booking_id)
    .eq("status", "paid")
    .limit(1)
    .maybeSingle();
  if (!paid) return; // Не платил — ссылку пришлёт обычный поток.

  // Активная сессия гостя — куда шлём.
  const { data: gs } = await sb
    .from("guest_sessions")
    .select("channel, channel_chat_id, tg_chat_id")
    .eq("user_id", userId)
    .eq("booking_id", booking.booking_id)
    .order("last_message_at", { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle();
  if (!gs) return;
  const channel = (isChannel(gs.channel) ? gs.channel : "telegram") as ChannelId;
  const chatId = gs.channel_chat_id
    ?? (channel === "telegram" && gs.tg_chat_id != null ? String(gs.tg_chat_id) : null);
  if (!chatId) return;

  const res = await ensureBookingPayment(sb, userId, booking.booking_id, { force: true });
  if (res.kind !== "ok" && res.kind !== "requisites") return;
  const payMsg = paymentMessage(res, htmlEscape);
  if (!payMsg) return;

  const newEndHuman = fmtDate(newEnd);
  const html = "📅 Ваша бронь продлена. Высылаем ссылку на оплату проживания.\n\n"
    + payMsg
    + "\n\nВаша дата выезда: <b>" + htmlEscape(newEndHuman) + "</b>";
  await sendMessage({ channel, chatId }, html, { botProfile: "default" });
}

function normalize(payload: any): { action: string; status: string; booking: RcBookingNormalized } | null {
  if (!payload || typeof payload !== "object") return null;
  const action = String(payload.action || "");
  const status = String(payload.status || "");
  const b = payload?.data?.booking;
  if (!b || typeof b !== "object") return null;

  const bookingId = Number(b.id);
  const agencyId  = Number(b.agency_id);
  if (!bookingId || !agencyId) return null;

  return {
    action,
    status,
    booking: {
      booking_id:       bookingId,
      agency_id:        agencyId,
      realty_id:        b.realty_id != null ? Number(b.realty_id) : null,
      apartment_title:  b.apartment?.title ?? null,
      begin_date:       b.begin_date ?? null,
      end_date:         b.end_date ?? null,
      amount:           Number(b.amount || 0),
      prepayment:       Number(b.prepayment || 0),
      status,
      source:           b.source ?? null,
      client_fio:       b.client?.fio ?? null,
      client_phone:     b.client?.phone ?? null,
      booking_url:      b.url ?? null,
      rc_created_at:    b.created_at ?? null,
      rc_updated_at:    b.updated_at ?? null,
    },
  };
}

// ---------------------------------------------------------------------------
// Основной обработчик
// ---------------------------------------------------------------------------

serve(async (req) => {
  // Top-level try/catch — любая необработанная ошибка логируется серверно,
  // клиенту возвращаем generic 500 без stack trace (CodeQL js/stack-trace-exposure).
  try {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== "POST") return ok({ ok: false, error: "method_not_allowed" }, 405);

  let payload: any;
  try {
    payload = await req.json();
  } catch {
    await admin.from("rc_webhook_log").insert({
      action: "parse_error", http_status: 400, error_text: "invalid_json", raw_payload: null,
    });
    return ok({ ok: false, error: "invalid_json" });
  }

  const parsed = normalize(payload);
  if (!parsed) {
    await admin.from("rc_webhook_log").insert({
      action: "parse_error", http_status: 400, error_text: "unrecognized_payload", raw_payload: payload,
    });
    return ok({ ok: false, error: "unrecognized_payload" });
  }

  const { action, status, booking } = parsed;

  // user_id по agency_id
  const { data: integration, error: intErr } = await admin
    .from("rc_integrations")
    .select("user_id, enabled")
    .eq("agency_id", booking.agency_id)
    .maybeSingle();

  if (intErr) {
    await admin.from("rc_webhook_log").insert({
      agency_id: booking.agency_id, action, status, booking_id: booking.booking_id,
      http_status: 500, error_text: `integration_lookup_failed: ${intErr.message}`, raw_payload: payload,
    });
    return ok({ ok: false, error: "integration_lookup_failed" });
  }

  if (!integration) {
    await admin.from("rc_webhook_log").insert({
      agency_id: booking.agency_id, action, status, booking_id: booking.booking_id,
      http_status: 200, error_text: "agency_not_registered", raw_payload: payload,
    });
    return ok({ ok: true, note: "agency_not_registered" });
  }

  if (!integration.enabled) {
    await admin.from("rc_webhook_log").insert({
      user_id: integration.user_id, agency_id: booking.agency_id, action, status,
      booking_id: booking.booking_id, http_status: 200, error_text: "integration_disabled", raw_payload: payload,
    });
    return ok({ ok: true, note: "integration_disabled" });
  }

  const userId = integration.user_id;

  if (status === "request") {
    await admin.from("rc_webhook_log").insert({
      user_id: userId, agency_id: booking.agency_id, action, status,
      booking_id: booking.booking_id, http_status: 200, error_text: "skipped_request_status", raw_payload: payload,
    });
    return ok({ ok: true, note: "skipped_request_status" });
  }

  // Защита от «воскрешения» удалённой брони: если по этой же booking_id раньше
  // приходил delete_booking — все последующие update/create игнорируем и в rc_bookings
  // её не оживляем. Пользователь видел, что в RC она удалена, — значит удалена.
  const actionLower0 = String(action).toLowerCase();
  const isDeleteNow = actionLower0 === "delete" || actionLower0 === "delete_booking";
  if (!isDeleteNow) {
    const { data: prevDelete } = await admin
      .from("rc_webhook_log")
      .select("id")
      .eq("user_id", userId)
      .eq("booking_id", booking.booking_id)
      .in("action", ["delete", "delete_booking"])
      .eq("http_status", 200)
      .limit(1)
      .maybeSingle();
    if (prevDelete) {
      // Гарантируем, что в базе бронь точно отсутствует и связанная уборка снята.
      await admin.from("rc_bookings")
        .delete()
        .eq("user_id", userId)
        .eq("booking_id", booking.booking_id);
      try { await cancelCleaning(userId, booking.booking_id); } catch (_) { /* noop */ }
      await admin.from("rc_webhook_log").insert({
        user_id: userId, agency_id: booking.agency_id, action, status,
        booking_id: booking.booking_id, http_status: 200,
        error_text: "ignored_after_delete", raw_payload: payload,
      });
      return ok({ ok: true, note: "ignored_after_delete" });
    }
  }

  // Сохраняем старую end_date до upsert-а — сравним после, чтобы понять: продление?
  const { data: prevBk } = await admin
    .from("rc_bookings")
    .select("end_date, amount, platform_tax, status, prev_tax:raw_payload->data->booking->>platform_tax")
    .eq("user_id", userId)
    .eq("booking_id", booking.booking_id)
    .maybeSingle();
  const oldEnd = prevBk?.end_date || null;

  const statusLower0 = String(status).toLowerCase();
  const isCancelLike =
    statusLower0 === "canceled" || statusLower0 === "cancelled" || statusLower0 === "deleted" ||
    actionLower0 === "cancel" || actionLower0 === "delete" ||
    actionLower0 === "cancel_booking" || actionLower0 === "delete_booking";

  // Upsert в rc_bookings
  const row = {
    user_id: userId, booking_id: booking.booking_id, agency_id: booking.agency_id,
    realty_id: booking.realty_id, apartment_title: booking.apartment_title,
    begin_date: booking.begin_date, end_date: booking.end_date,
    amount: booking.amount, prepayment: booking.prepayment, status: booking.status,
    source: booking.source, client_fio: booking.client_fio, client_phone: booking.client_phone,
    booking_url: booking.booking_url, rc_created_at: booking.rc_created_at, rc_updated_at: booking.rc_updated_at,
    raw_payload: payload, received_at: new Date().toISOString(),
  };

  // При отмене RC иногда обнуляет сумму и комиссию (Яндекс Путешествия).
  // Для отчёта об отменах сохраняем сумму и комиссию, которые были до отмены.
  // На финансы это не влияет: отменённые/удалённые брони там не учитываются.
  if (isCancelLike && !(Number(booking.amount) > 0) && Number(prevBk?.amount) > 0) {
    (row as any).amount = prevBk!.amount;
    const prevTax = Number(prevBk?.prev_tax) > 0 ? Number(prevBk?.prev_tax) : Number(prevBk?.platform_tax || 0);
    if (prevTax > 0) (row as any).platform_tax = prevTax;
  }

  const { error: upErr } = await admin
    .from("rc_bookings").upsert(row, { onConflict: "user_id,booking_id" });

  if (upErr) {
    await admin.from("rc_webhook_log").insert({
      user_id: userId, agency_id: booking.agency_id, action, status,
      booking_id: booking.booking_id, http_status: 500, error_text: `upsert_failed: ${upErr.message}`, raw_payload: payload,
    });
    return ok({ ok: false, error: "upsert_failed" }, 500);
  }

  // ─── Уборка ────────────────────────────────────────────
  try {
    const statusLower = String(status).toLowerCase();
    const actionLower = String(action).toLowerCase();
    // Отмена или удаление (RC присылает action=cancel_booking/delete_booking, status=canceled/deleted)
    if (
      statusLower === "canceled" || statusLower === "cancelled" || statusLower === "deleted" ||
      actionLower === "cancel" || actionLower === "delete" ||
      actionLower === "cancel_booking" || actionLower === "delete_booking"
    ) {
      await cancelCleaning(userId, booking.booking_id);
    } else if (
      // Новая бронь или обновление активной
      statusLower === "booked" || statusLower === "confirmed" || statusLower === "active" ||
      actionLower === "create" || actionLower === "update" || actionLower === "change"
    ) {
      await createOrUpdateCleaning(userId, booking);
    }
  } catch (e) {
    console.error("[rc-webhook] cleaning processing failed:", e);
  }

  // ─── Отмена/удаление: запрос причины у менеджера ───────────────
  if (isCancelLike) {
    try {
      const deleted = statusLower0 === "deleted" || actionLower0 === "delete" || actionLower0 === "delete_booking";
      await askCancelReason(userId, booking.booking_id, deleted);
    } catch (e) {
      console.error("[rc-webhook] cancel reason ask failed:", e);
    }
  }

  // ─── Продление после оплаты ───────────────────────
  // Если end_date вырос и гость уже оплатил — вышлем новую ссылку на доплату.
  try {
    await handleExtensionAfterPayment(admin, userId, booking, oldEnd);
  } catch (e) {
    console.error("[rc-webhook] extension-after-payment failed:", e);
  }

  await admin.from("rc_webhook_log").insert({
    user_id: userId, agency_id: booking.agency_id, action, status,
    booking_id: booking.booking_id, http_status: 200, error_text: null, raw_payload: null,
  });

  await admin.from("rc_integrations")
    .update({ last_event_at: new Date().toISOString() })
    .eq("user_id", userId);

  return ok({ ok: true });
  } catch (err) {
    // Полные детали ошибки (stack и прочее) логируются только в серверный console;
    // клиенту — генеричное сообщение.
    console.error("[rc-webhook] unhandled error:", err);
    try {
      await admin.from("rc_webhook_log").insert({
        action: "unhandled_error", http_status: 500, error_text: "internal", raw_payload: null,
      });
    } catch (logErr) {
      console.error("[rc-webhook] failed to log unhandled_error:", logErr);
    }
    return ok({ ok: false, error: "Internal server error" }, 500);
  }
});
