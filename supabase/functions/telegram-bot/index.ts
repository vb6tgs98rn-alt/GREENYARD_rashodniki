/*!
 * Green Yard / Расходники — проприетарное ПО.
 * Copyright (c) 2026 Гусейнов Давид. Все права защищены.
 *
 * Копирование, распространение, переработка и обратная разработка
 * (reverse engineering) запрещены без письменного разрешения правообладателя.
 * Условия: см. файл LICENSE. Нарушение влечёт ответственность по ст. 1252,
 * 1301 ГК РФ.
 */
// Edge Function: бот для гостей и горничных (v14 — оплата через Точка Банк).
//
// Работает сразу в трёх мессенджерах: Telegram, MAX и WhatsApp.
// Вся логика ниже про каналы ничего не знает: она получает Recipient
// (канал + идентификатор чата) и отдаёт текст в HTML, а перевод в формат
// конкретного мессенджера делает supabase/functions/_shared/channels.ts.
//
// Имя функции осталось прежним, чтобы не переподключать вебхук Telegram.
//
// deno-lint-ignore-file no-explicit-any
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import {
  answerCallback,
  type Btn,
  CHANNEL_TITLE,
  type ChannelId,
  enabledChannels,
  handleTgFileProxy,
  htmlEscape,
  type InboundEvent,
  inviteLink,
  isChannel,
  parseMaxUpdate,
  parseTelegramUpdate,
  parseWhatsappUpdate,
  type Recipient,
  sendLocation,
  sendMessage,
  tgCopyMessage,
} from "../_shared/channels.ts";
import { ensureBookingPayment, paidTochkaSum, paymentMessage } from "../_shared/tochka_booking.ts";
import { APP_URL } from "../_shared/tochka.ts";
import {
  AUTO_MAX_DAYS,
  daysFromToday,
  depositAmountFor,
  depositMessage,
  ensureBookingDeposit,
  HOLD_DAYS,
  todayMsk,
} from "../_shared/tochka_deposit.ts";
import { cleaningAddress, cleaningGuestTimes, placeLines } from "../_shared/cleaning_address.ts";
import { stayTextById } from "../_shared/stay.ts";
import {
  bookingHead,
  card,
  checkStayDone,
  cleaningHead,
  notifyGuestBot,
  notifyMaidBot,
  onCleaningAccepted,
  onCleaningDeclined,
  onMaidJoined,
  runMaidDigest,
  runStayDeadline,
  rub,
} from "../_shared/mgr_notify.ts";
import {
  bookingIdFromNotice,
  CANCEL_IGNORE_CMD,
  CANCEL_REASON_CMD,
  CANCEL_WAIT_MINUTES,
} from "../_shared/cancel_report.ts";

const TG_SECRET    = Deno.env.get("TELEGRAM_WEBHOOK_SECRET")   ?? "";
const MAX_SECRET   = Deno.env.get("MAX_WEBHOOK_SECRET")        ?? "";
const WA_VERIFY    = Deno.env.get("WHATSAPP_VERIFY_TOKEN")     ?? "";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")              ?? "";
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const OR_API_KEY   = Deno.env.get("OPENROUTER_API_KEY")        ?? "";
const OR_MODEL     = Deno.env.get("OPENROUTER_MODEL")          ?? "google/gemma-4-31b-it:free";
// Платный резерв: Perplexity Agent API. Вызывается, только если бесплатные модели OpenRouter не ответили.
const PPLX_API_KEY = Deno.env.get("PERPLEXITY_API_KEY")        ?? "";
const PPLX_MODELS  = ["anthropic/claude-haiku-5-5", "openai/gpt-6-luna"];
// Бесплатные модели OpenRouter, которые перестали быть бесплатными (отвечают 404) — не тратим на них время.
const OR_DEAD_MODELS = new Set(["openai/gpt-oss-120b:free", "nvidia/nemotron-3-super-120b-a12b:free"]);
const OR_REFERER   = Deno.env.get("OPENROUTER_REFERER")        ?? "https://green-yard.app";
const OR_TITLE     = Deno.env.get("OPENROUTER_TITLE")          ?? "Green Yard Guest Bot";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-telegram-bot-api-secret-token",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

function json(body: any, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

function svc() {
  return createClient(SUPABASE_URL, SERVICE_ROLE, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function userClient(authHeader: string) {
  return createClient(SUPABASE_URL, SERVICE_ROLE, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

// Telegram разрешает в secret_token только [A-Za-z0-9_-], а менеджер мог задать
// произвольный секрет. Поэтому на провод отдаём детерминированный
// SHA-256 от секрета (hex, всегда допустимый) и с ним же сравниваем
// входящий заголовок. Сам секрет банк не покидает.
let _tgWebhookToken: string | null = null;
async function tgWebhookToken(): Promise<string> {
  if (_tgWebhookToken !== null) return _tgWebhookToken;
  if (!TG_SECRET) { _tgWebhookToken = ""; return ""; }
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(TG_SECRET));
  _tgWebhookToken = Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return _tgWebhookToken;
}

async function getUserIdFromJwt(req: Request): Promise<string | null> {
  const auth = req.headers.get("authorization") || req.headers.get("Authorization");
  if (!auth) return null;
  try {
    const client = userClient(auth);
    const { data, error } = await client.auth.getUser();
    if (error || !data?.user) return null;
    return data.user.id;
  } catch (_e) {
    return null;
  }
}

/** Короткий псевдоним отправки: логика ниже вызывает только его. */
async function send(to: Recipient, text: string, buttons?: Btn[][], preview = false) {
  return await sendMessage(to, text, { buttons, preview });
}

/**
 * Меню гостя. Возвращается в нейтральном виде — каждый канал сам решит,
 * рисовать это кнопками или списком.
 */
/**
 * Формат callback_data для кнопок гостя: "<cmd>:bk<booking_id>".
 * Старые сообщения без брони (просто "pay", "address") тоже обрабатываются —
 * в этом случае бронь резолвится как «активная на сегодня».
 */
function cmdWithBooking(cmd: string, bookingId?: number | string | null): string {
  return bookingId ? `${cmd}:bk${bookingId}` : cmd;
}

/** Разбираем callback_data: вытаскиваем базовую команду и опциональный booking_id. */
function parseCallbackData(raw: string): { cmd: string; bookingId: number | null } {
  const s = String(raw || "");
  const m = s.match(/^(.*?):bk(\d+)$/);
  if (m) return { cmd: m[1], bookingId: Number(m[2]) };
  return { cmd: s, bookingId: null };
}

/**
 * Этап проживания гостя (по московской дате):
 * before — до дня заезда; arrival — день заезда; stay — проживание;
 * checkout — день выезда; after — после выезда.
 */
type GuestStage = "before" | "arrival" | "stay" | "checkout" | "after";

function guestStageOf(begin: string | null | undefined, end: string | null | undefined, today = todayMsk()): GuestStage | null {
  const b = String(begin || "").slice(0, 10);
  const e = String(end || "").slice(0, 10);
  if (!b || !e) return null;
  if (today < b) return "before";
  if (today === b) return "arrival";
  if (today < e) return "stay";
  if (today === e) return "checkout";
  return "after";
}

/** Даты брони и этап гостя. */
async function loadStage(session: Session): Promise<{ stage: GuestStage | null; begin: string | null; end: string | null; checkin_time: string | null; checkout_time: string | null }> {
  const { data } = await svc().from("rc_bookings")
    .select("begin_date, end_date, checkin_time, checkout_time")
    .eq("user_id", session.user_id)
    .eq("booking_id", session.booking_id)
    .maybeSingle();
  return {
    stage: guestStageOf(data?.begin_date, data?.end_date),
    begin: data?.begin_date ?? null,
    end: data?.end_date ?? null,
    checkin_time: data?.checkin_time ? String(data.checkin_time).slice(0, 5) : null,
    checkout_time: data?.checkout_time ? String(data.checkout_time).slice(0, 5) : null,
  };
}

/**
 * Время заезда/выезда, указанное менеджером в брони («Оформить заезд»),
 * важнее времени из настроек квартиры.
 */
function withBookingTimes(instr: any, bk: { checkin_time?: string | null; checkout_time?: string | null } | null | undefined): any {
  if (!bk || (!bk.checkin_time && !bk.checkout_time)) return instr;
  const out = { ...(instr || {}) };
  if (bk.checkin_time) out.checkin_from = String(bk.checkin_time).slice(0, 5);
  if (bk.checkout_time) out.checkout_until = String(bk.checkout_time).slice(0, 5);
  return out;
}

function guestKeyboard(channelUrl?: string | null, payEnabled = false, bookingId?: number | string | null, stage: GuestStage | null = null): Btn[][] {
  const b = bookingId ?? null;
  const pay: Btn[][] = payEnabled ? [[{ text: "💳 Оплатить проживание", data: cmdWithBooking("pay", b) }]] : [];
  const channel: Btn[][] = channelUrl ? [[{ text: "📢 Наш канал", url: channelUrl }]] : [];
  const problem: Btn = { text: "⚠️ Сообщить о проблеме", data: cmdWithBooking("problem", b) };
  const extend: Btn = { text: "📅 Продлить", data: cmdWithBooking("extend", b) };
  // Меню по этапу: до заезда — без адреса и Wi-Fi, в проживании — проблема и продление.
  if (stage === "before") {
    return [
      [{ text: "🔑 Заселение", data: cmdWithBooking("checkin_info", b) }, { text: "📋 Правила", data: cmdWithBooking("rules", b) }],
      [{ text: "📞 Помощь", data: cmdWithBooking("help", b) }],
      ...pay, ...channel,
    ];
  }
  if (stage === "stay" || stage === "checkout") {
    return [
      [{ text: "📶 Wi-Fi", data: cmdWithBooking("wifi", b) }, { text: "📍 Адрес", data: cmdWithBooking("address", b) }],
      [problem, extend],
      [{ text: "🚪 Выезд", data: cmdWithBooking("checkout_info", b) }, { text: "👋 Я уезжаю", data: cmdWithBooking("i_leaving", b) }],
      [{ text: "📋 Правила", data: cmdWithBooking("rules", b) }, { text: "📞 Помощь", data: cmdWithBooking("help", b) }],
      ...pay, ...channel,
    ];
  }
  if (stage === "after") {
    return [[{ text: "📞 Помощь", data: cmdWithBooking("help", b) }], ...channel];
  }
  const rows: Btn[][] = [
    [{ text: "📍 Адрес", data: cmdWithBooking("address", b) }, { text: "📶 Wi-Fi", data: cmdWithBooking("wifi", b) }],
    [{ text: "🔑 Заселение", data: cmdWithBooking("checkin_info", b) }, { text: "🚪 Выезд", data: cmdWithBooking("checkout_info", b) }],
    [{ text: "✅ Я приехал", data: cmdWithBooking("i_arrived", b) }, { text: "👋 Я уезжаю", data: cmdWithBooking("i_leaving", b) }],
    [{ text: "📋 Правила", data: cmdWithBooking("rules", b) }, { text: "📞 Помощь", data: cmdWithBooking("help", b) }],
  ];
  if (payEnabled) rows.push([{ text: "💳 Оплатить проживание", data: cmdWithBooking("pay", b) }]);
  if (channelUrl) rows.push([{ text: "📢 Наш канал", url: channelUrl }]);
  return rows;
}

// ═══════════════════════════════════════════════════════════════════
// ГОСТИ
// ═══════════════════════════════════════════════════════════════════

type Session = {
  id: string;
  user_id: string;
  booking_id: number;
  secure_id: string | null;
  realty_id: number | null;
  tg_chat_id: number | null;
  tg_username: string | null;
  tg_first_name: string | null;
  tg_last_name: string | null;
  channel: ChannelId;
  channel_chat_id: string | null;
  started_at: string | null;
  last_message_at: string | null;
  ai_enabled?: boolean | null;
  // Контроль качества: когда гость нажал «Я приехал» / «Я уезжаю»
  // и ждём ли от него ответ на вопрос «всё ли в порядке» или отзыв.
  arrived_at?: string | null;
  left_at?: string | null;
  awaiting_feedback?: string | null;
  awaiting_feedback_until?: string | null;
};

const SESSION_COLS =
  "id,user_id,booking_id,secure_id,realty_id,tg_chat_id,tg_username,tg_first_name,tg_last_name,channel,channel_chat_id,started_at,last_message_at,ai_enabled,awaiting_email,arrived_at,left_at,awaiting_feedback,awaiting_feedback_until";

/** Куда писать гостю. */
function sessionRcpt(s: Session): Recipient {
  const channel = (isChannel(s.channel) ? s.channel : "telegram") as ChannelId;
  return {
    channel,
    chatId: s.channel_chat_id
      ?? (channel === "telegram" && s.tg_chat_id != null ? String(s.tg_chat_id) : ""),
  };
}

async function findSessionBySecureId(secureId: string): Promise<Session | null> {
  const sb = svc();
  const { data, error } = await sb
    .from("guest_sessions")
    .select(SESSION_COLS)
    .eq("secure_id", secureId)
    .maybeSingle();
  if (error) console.error("[bot] findSessionBySecureId:", error.message);
  return (data as Session) ?? null;
}

/** Ищем сессию по паре «канал + чат»: в разных мессенджерах id могут совпасть. */
async function findSessionByRcpt(to: Recipient): Promise<Session | null> {
  const sb = svc();
  const { data, error } = await sb
    .from("guest_sessions")
    .select(SESSION_COLS)
    .eq("channel", to.channel)
    .eq("channel_chat_id", to.chatId)
    .order("started_at", { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle();
  if (error) console.error("[bot] findSessionByRcpt:", error.message);
  return (data as Session) ?? null;
}

/**
 * Сессия считается активной, если сегодня попадает в диапазон брони
 * [begin_date - 1 день ... end_date + 1 день] — то есть гость всё ещё не съехал
 * или вот-вот заедет. Отменённые брони в активные не попадают.
 */
async function findActiveSessions(to: Recipient): Promise<Array<Session & { begin_date: string | null; end_date: string | null; apartment_title: string | null }>> {
  const sb = svc();
  // Берём все сессии этого чата за последние 60 дней и джойним с rc_bookings по датам/статусу.
  const cutoff = new Date(Date.now() - 60 * 24 * 3600 * 1000).toISOString();
  const { data, error } = await sb
    .from("guest_sessions")
    .select(SESSION_COLS)
    .eq("channel", to.channel)
    .eq("channel_chat_id", to.chatId)
    .gt("created_at", cutoff)
    .order("started_at", { ascending: false, nullsFirst: false });
  if (error) console.error("[bot] findActiveSessions sessions:", error.message);
  const sessions = (data as Session[] | null) ?? [];
  if (!sessions.length) return [];

  const userId = sessions[0].user_id;
  const ids = Array.from(new Set(sessions.map((s) => s.booking_id).filter((x) => x != null)));
  if (!ids.length) return [];

  const { data: bks, error: err2 } = await sb
    .from("rc_bookings")
    .select("booking_id, begin_date, end_date, status, apartment_title")
    .eq("user_id", userId)
    .in("booking_id", ids);
  if (err2) console.error("[bot] findActiveSessions bookings:", err2.message);

  const bkMap = new Map<string, any>();
  for (const b of (bks ?? []) as any[]) bkMap.set(String(b.booking_id), b);

  // «Сегодня» в локальном времени Москвы (UTC+3) — без DST.
  const nowMs = Date.now() + 3 * 3600 * 1000;
  const todayIso = new Date(nowMs).toISOString().slice(0, 10);

  const dayMs = 24 * 3600 * 1000;
  const isActiveBooking = (b: any): boolean => {
    if (!b) return false;
    // RealtyCalendar пишет «canceled» и «deleted»; «cancelled» оставлен для старых записей.
    if (["cancelled", "canceled", "deleted"].includes(String(b.status || "").toLowerCase())) return false;
    if (!b.begin_date || !b.end_date) return false;
    // Активная: today ∈ [begin - 1, end + 1].
    const begin = new Date(b.begin_date).getTime() - dayMs;
    const end = new Date(b.end_date).getTime() + dayMs;
    const today = new Date(todayIso).getTime();
    return today >= begin && today <= end;
  };

  const active: any[] = [];
  for (const s of sessions) {
    const bk = bkMap.get(String(s.booking_id));
    if (isActiveBooking(bk)) {
      active.push({
        ...s,
        begin_date: bk.begin_date,
        end_date: bk.end_date,
        apartment_title: bk.apartment_title,
      });
    }
  }
  // Сортировка: сначала те, что уже идут (ближе begin_date), потом предстоящие.
  active.sort((a, b) => (a.begin_date < b.begin_date ? -1 : a.begin_date > b.begin_date ? 1 : 0));
  return active;
}

/** Найти сессию по конкретной брони в этом чате (для callback’ов с :bk<id>). */
async function findSessionByBooking(to: Recipient, bookingId: number): Promise<Session | null> {
  const sb = svc();
  const { data, error } = await sb
    .from("guest_sessions")
    .select(SESSION_COLS)
    .eq("channel", to.channel)
    .eq("channel_chat_id", to.chatId)
    .eq("booking_id", bookingId)
    .order("started_at", { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle();
  if (error) console.error("[bot] findSessionByBooking:", error.message);
  return (data as Session) ?? null;
}

/**
 * Резолвим сессию для входящего события.
 *
 * - Если кликнули по кнопке с booking_id (новый формат) — берём в точности её.
 * - Иначе (кнопка без брони, /-команда, свободный текст) — активная бронь.
 *   Нет активных — сообщаем гостю; несколько — просим выбрать.
 */
async function resolveGuestSession(
  to: Recipient,
  bookingIdFromCallback: number | null,
): Promise<{ session: Session | null; needChoice: boolean; activeCount: number }> {
  if (bookingIdFromCallback) {
    const s = await findSessionByBooking(to, bookingIdFromCallback);
    if (s) return { session: s, needChoice: false, activeCount: 0 };
    // Сессия по этому booking_id не найдена (вдруг удалена) — падаем на «активную».
  }
  const active = await findActiveSessions(to);
  if (active.length === 1) return { session: active[0], needChoice: false, activeCount: 1 };
  if (active.length > 1) return { session: null, needChoice: true, activeCount: active.length };
  return { session: null, needChoice: false, activeCount: 0 };
}

async function resolveApartmentId(userId: string, realtyId: number | null, bookingId?: number | null): Promise<{ id: string | null; diag: any }> {
  const diag: any = { realty_id: realtyId, booking_id: bookingId ?? null };
  if (!realtyId && !bookingId) return { id: null, diag: { ...diag, reason: "no_realty_no_booking" } };
  const sb = svc();
  const { data, error } = await sb
    .from("app_state")
    .select("state")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) {
    console.error("[bot] resolveApartmentId app_state:", error.message);
    return { id: null, diag: { ...diag, reason: "app_state_error", error: error.message } };
  }
  const apts = (data?.state?.apartments ?? []) as any[];
  diag.apartments_count = apts.length;
  if (realtyId) {
    const found = apts.find((a) => String(a?.externalIds?.realtyCalendarUnitId ?? "") === String(realtyId));
    if (found?.id) return { id: String(found.id), diag: { ...diag, matched_by: "realty_id" } };
  }
  if (bookingId) {
    const bookings = (data?.state?.bookings ?? []) as any[];
    diag.bookings_count = bookings.length;
    const bk = bookings.find((b) => String(b?.externalIds?.realtyCalendarBookingId ?? b?.id ?? "") === String(bookingId));
    if (bk?.apartmentId) return { id: String(bk.apartmentId), diag: { ...diag, matched_by: "booking_id" } };
  }
  return { id: null, diag: { ...diag, reason: "not_matched" } };
}

async function loadInstructions(userId: string, apartmentId: string | null) {
  if (!apartmentId) return null;
  const sb = svc();
  const { data, error } = await sb
    .from("guest_instructions")
    .select("*")
    .eq("user_id", userId)
    .eq("apartment_id", apartmentId)
    .maybeSingle();
  if (error) console.error("[bot] loadInstructions:", error.message);
  // Отдаём только поля, которые есть в форме приложения,
  // чтобы гость видел ровно то, что менеджер ввёл.
  return pickFormFields(data);
}

async function loadManagerSettings(userId: string) {
  const sb = svc();
  const { data, error } = await sb
    .from("manager_settings")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) console.error("[bot] loadManagerSettings:", error.message);
  return data;
}

async function logMessage(
  session: Session,
  direction: "inbound" | "bot" | "manager" | "system",
  body: string,
  payload: any = null,
) {
  const sb = svc();
  const { error } = await sb.from("guest_messages").insert({
    user_id: session.user_id,
    session_id: session.id,
    booking_id: session.booking_id,
    direction,
    body,
    payload,
    is_read_by_manager: direction !== "inbound",
  });
  if (error) console.error("[bot] logMessage:", error.message);
  await sb
    .from("guest_sessions")
    .update({ last_message_at: new Date().toISOString() })
    .eq("id", session.id);
}

async function logEvent(session: Session, eventType: string, details: any = {}) {
  const sb = svc();
  const { error } = await sb.from("guest_events").insert({
    user_id: session.user_id,
    session_id: session.id,
    booking_id: session.booking_id,
    event_type: eventType,
    details,
  });
  if (error) console.error("[bot] logEvent:", error.message);
}

type ManagerSettings = {
  manager_tg_chat_id: number | null;
  manager_channel: ChannelId | null;
  manager_channel_chat_id: string | null;
  notify_on_inbound: boolean | null;
  notify_on_checkin: boolean | null;
  notify_on_checkout: boolean | null;
  notify_on_complaint: boolean | null;
  guest_channel_url: string | null;
  guest_channel_invite: string | null;
  guest_invite_template: string | null;
  manager_recipients: Array<{ channel: string; chat_id: string }> | null;
};

/** Куда писать менеджеру (старый одиночный адресат). Пока настройки не обновлены — это Telegram. */
function managerRcpt(s: any): Recipient | null {
  const channel = (isChannel(s?.manager_channel) ? s.manager_channel : "telegram") as ChannelId;
  const chatId = s?.manager_channel_chat_id
    ?? (channel === "telegram" && s?.manager_tg_chat_id != null ? String(s.manager_tg_chat_id) : null);
  return chatId ? { channel, chatId } : null;
}

/**
 * Список получателей уведомлений менеджеру. Если задан manager_recipients —
 * берём его (рассылка сразу на несколько мессенджеров/аккаунтов).
 * Иначе — обратная совместимость со старыми полями (один адресат).
 * Дубликаты (один channel+chat_id) убираем.
 */
function managerRecipients(s: any): Recipient[] {
  const raw = Array.isArray(s?.manager_recipients) ? s.manager_recipients : [];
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
  for (const r of raw) push(r?.channel, r?.chat_id ?? r?.chatId);
  if (list.length === 0) {
    const legacy = managerRcpt(s);
    if (legacy) push(legacy.channel, legacy.chatId);
  }
  return list;
}

// Уведомления менеджеру — через ../_shared/mgr_notify.ts (notifyGuestBot / notifyMaidBot).

// ═══════════════════════════════════════════════════════════════════
// ГОРНИЧНЫЕ
// ═══════════════════════════════════════════════════════════════════

interface Maid {
  id: string;
  user_id: string;
  tg_chat_id: number | null;
  channel: ChannelId;
  channel_chat_id: string | null;
  name: string;
  phone: string | null;
  active: boolean;
}

const MAID_COLS = "id, user_id, tg_chat_id, channel, channel_chat_id, name, phone, active";

function maidRcpt(m: { channel?: string | null; channel_chat_id?: string | null; tg_chat_id?: number | null }): Recipient | null {
  const channel = (isChannel(m?.channel) ? m.channel : "telegram") as ChannelId;
  const chatId = m?.channel_chat_id
    ?? (channel === "telegram" && m?.tg_chat_id != null ? String(m.tg_chat_id) : null);
  return chatId ? { channel, chatId } : null;
}

async function findMaidByRcpt(to: Recipient): Promise<Maid | null> {
  const sb = svc();
  const { data } = await sb
    .from("maids")
    .select(MAID_COLS)
    .eq("channel", to.channel)
    .eq("channel_chat_id", to.chatId)
    .eq("active", true)
    .maybeSingle();
  return (data as Maid) || null;
}

async function findMaidByInviteToken(token: string): Promise<Maid | null> {
  const sb = svc();
  const { data } = await sb
    .from("maids")
    .select(MAID_COLS)
    .eq("invite_token", token)
    .maybeSingle();
  return (data as Maid) || null;
}

/** Даты проживания брони гостя для уведомлений менеджеру (вместо номера брони). */
function stayOf(session: { booking_id: unknown; user_id: string }): Promise<string> {
  return stayTextById(svc(), session.booking_id, session.user_id);
}

function fmtDateShort(iso: string | null): string {
  if (!iso) return "?";
  const d = new Date(iso);
  if (isNaN(+d)) return String(iso);
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${dd}.${mm}`;
}

async function logMaidMessage(
  maid: Maid,
  direction: "inbound" | "outbound" | "system",
  sender: "maid" | "bot" | "manager",
  text: string,
  messageId?: string | null,
  photoUrl?: string,
) {
  const to = maidRcpt(maid);
  if (!to) return;
  const sb = svc();
  await sb.from("maid_messages").insert({
    user_id: maid.user_id,
    maid_id: maid.id,
    // Старую колонку продолжаем заполнять только для Telegram,
    // чтобы прежние выборки по tg_chat_id не сломались.
    tg_chat_id: to.channel === "telegram" ? Number(to.chatId) : null,
    tg_message_id: to.channel === "telegram" && messageId ? Number(messageId) : null,
    channel: to.channel,
    channel_chat_id: to.chatId,
    direction,
    sender,
    text: text || null,
    photo_url: photoUrl || null,
  });
}

/** Обработка нажатий кнопок горничной. */
async function handleMaidCallback(maid: Maid, to: Recipient, data: string, messageId: string | null): Promise<boolean> {
  const sb = svc();

  const [action, cleaningId] = data.split(":");
  if (!cleaningId) return false;

  const { data: cleaning } = await sb
    .from("cleanings")
    .select("id, user_id, booking_id, realty_id, apartment_title, maid_id, scheduled_date, scheduled_time, status, offered_to, rescheduled_from")
    .eq("id", cleaningId)
    .maybeSingle();

  if (!cleaning || cleaning.user_id !== maid.user_id) {
    await send(to, "Уборка не найдена или уже неактуальна.");
    return true;
  }

  if (action === "maid_accept") {
    if (cleaning.status !== "pending_response") {
      // Кто-то уже принял
      if (cleaning.maid_id && cleaning.maid_id !== maid.id) {
        await send(to, `Эта уборка уже принята другой горничной. Спасибо.`);
      } else {
        await send(to, `Статус уборки: ${cleaning.status}.`);
      }
      return true;
    }
    await sb.from("cleanings").update({
      status: "accepted",
      maid_id: maid.id,
      accepted_at: new Date().toISOString(),
      tg_message_id: to.channel === "telegram" && messageId ? Number(messageId) : null,
      channel: to.channel,
      channel_message_id: messageId,
    }).eq("id", cleaning.id);

    // Убираем предложение у остальных, кому его отправляли
    const offered: string[] = Array.isArray(cleaning.offered_to) ? cleaning.offered_to : [];
    for (const otherId of offered) {
      if (otherId === maid.id) continue;
      const { data: other } = await sb.from("maids").select("channel, channel_chat_id, tg_chat_id").eq("id", otherId).maybeSingle();
      const otherTo = other ? maidRcpt(other) : null;
      if (otherTo) {
        await send(otherTo, `ℹ️ Уборка (${htmlEscape(cleaning.apartment_title || "")}, ${fmtDateShort(cleaning.scheduled_date)}) уже принята другой горничной.`);
      }
    }

    await send(to, `✅ Спасибо. Уборка <b>${fmtDateShort(cleaning.scheduled_date)}</b> за вами.`);
    // Обычное принятие — в сводку 17:00; после переноса — сразу «согласна на перенос».
    await onCleaningAccepted(sb, maid.user_id, cleaning, maid.name);
    return true;
  }

  if (action === "maid_decline") {
    if (cleaning.status !== "pending_response") {
      await send(to, `Уборка уже в статусе: ${cleaning.status}.`);
      return true;
    }
    // Если уборку предлагали ещё кому-то — не отменяем; иначе снимаем исполнителя
    const offered: string[] = Array.isArray(cleaning.offered_to) ? cleaning.offered_to : [];
    const others = offered.filter((id) => id !== maid.id);
    const updatePatch: any = { declined_at: new Date().toISOString(), offered_to: others };
    if (others.length === 0) updatePatch.status = "declined";
    await sb.from("cleanings").update(updatePatch).eq("id", cleaning.id);

    await send(to, `❌ Хорошо, передали менеджеру. Уборка <b>${fmtDateShort(cleaning.scheduled_date)}</b>.`);
    await onCleaningDeclined(sb, maid.user_id, cleaning, maid.name, others.length === 0);
    return true;
  }

  if (action === "maid_on_site") {
    if (cleaning.maid_id !== maid.id) {
      await send(to, "Эта уборка не назначена вам.");
      return true;
    }
    if (cleaning.status === "completed") {
      await send(to, "Уборка уже завершена.");
      return true;
    }
    await sb.from("cleanings").update({
      status: "on_site",
      on_site_at: new Date().toISOString(),
    }).eq("id", cleaning.id);

    const kb: Btn[][] = [[{ text: "✅ Уборка завершена", data: `maid_completed:${cleaning.id}` }]];
    await send(to, `🏠 Отмечено: вы на месте.\n📍 ${htmlEscape(cleaning.apartment_title || "")}\n\nКогда закончите — нажмите кнопку ниже.`, kb);
    // «На месте» — только в сводку 17:00 (если не завершила — попадёт в «проблемы статуса»).
    return true;
  }

  if (action === "maid_completed") {
    if (cleaning.maid_id !== maid.id) {
      await send(to, "Эта уборка не назначена вам.");
      return true;
    }
    if (cleaning.status === "completed") {
      await send(to, "Уборка уже отмечена как завершённая.");
      return true;
    }
    await sb.from("cleanings").update({
      status: "completed",
      completed_at: new Date().toISOString(),
    }).eq("id", cleaning.id);

    await send(to, `✅ Спасибо! Уборка отмечена как завершённая.\n📍 ${htmlEscape(cleaning.apartment_title || "")}`);
    // «Завершила» — только в сводку 17:00.
    return true;
  }

  if (action === "maid_supply") {
    // Помечаем «ждём описание расходника» служебной записью в переписке
    await sb.from("maid_messages").insert({
      user_id: maid.user_id,
      maid_id: maid.id,
      tg_chat_id: to.channel === "telegram" ? Number(to.chatId) : null,
      channel: to.channel,
      channel_chat_id: to.chatId,
      direction: "system",
      sender: "bot",
      text: `awaiting_supply:${cleaning.id}`,
    });
    await send(to, `📦 Напишите, что нужно докупить — можно текстом и/или фото.\nВаше следующее сообщение будет отправлено менеджеру как заявка.`);
    return true;
  }

  return false;
}

/** Горничная перешла по ссылке-приглашению: привязываем её чат к каналу. */
async function handleMaidStart(to: Recipient, token: string, from: InboundEvent["from"]) {
  const maid = await findMaidByInviteToken(token);
  if (!maid) {
    await send(to, "Ссылка-приглашение недействительна или уже использована. Попросите менеджера прислать новую.");
    return;
  }
  const sb = svc();
  await sb.from("maids").update({
    // tg_chat_id заполняем только для Telegram — в других каналах его нет.
    tg_chat_id: to.channel === "telegram" ? Number(to.chatId) : null,
    channel: to.channel,
    channel_chat_id: to.chatId,
    invite_token: null,
    updated_at: new Date().toISOString(),
  }).eq("id", maid.id);

  const bound: Maid = { ...maid, channel: to.channel, channel_chat_id: to.chatId };
  const displayName = maid.name || [from?.firstName, from?.lastName].filter(Boolean).join(" ") || "";
  const welcome = `Здравствуйте, <b>${htmlEscape(displayName)}</b>.\n\nКогда появится новая уборка, вы получите сообщение с двумя кнопками: <b>Принять</b> или <b>Отказаться</b>.\n\nНапишите любое сообщение в этот чат — менеджер его увидит и ответит.`;
  await send(to, welcome);
  await logMaidMessage(bound, "outbound", "bot", welcome);

  await onMaidJoined(sb, maid.user_id, maid.id, displayName, CHANNEL_TITLE[to.channel]);
}

async function handleMaidFreeText(maid: Maid, to: Recipient, text: string, messageId: string | null, photoUrl?: string) {
  const sb = svc();

  // Ждём ли мы описание расходника (последняя служебная запись awaiting_supply:<id>)
  const { data: sysMsg } = await sb
    .from("maid_messages")
    .select("id, text")
    .eq("maid_id", maid.id)
    .eq("direction", "system")
    .like("text", "awaiting_supply:%")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (sysMsg?.text) {
    const cleaningId = String(sysMsg.text).replace("awaiting_supply:", "");
    const { data: cleaning } = await sb
      .from("cleanings")
      .select("realty_id, apartment_title")
      .eq("id", cleaningId)
      .maybeSingle();
    await sb.from("supply_requests").insert({
      user_id: maid.user_id,
      maid_id: maid.id,
      realty_id: cleaning?.realty_id ?? null,
      text: text || null,
      photo_url: photoUrl || null,
    });
    // Снимаем маркер ожидания
    await sb.from("maid_messages").delete().eq("id", sysMsg.id);

    await logMaidMessage(maid, "inbound", "maid", text, messageId, photoUrl);
    await send(to, `📦 Заявка на расходники принята. Менеджер уведомлён.`);
    await notifyMaidBot(sb, maid.user_id, card("📦", "Заявка на расходники", { apt: cleaning?.apartment_title || null }, [
      `От: <b>${htmlEscape(maid.name)}</b>`,
      htmlEscape(text || "(без описания)"),
      photoUrl ? `<a href="${photoUrl}">фото</a>` : null,
    ]), { flag: "notify_on_supply_request" });
    return;
  }

  // Обычное сообщение горничной → чат с менеджером
  await logMaidMessage(maid, "inbound", "maid", text, messageId, photoUrl);
  await notifyMaidBot(sb, maid.user_id, card("💬", `${maid.name || "Горничная"} пишет`, {}, [
    htmlEscape(text),
    photoUrl ? `<a href="${photoUrl}">фото</a>` : null,
  ]), { flag: "notify_on_inbound" });
}

// ═══════════════════════════════════════════════════════════════════
// БЛОКИ ИНСТРУКЦИЙ ДЛЯ ГОСТЯ
// ═══════════════════════════════════════════════════════════════════

// Список полей, которые менеджер реально редактирует в приложении
// (раздел «Инструкции для гостей»). Всё остальное, что могло остаться
// в базе от старых версий формы, бот игнорирует — иначе гостю уходят
// данные, которые менеджер не видит и не может исправить.
const INSTRUCTION_FORM_FIELDS = [
  "apartment_title",
  "full_address",
  "checkin_from",
  "checkin_instruction",
  "checkout_until",
  "wifi_ssid",
  "wifi_password",
  "smoking_policy",
  "pets_policy",
  "quiet_hours",
  "other_rules",
  "ai_instructions",
  "geo_lat",
  "geo_lng",
  "map_points",
] as const;

function pickFormFields(instr: any): any {
  if (!instr) return instr;
  const out: Record<string, any> = {};
  for (const key of INSTRUCTION_FORM_FIELDS) out[key] = (instr as any)[key] ?? null;
  return out;
}

// ─── Точки на карте ───
// geo_lat/geo_lng — вход в дом; map_points — дополнительные точки
// с подписью менеджера: [{ label, lat, lng }].
type MapPoint = { label: string; lat: number; lng: number };

function validCoord(lat: unknown, lng: unknown): boolean {
  const a = Number(lat), b = Number(lng);
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a) <= 90 && Math.abs(b) <= 180 && !(a === 0 && b === 0);
}
function entrancePoint(instr: any): { lat: number; lng: number } | null {
  if (!instr || instr.geo_lat == null || instr.geo_lng == null) return null;
  return validCoord(instr.geo_lat, instr.geo_lng) ? { lat: Number(instr.geo_lat), lng: Number(instr.geo_lng) } : null;
}
function extraPoints(instr: any): MapPoint[] {
  const raw = Array.isArray(instr?.map_points) ? instr.map_points : [];
  return raw
    .filter((p: any) => p && validCoord(p.lat, p.lng))
    .map((p: any) => ({ label: String(p.label ?? "").trim() || "Точка", lat: Number(p.lat), lng: Number(p.lng) }))
    .slice(0, 10);
}
/** Ссылка на точку в Яндекс Картах. Порядок в pt — долгота, широта. */
function yandexMapUrl(lat: number, lng: number): string {
  return `https://yandex.ru/maps/?pt=${lng},${lat}&z=18&l=map`;
}
/** Та же ссылка для вставки в HTML-атрибут href (амперсанды экранированы). */
function yandexMapHref(lat: number, lng: number): string {
  return yandexMapUrl(lat, lng).replace(/&/g, "&amp;");
}

function blockAddress(instr: any): string | null {
  if (!instr) return null;
  const parts: string[] = [];
  const entrance = entrancePoint(instr);
  const extras = extraPoints(instr);
  const head: string[] = [];
  if (instr.full_address) head.push(htmlEscape(instr.full_address));
  if (entrance) head.push(`🗺 <a href="${yandexMapHref(entrance.lat, entrance.lng)}">Вход на Яндекс Картах</a>`);
  if (head.length) parts.push(`📍 <b>Адрес</b>\n${head.join("\n")}`);
  if (extras.length) {
    parts.push(`📌 <b>Полезные точки</b>\n` +
      extras.map((p) => `• <a href="${yandexMapHref(p.lat, p.lng)}">${htmlEscape(p.label)}</a>`).join("\n"));
  }
  return parts.length ? parts.join("\n\n") : null;
}

/** Точка входа отдельным сообщением-геопозицией (после текста с адресом). */
async function sendEntrancePin(to: Recipient, instr: any, session: Session | null = null): Promise<void> {
  const p = entrancePoint(instr);
  if (!p) return;
  const r = await sendLocation(to, { lat: p.lat, lng: p.lng, title: "Вход в дом", address: instr?.full_address ?? "" });
  if ((r as any)?.ok && session) await logMessage(session, "bot", "📍 Точка входа на карте", { kind: "location", lat: p.lat, lng: p.lng });
}
function blockCheckin(instr: any): string | null {
  if (!instr) return null;
  const parts: string[] = [];
  if (instr.checkin_from)         parts.push(`🕒 <b>Заезд с</b> ${htmlEscape(instr.checkin_from)}`);
  if (instr.checkin_instruction)  parts.push(`🔑 <b>Как попасть в квартиру</b>\n${htmlEscape(instr.checkin_instruction)}`);
  return parts.length ? parts.join("\n\n") : null;
}
function blockWifi(instr: any): string | null {
  if (!instr) return null;
  const parts: string[] = [];
  if (instr.wifi_ssid)     parts.push(`📶 <b>Сеть</b> <code>${htmlEscape(instr.wifi_ssid)}</code>`);
  if (instr.wifi_password) parts.push(`🔑 <b>Пароль</b> <code>${htmlEscape(instr.wifi_password)}</code>`);
  return parts.length ? parts.join("\n") : null;
}
function blockRules(instr: any): string | null {
  if (!instr) return null;
  const parts: string[] = [];
  if (instr.smoking_policy) parts.push(`🚭 <b>Курение:</b> ${htmlEscape(instr.smoking_policy)}`);
  if (instr.pets_policy)    parts.push(`🐾 <b>Животные:</b> ${htmlEscape(instr.pets_policy)}`);
  if (instr.quiet_hours)    parts.push(`🤫 <b>Тишина:</b> ${htmlEscape(instr.quiet_hours)}`);
  if (instr.other_rules)    parts.push(`📋 <b>Другие правила</b>\n${htmlEscape(instr.other_rules)}`);
  return parts.length ? parts.join("\n") : null;
}
function blockCheckout(instr: any): string | null {
  if (!instr) return null;
  const parts: string[] = [];
  if (instr.checkout_until)     parts.push(`🕒 <b>Выезд до</b> ${htmlEscape(instr.checkout_until)}`);
  return parts.length ? parts.join("\n\n") : null;
}
function blockHelp(_instr: any): string {
  return [
    "📞 <b>Контакты</b>",
    "Напишите любое сообщение — менеджер увидит его и ответит.",
  ].join("\n");
}

function buildAiSystemPrompt(instr: any, stage: GuestStage | null = null): string {
  // До дня заезда адрес, коды и пароли ИИ не получает вовсе.
  const early = stage === "before";
  const facts: string[] = [];
  if (instr?.apartment_title)     facts.push(`Название квартиры: ${instr.apartment_title}`);
  if (instr?.full_address && !early) facts.push(`Полный адрес: ${instr.full_address}`);
  const entranceGeo = early ? null : entrancePoint(instr);
  if (entranceGeo) facts.push(`Вход в дом на Яндекс Картах: ${yandexMapUrl(entranceGeo.lat, entranceGeo.lng)}`);
  if (!early) for (const p of extraPoints(instr)) facts.push(`Точка «${p.label}» на Яндекс Картах: ${yandexMapUrl(p.lat, p.lng)}`);
  if (instr?.checkin_from)        facts.push(`Заезд с: ${instr.checkin_from}`);
  if (instr?.checkin_instruction && !early) facts.push(`Как попасть в квартиру: ${instr.checkin_instruction}`);
  if (instr?.wifi_ssid && !early) facts.push(`Wi-Fi сеть: ${instr.wifi_ssid}`);
  if (instr?.wifi_password && !early) facts.push(`Wi-Fi пароль: ${instr.wifi_password}`);
  if (instr?.smoking_policy)      facts.push(`Курение: ${instr.smoking_policy}`);
  if (instr?.pets_policy)         facts.push(`Животные: ${instr.pets_policy}`);
  if (instr?.quiet_hours)         facts.push(`Часы тишины: ${instr.quiet_hours}`);
  if (instr?.other_rules)         facts.push(`Другие правила: ${instr.other_rules}`);
  if (instr?.checkout_until)      facts.push(`Выезд до: ${instr.checkout_until}`);

  const factsBlock = facts.length ? facts.join("\n") : "(Структурированные данные о квартире не заполнены.)";
  const aiExtra = (instr?.ai_instructions ?? "").toString().trim() || "(Дополнительные инструкции не заданы.)";

  return [
    "Ты — AI-помощник для гостя, который снял конкретную квартиру посуточно. Отвечай коротко, вежливо, на русском языке.",
    "",
    "ЖЕСТКИЕ ПРАВИЛА (нарушать НЕЛЬЗЯ):",
    "1. Используй ТОЛЬКО информацию из блока «ДАННЫЕ КВАРТИРЫ» ниже. Любые внешние знания запрещены.",
    "2. НИКОГДА не выдумывай адреса, коды, пароли, телефоны, правила, время, цены, названия мест, расстояния. Нет в данных — ты НЕ ЗНАЕШЬ ответа.",
    "3. Если вопрос выходит за рамки данных — НЕ пиши «не знаю» и «спросите менеджера», а поставь в конце ответа метку " + AI_NEED_MANAGER + " (система сама позовёт менеджера). Если ответа нет совсем — ответь только меткой " + AI_NEED_MANAGER + ". Если на часть вопроса ответ есть — ответь на эту часть и добавь метку.",
    "4. Не предлагай внешние карты, гугл, яндекс, магазины, аптеки, транспорт и т.п., если это явно не указано в данных.",
    "5. Ответ — обычный текст (легкая Markdown-вёрстка допустима), без HTML-тегов, без вымышленных линков. Коротко, по делу, 1–5 предложений.",
    "6. Не придумывай за гостя что он хочет сделать. Не выполняй действия от его имени в каких-либо внешних сервисах.",
    "7. Если гость просит решить проблему быта (поломка, шум соседей, пропал свет, горячая вода) — если в данных нет чёткого решения, поставь метку " + AI_NEED_MANAGER + ".",
    ...(early ? ["8. День заезда ещё не наступил. НЕ сообщай адрес, коды, пароли, Wi-Fi и способ попасть в квартиру, даже если они есть в дополнительных инструкциях. На такие вопросы отвечай: «Адрес, как попасть в квартиру и Wi-Fi я пришлю в день заезда»."] : []),
    "",
    "=== ДАННЫЕ КВАРТИРЫ (единственный допустимый источник) ===",
    factsBlock,
    "",
    "=== ДОПОЛНИТЕЛЬНЫЕ ИНСТРУКЦИИ ОТ МЕНЕДЖЕРА ПО ЭТОЙ КВАРТИРЕ ===",
    aiExtra,
    "",
    "Если нужен менеджер — не отправляй гостя искать его сам, просто поставь метку " + AI_NEED_MANAGER + ". Менеджер видит этот чат и ответит здесь же.",
  ].join("\n");
}

/** «12.11» из даты брони. */
function ddmm(d: string | null | undefined): string {
  const s = String(d || "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s.slice(8, 10)}.${s.slice(5, 7)}` : "";
}

/** «через 5 дней» до даты заезда. */
function daysUntilText(begin: string | null | undefined): string {
  const n = Math.round((Date.parse(String(begin).slice(0, 10)) - Date.parse(todayMsk())) / 86400000);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n === 1) return "завтра";
  const m10 = n % 10, m100 = n % 100;
  const w = m10 === 1 && m100 !== 11 ? "день" : (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) ? "дня" : "дней";
  return `через ${n} ${w}`;
}

/** Текст до дня заезда: дата и время, без адреса и кодов. */
function blockBeforeArrival(instr: any, begin: string | null | undefined): string {
  const from = instr?.checkin_from || "14:00";
  const until = daysUntilText(begin);
  return `🗓 <b>Заезд ${ddmm(begin)} с ${htmlEscape(from)}</b>${until ? `, ${until}` : ""}.\n\nАдрес, как попасть в квартиру и Wi-Fi я пришлю в день заезда.`;
}

/** Полная информация к заезду (день заезда). */
function blockArrivalInfo(instr: any): string | null {
  const blocks: string[] = [];
  const addr = blockAddress(instr);  if (addr) blocks.push(addr);
  const cin  = blockCheckin(instr);  if (cin)  blocks.push(cin);
  const wifi = blockWifi(instr);     if (wifi) blocks.push(wifi);
  return blocks.length ? blocks.join("\n\n━━━━━━━━━━━━━━━\n\n") : null;
}

function buildWelcomeMessage(fromName: string, instr: any, stage: GuestStage | null = null, begin: string | null = null): string {
  const hello = `Здравствуйте, ${htmlEscape(fromName || "гость")}! 👋\n\nВаше бронирование найдено.`;
  if (stage === "before") {
    const rules = blockRules(instr);
    return `${hello}\n\n${blockBeforeArrival(instr, begin)}${rules ? `\n\n━━━━━━━━━━━━━━━\n\n${rules}` : ""}\n\n💬 Если есть вопросы — напишите сюда.`;
  }
  const greeting = `${hello} Вот всё, что нужно знать:`;
  const blocks: string[] = [];
  const addr = blockAddress(instr);     if (addr)     blocks.push(addr);
  const cin  = blockCheckin(instr);     if (cin)      blocks.push(cin);
  const wifi = blockWifi(instr);        if (wifi)     blocks.push(wifi);
  const rules = blockRules(instr);      if (rules)    blocks.push(rules);
  const cout = blockCheckout(instr);    if (cout)     blocks.push(cout);
  if (!blocks.length) return `${greeting}\n\nИнструкция по заселению ещё не заполнена менеджером. Я уже сообщил ему — он скоро свяжется с вами.\n\nВы можете написать сюда любой вопрос — я передам менеджеру.`;
  return `${greeting}\n\n${blocks.join("\n\n━━━━━━━━━━━━━━━\n\n")}\n\n💬 Если что-то непонятно — напишите сюда, я передам менеджеру.`;
}

function ddmmyyyy(d: string | Date | null | undefined): string {
  if (!d) return "";
  const dt = typeof d === "string" ? new Date(d) : d;
  if (Number.isNaN(dt.getTime())) return "";
  const dd = String(dt.getDate()).padStart(2, "0");
  const mm = String(dt.getMonth() + 1).padStart(2, "0");
  return `${dd}.${mm}.${dt.getFullYear()}`;
}

// ─── Итог отправок гостю (договор, оплата, залог) одним сообщением ───
// При запуске бота результаты собираются в StartReport и уходят менеджеру одной
// карточкой «Гостю всё отправлено» / «…всё, кроме: …». Вне запуска успешные
// отправки молчат, ошибки и предупреждения уходят сразу.
type RepItem = { what: "договор" | "оплата" | "залог"; ok: boolean | null; text: string; extra?: string };
type StartReport = RepItem[];

function sessionHead(session: Session, guest?: string | null) {
  return bookingHead(svc(), session.user_id, session.booking_id, guest || null);
}

async function reportItem(session: Session, rep: StartReport | undefined, item: RepItem): Promise<void> {
  if (rep) { rep.push(item); return; }
  if (item.ok === true) return;
  const title = item.what === "договор" ? "Договор: нужна проверка" : item.what === "оплата" ? "Оплата: нужна проверка" : "Залог: нужна проверка";
  await notifyGuestBot(svc(), session.user_id, card(item.ok === false ? "❌" : "⚠️", title, await sessionHead(session), [item.text, item.extra]));
}

function sumRub(n: number): string {
  return n.toLocaleString("ru-RU", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

async function sendStartReport(session: Session, rep: StartReport, fromName: string, channel: ChannelId, repeat: boolean): Promise<void> {
  const failed = rep.filter((i) => i.ok === false);
  if (repeat && failed.length === 0) return; // повторный вход без проблем — менеджеру не пишем
  const okCount = rep.filter((i) => i.ok !== false).length;
  const what = [...new Set(failed.map((i) => i.what))].join(", ");
  let icon = "📨", title = "Гостю всё отправлено";
  if (repeat) { icon = "⚠️"; title = `Гость вернулся в бот, не отправлено: ${what}`; }
  else if (failed.length && okCount) { icon = "⚠️"; title = `Гостю отправлено всё, кроме: ${what}`; }
  else if (failed.length) { icon = "❌"; title = `Гостю не отправлено: ${what}`; }
  else if (rep.length === 0) { icon = "🟢"; title = "Гость запустил бота"; }
  const lines: string[] = [`Бот: ${CHANNEL_TITLE[channel]}${fromName ? ` · ${htmlEscape(fromName)}` : ""}`];
  for (const i of rep) lines.push(`${i.text}${i.ok === true ? " ✓" : i.ok === false ? " ✗" : ""}`);
  for (const i of rep) if (i.extra) lines.push(i.extra);
  await notifyGuestBot(svc(), session.user_id, card(icon, title, await sessionHead(session, fromName), lines));
}

// Автосоздание договора Okidoki при первом старте гостя (если включён auto_send).
// Возвращает ссылку, если договор создан или уже был, иначе null.
async function maybeCreateContract(session: Session, rep?: StartReport): Promise<string | null> {
  const sb = svc();

  // 1) Достаём бронь + настройки менеджера
  const { data: bk } = await sb
    .from("rc_bookings")
    .select("*")
    .eq("user_id", session.user_id)
    .eq("booking_id", session.booking_id)
    .maybeSingle();
  if (!bk) return null;

  // Договор уже подписан (в ОкиДоки или отмечен менеджером вручную) — ссылка не нужна.
  if (bk.manual_signed_at || bk.contract_signed_at || Number(bk.contract_status_internal) === 2) return null;

  // Если ссылка уже есть — просто вернём её
  if (bk.okidoki_link) return String(bk.okidoki_link);

  const { data: ms } = await sb
    .from("manager_settings")
    .select("okidoki_api_key, okidoki_signer_card_id, okidoki_auto_send, okidoki_field_mapping")
    .eq("user_id", session.user_id)
    .maybeSingle();

  if (!ms?.okidoki_auto_send) return null;   // авто-отправка выключена
  if (!ms.okidoki_api_key)   return null;    // не настроен ключ

  // 2) Ищем шаблон квартиры
  const { data: apt } = await sb
    .from("apartment_contract_templates")
    .select("okidoki_template_id, field_mapping, okidoki_object_id, deposit")
    .eq("user_id", session.user_id)
    .eq("realty_id", bk.realty_id)
    .maybeSingle();

  if (!apt?.okidoki_template_id) {
    console.log(`[bot] maybeCreateContract: нет шаблона для realty ${bk.realty_id}`);
    await reportItem(session, rep, {
      what: "договор", ok: false,
      text: "Договор — не создан: для квартиры не назначен шаблон ОкиДоки («Договоры (Okidoki)» → «Квартиры и шаблоны»)",
    });
    return null;
  }

  // ВАЖНО: keyword'ы должны СОВПАДАТЬ с названиями полей в шаблоне Okidoki.
  // «Описание и адрес квартиры» — выпадающий список. Передаём значение = ID объекта
  // из настроек шаблона Okidoki (хранится в apartment_contract_templates.okidoki_object_id).
  const DEFAULT_MAPPING: Record<string, string> = {
    begin_date:            "Дата заселения",
    end_date:              "Дата выселения",
    nights:                "Количество суток",
    price_per_night:       "Цена в сутки",
    price_total:           "Полная стоимость",
    prepaid:               "Оплачено",
    deposit:               "Обеспечительный платеж",
    apartment_object:      "Описание и адрес квартиры",
  };
  const userMapping: Record<string, string> = (ms.okidoki_field_mapping as any) || {};
  const aptMapping: Record<string, string> = apt.field_mapping || {};
  const mapping: Record<string, string> = { ...DEFAULT_MAPPING, ...userMapping, ...aptMapping };
  const nights = Math.max(1, Math.round(
    (new Date(bk.end_date).getTime() - new Date(bk.begin_date).getTime()) / (1000 * 60 * 60 * 24),
  ));
  const priceTotal = Number(bk.amount || 0);
  const prepaid = Number(bk.prepayment || 0);
  const remaining = Math.max(0, priceTotal - prepaid);
  const pricePerNight = nights > 0 ? Math.round((priceTotal / nights) * 100) / 100 : priceTotal;

  const deposit = Number(apt.deposit ?? 0);
  const aptObjectId = String(apt.okidoki_object_id || "");
  const logical: Record<string, string> = {
    begin_date:      ddmmyyyy(bk.begin_date),
    end_date:        ddmmyyyy(bk.end_date),
    nights:          String(nights),
    price_total:     String(priceTotal),
    price_per_night: String(pricePerNight),
    prepaid:         String(prepaid),
    remaining:       String(remaining),
    deposit:         String(deposit),
    apartment_title:       String(bk.apartment_title || ""),
    apartment_object:      aptObjectId,
  };
  const entities: Array<{ keyword: string; value: string }> = [];
  for (const [logicalKey, keyword] of Object.entries(mapping)) {
    if (!keyword) continue;
    const v = logical[logicalKey] ?? "";
    if (v === "") continue;
    entities.push({ keyword: String(keyword), value: v });
  }

  const system_entities: Array<{ keyword: string; value: string }> = [];
  if (bk.client_fio) {
    const parts = String(bk.client_fio).trim().split(/\s+/);
    if (parts[0]) system_entities.push({ keyword: "client_last_name",   value: parts[0] });
    if (parts[1]) system_entities.push({ keyword: "client_first_name",  value: parts[1] });
    if (parts[2]) system_entities.push({ keyword: "client_middle_name", value: parts[2] });
  }
  if (bk.client_phone) system_entities.push({ keyword: "client_phone_number", value: String(bk.client_phone) });

  const callback_url = `${SUPABASE_URL}/functions/v1/okidoki-callback`;
  const contractBody: Record<string, unknown> = {
    external_id: String(bk.booking_id),
    template_id: apt.okidoki_template_id,
    source: "GreenYard",
    entities,
    system_entities,
    callback_url,
    api_key: ms.okidoki_api_key,
  };
  if (ms.okidoki_signer_card_id) contractBody.actual_user_card_id = ms.okidoki_signer_card_id;

  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 20000);
    const r = await fetch("https://api.doki.online/external/contract", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(contractBody),
      signal: ac.signal,
    });
    clearTimeout(t);
    const text = await r.text();
    let data: any; try { data = JSON.parse(text); } catch { data = text; }
    if (!r.ok) {
      console.error("[bot] okidoki contract error:", r.status, text);
      await reportItem(session, rep, { what: "договор", ok: false, text: `Договор — не создан: ${htmlEscape(String(data?.error || data || r.status).slice(0, 300))}` });
      return null;
    }
    const link = data?.link || "";
    const contract_id = data?.contract_id || "";
    const statusName = data?.status?.name || "";
    const statusInternal = data?.status?.internal_id ?? null;
    await sb.from("rc_bookings").update({
      okidoki_contract_id: contract_id,
      okidoki_link: link,
      contract_status: statusName,
      contract_status_internal: statusInternal,
      contract_updated_at: new Date().toISOString(),
    }).eq("user_id", session.user_id).eq("booking_id", session.booking_id);

    // Если черновик (internal_id=0) — гостю не отправляем, а уведомляем менеджера с деталями
    if (statusInternal === 0) {
      const sentKeywords = entities.map((e) => `• ${htmlEscape(e.keyword)}: <code>${htmlEscape(e.value)}</code>`).join("\n");
      await reportItem(session, rep, {
        what: "договор", ok: false,
        text: `Договор — остался черновиком в ОкиДоки, гостю не отправлен: поля шаблона не совпали с переданными. <a href="${link}">Открыть черновик</a>`,
        extra: `<b>Передано в ОкиДоки:</b>\n${sentKeywords}`,
      });
      return null;
    }

    return link || null;
  } catch (e) {
    console.error("[bot] okidoki contract exception:", e);
    await reportItem(session, rep, { what: "договор", ok: false, text: "Договор — не создан: ОкиДоки не ответил" });
    return null;
  }
}

/**
 * Отправляет гостю ссылку на оплату остатка по брони.
 *
 * Сумма — задолженность (полная стоимость минус внесённая предоплата).
 * Если долга нет, ничего не отправляем. Способ оплаты (ссылка Точки,
 * QR СБП или реквизиты) арендодатель выбирает в настройках приложения.
 *
 * @param silent при ручном нажатии кнопки гостю нужно ответить всегда,
 *               при автоматической отправке — молчим, если платить нечего.
 */
async function sendPaymentLink(to: Recipient, session: Session, silent: boolean, rep?: StartReport): Promise<void> {
  const sb = svc();
  let res;
  try {
    res = await ensureBookingPayment(sb, session.user_id, session.booking_id);
  } catch (e) {
    console.error("[bot] ensureBookingPayment:", (e as Error).message);
    if (!silent) await send(to, "Не получилось подготовить оплату. Менеджер уже знает и свяжется с вами.");
    await reportItem(session, rep, { what: "оплата", ok: false, text: `Оплата — не создана: ${htmlEscape(String((e as Error).message).slice(0, 300))}` });
    return;
  }

  if (res.kind === "disabled") {
    if (!silent) await send(to, "Онлайн-оплата пока недоступна. Напишите сюда — менеджер подскажет, как оплатить.");
    return;
  }
  if (res.kind === "nothing_to_pay") {
    if (!silent) await send(to, "✅ Проживание полностью оплачено, доплачивать ничего не нужно.");
    return;
  }
  if (res.kind === "need_email") {
    const sb = svc();
    await sb.from("guest_sessions").update({ awaiting_email: true }).eq("id", session.id);
    const sum = res.amount.toLocaleString("ru-RU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const ask = `Для оплаты остатка <b>${htmlEscape(sum)} ₽</b> нужна ваша почта — на неё придёт кассовый чек.\n\nНапишите адрес одним сообщением, например: <code>ivan@mail.ru</code>`;
    await send(to, ask);
    await logMessage(session, "bot", ask, { kind: "ask_email", amount: res.amount });
    if (rep) rep.push({ what: "оплата", ok: null, text: `Оплата ${sumRub(res.amount)} ₽ — запрошена почта для чека, ссылка уйдёт после ответа` });
    return;
  }
  if (res.kind === "error") {
    if (!silent) await send(to, "Не получилось подготовить оплату. Менеджер уже знает и свяжется с вами.");
    await reportItem(session, rep, { what: "оплата", ok: false, text: `Оплата — не создана: ${htmlEscape(String(res.reason || "").slice(0, 300))}` });
    return;
  }

  const msg = paymentMessage(res, htmlEscape);
  if (!msg) return;
  const sentRes = await sendMessage(to, msg, { preview: false });
  if (!(sentRes as any)?.ok) {
    await reportItem(session, rep, { what: "оплата", ok: false, text: `Оплата ${sumRub(res.amount)} ₽ — ссылка не доставлена гостю` });
    return;
  }
  await logMessage(session, "bot", msg, {
    kind: "payment_link",
    method: res.method,
    amount: res.amount,
    payment_id: res.paymentId ?? null,
  });
  if (res.paymentId) {
    await sb.from("tochka_payments")
      .update({ sent_at: new Date().toISOString() })
      .eq("id", res.paymentId);
  }
  await reportItem(session, rep, { what: "оплата", ok: true, text: `Оплата ${sumRub(res.amount)} ₽ — ссылка отправлена` });
}

/**
 * Отправляет гостю ссылку на залог (холд на карте).
 * Возвращает true, если сообщение ушло. Ничего не пишет гостю, если у квартиры
 * не указан залог или оплата через Точку выключена.
 */
async function sendDepositLink(to: Recipient, session: Session, source: "bot" | "auto", rep?: StartReport): Promise<boolean> {
  const sb = svc();
  let res;
  try {
    res = await ensureBookingDeposit(sb, session.user_id, session.booking_id, { source });
  } catch (e) {
    console.error("[bot] ensureBookingDeposit:", (e as Error).message);
    await reportItem(session, rep, { what: "залог", ok: false, text: `Залог — не создан: ${htmlEscape(String((e as Error).message).slice(0, 300))}` });
    return false;
  }
  if (res.kind === "no_amount" || res.kind === "disabled" || res.kind === "already_held") return false;
  if (res.kind === "error") {
    await reportItem(session, rep, { what: "залог", ok: false, text: `Залог — не создан: ${htmlEscape(String(res.reason || "").slice(0, 300))}` });
    return false;
  }
  const msg = depositMessage(res, htmlEscape);
  if (!msg) return false;
  const r = await sendMessage(to, msg, { preview: false });
  if (!(r as any)?.ok) {
    await reportItem(session, rep, { what: "залог", ok: false, text: `Залог ${sumRub(res.amount)} ₽ — ссылка не доставлена гостю` });
    return false;
  }
  await logMessage(session, "bot", msg, { kind: "deposit_link", amount: res.amount, deposit_id: res.depositId ?? null });
  if (res.depositId) {
    await sb.from("booking_deposits").update({ sent_at: new Date().toISOString() }).eq("id", res.depositId);
  }
  await reportItem(session, rep, { what: "залог", ok: true, text: `Залог ${sumRub(res.amount)} ₽ — ссылка отправлена` });
  return true;
}

/**
 * Залог при запуске бота. Холд живёт 6 дней, запас 1 день — поэтому:
 *  • до выезда не больше 5 дней — отправляем сразу;
 *  • гость запустил бота рано, а проживание не дольше 5 дней — ссылку пришлёт
 *    ежедневная задача в день заезда (/deposit_autosend);
 *  • проживание дольше 5 дней — автоматически не отправляем, предупреждаем арендодателя.
 */
async function maybeSendDepositOnStart(to: Recipient, session: Session, rep?: StartReport): Promise<void> {
  const sb = svc();
  const { data: bk } = await sb.from("rc_bookings")
    .select("realty_id, begin_date, end_date")
    .eq("user_id", session.user_id)
    .eq("booking_id", session.booking_id)
    .maybeSingle();
  if (!bk) return;
  const toCheckout = daysFromToday(bk.end_date);
  if (toCheckout == null || toCheckout < 0) return;

  if (toCheckout <= AUTO_MAX_DAYS) {
    await sendDepositLink(to, session, "bot", rep);
    return;
  }

  const toCheckin = daysFromToday(bk.begin_date);
  const nights = toCheckin != null ? toCheckout - toCheckin : null;
  const amount = await depositAmountFor(sb, session.user_id, bk.realty_id ?? null);
  const ms = await loadManagerSettings(session.user_id);
  if (!amount || !(ms as any)?.tochka_enabled) return;

  if (toCheckin != null && toCheckin > 0 && nights != null && nights <= AUTO_MAX_DAYS) {
    // отправим в день заезда (/deposit_autosend)
    if (rep) rep.push({ what: "залог", ok: null, text: `Залог ${sumRub(amount)} ₽ — уйдёт автоматически в день заезда (${ddmm(bk.begin_date)})` });
    return;
  }

  // Автоматически залог не уйдёт — предупредим арендодателя.
  await reportItem(session, rep, {
    what: "залог", ok: false,
    text: `Залог ${sumRub(amount)} ₽ — не отправлен: до выезда больше ${AUTO_MAX_DAYS} дней, а холд держится ${HOLD_DAYS} дней. Отправьте вручную в «Брони»`,
  });
}

// ═══════════════════════════════════════════════════════════════════
// СЦЕНАРИИ ГОСТЯ
// ═══════════════════════════════════════════════════════════════════

async function handleStart(to: Recipient, args: string, from: InboundEvent["from"]) {
  const secureId = (args || "").trim();
  const fromName = [from?.firstName, from?.lastName].filter(Boolean).join(" ") || from?.username || "";
  if (!secureId) {
    await send(to, `Здравствуйте! Похоже, вы открыли бота без персональной ссылки.\n\nЕсли вы гость — откройте бота по ссылке от менеджера (в ней данные вашего бронирования).\n\nЕсли вы менеджер — ваш chat_id: <code>${to.chatId}</code>\nСкопируйте его в настройки уведомлений.`);
    return;
  }
  let session = await findSessionBySecureId(secureId);
  if (!session) {
    await send(to, "Ссылка не найдена или устарела. Свяжитесь, пожалуйста, с менеджером — он отправит новую ссылку.");
    return;
  }
  const sb = svc();
  // Гость уже открывал бота из этого же чата — повторно приветствие не шлём.
  const wasStarted = !!session.started_at && session.channel === to.channel && session.channel_chat_id === to.chatId;
  const updatePatch: Record<string, any> = {
    // Telegram-колонки заполняем только для Telegram, чтобы не смешивать данные.
    tg_chat_id: to.channel === "telegram" ? Number(to.chatId) : null,
    tg_username: to.channel === "telegram" ? (from?.username ?? null) : null,
    tg_first_name: from?.firstName ?? null,
    tg_last_name: from?.lastName ?? null,
    channel: to.channel,
    channel_chat_id: to.chatId,
    updated_at: new Date().toISOString(),
  };
  if (!session.started_at) updatePatch.started_at = new Date().toISOString();
  const { data: upd } = await sb
    .from("guest_sessions")
    .update(updatePatch)
    .eq("id", session.id)
    .select(SESSION_COLS)
    .maybeSingle();
  if (upd) session = upd as Session;

  const { id: apartmentId } = await resolveApartmentId(session.user_id, session.realty_id, session.booking_id);
  const instr = await loadInstructions(session.user_id, apartmentId);
  const settings = (await loadManagerSettings(session.user_id)) as ManagerSettings | null;

  if (wasStarted) {
    await handleRepeatStart(to, session, fromName, settings, instr);
    return;
  }

  const st = await loadStage(session);
  const welcome = buildWelcomeMessage(fromName, withBookingTimes(instr, st), st.stage, st.begin);
  await send(to, welcome, guestKeyboard(settings?.guest_channel_url ?? null, Boolean((settings as any)?.tochka_enabled), session.booking_id, st.stage));
  if (st.stage === "arrival" || st.stage === "stay") await sendEntrancePin(to, instr, session);
  // stage в журнале: если приветствие ушло в день заезда, утреннюю «информацию к заезду» не дублируем.
  await logMessage(session, "bot", welcome, { kind: "welcome", stage: st.stage, day: todayMsk() });
  await logEvent(session, "custom", { kind: "bot_started", channel: to.channel, chat_id: to.chatId, from: fromName });

  // Договор, оплата, залог — результаты собираем в один итог менеджеру.
  const report: StartReport = [];
  try {
    const link = await maybeCreateContract(session, report);
    if (link) {
      const msg = `📄 <b>Договор аренды</b>\n\nДля вашего заселения подготовлен договор. Пожалуйста, ознакомьтесь и подпишите по ссылке:\n${htmlEscape(link)}\n\nПосле подписания менеджер получит уведомление и подтвердит вашу бронь.`;
      const r = await sendMessage(to, msg, { preview: true });
      await logMessage(session, "bot", msg, { kind: "okidoki_link", link });
      report.push((r as any)?.ok
        ? { what: "договор", ok: true, text: "Договор — ссылка отправлена" }
        : { what: "договор", ok: false, text: "Договор — ссылка не доставлена гостю" });
    }
  } catch (e) {
    console.error("[bot] maybeCreateContract failed:", e);
    report.push({ what: "договор", ok: false, text: "Договор — ошибка при отправке" });
  }

  // Ссылка на оплату остатка — сразу за договором.
  try {
    await sendPaymentLink(to, session, true, report);
  } catch (e) {
    console.error("[bot] sendPaymentLink failed:", e);
    report.push({ what: "оплата", ok: false, text: "Оплата — ошибка при отправке" });
  }

  // Залог — после оплаты, если холд точно доживёт до выезда.
  try {
    await maybeSendDepositOnStart(to, session, report);
  } catch (e) {
    console.error("[bot] maybeSendDepositOnStart failed:", e);
    report.push({ what: "залог", ok: false, text: "Залог — ошибка при отправке" });
  }

  try { await sendStartReport(session, report, fromName, to.channel, false); }
  catch (e) { console.error("[bot] sendStartReport failed:", e); }
}

/**
 * Повторный вход гостя по ссылке. Без полного приветствия и без уведомления
 * менеджеру «запустил бота»: короткое «С возвращением» и только то, что
 * ещё не сделано — договор (если не подписан), оплата (если есть долг), залог.
 * Если всё сделано — сообщаем, что всё готово, и показываем меню.
 */
async function handleRepeatStart(to: Recipient, session: Session, fromName: string, settings: ManagerSettings | null, instr: any = null) {
  const sb = svc();
  const { data: bk } = await sb.from("rc_bookings")
    .select("amount, prepayment, okidoki_link, contract_signed_at, contract_status_internal, begin_date, end_date, checkin_time, checkout_time, manual_paid_at, manual_signed_at")
    .eq("user_id", session.user_id)
    .eq("booking_id", session.booking_id)
    .maybeSingle();
  const { data: ms } = await sb.from("manager_settings")
    .select("okidoki_auto_send, tochka_enabled")
    .eq("user_id", session.user_id)
    .maybeSingle();

  const tochkaOn = !!ms?.tochka_enabled;
  const signed = !!bk?.manual_signed_at || !!bk?.contract_signed_at || Number(bk?.contract_status_internal) === 2;
  const contractTodo = !!bk && !signed && (!!bk.okidoki_link || !!ms?.okidoki_auto_send);
  const paid = bk ? await paidTochkaSum(sb, session.user_id, session.booking_id) : 0;
  const debt = bk ? Math.round((Number(bk.amount || 0) - Number(bk.prepayment || 0) - paid) * 100) / 100 : 0;
  // Ручная отметка «Оплачено» в приложении — долга нет.
  const payTodo = tochkaOn && debt > 0 && !bk?.manual_paid_at;

  instr = withBookingTimes(instr, bk as any);
  const rawStage = guestStageOf(bk?.begin_date, bk?.end_date);
  // В день заезда после «Я приехал» гость уже живёт в квартире.
  const stage: GuestStage | null = rawStage === "arrival" && session.arrived_at ? "stay" : rawStage;
  let kb = guestKeyboard(settings?.guest_channel_url ?? null, tochkaOn, session.booking_id, stage);
  let needRate = false;
  if (stage === "after") {
    // После выезда — кнопки оценки, если гость ещё не оценил.
    const { data: rv } = await sb.from("guest_reviews").select("rating")
      .eq("user_id", session.user_id).eq("booking_id", session.booking_id).maybeSingle();
    needRate = !rv?.rating;
    if (needRate) kb = [...ratingKeyboard(session.booking_id), ...kb];
  }
  const hello = `С возвращением, ${htmlEscape(fromName || "гость")}! 👋`;
  let msg: string;
  if (!contractTodo && !payTodo) {
    const done: string[] = [];
    if (signed) done.push("договор подписан");
    if (tochkaOn) done.push("проживание оплачено");
    const ready = `✅ Всё готово${done.length ? ": " + done.join(", ") : ""}.`;
    const outTime = htmlEscape(instr?.checkout_until || "12:00");
    // Что показать — зависит от этапа проживания.
    let stageText: string;
    if (stage === "before") stageText = `${ready}\n\n${blockBeforeArrival(instr, bk?.begin_date)}`;
    else if (stage === "arrival") stageText = `${ready}\n\n${blockArrivalInfo(instr) || "Инструкция по заселению ещё не заполнена — менеджер пришлёт её сюда."}\n\nКогда будете в квартире, нажмите «Я приехал».`;
    else if (stage === "stay") stageText = `🏠 Вы у нас до ${ddmm(bk?.end_date)}, выезд до ${outTime}.`;
    else if (stage === "checkout") stageText = `🚪 Сегодня день выезда — выезд до ${outTime}.`;
    else if (stage === "after") stageText = "Спасибо, что были у нас! 🙏 Будем рады видеть вас снова." + (needRate ? " Оцените, пожалуйста, квартиру от 1 до 5." : "");
    else stageText = `${ready}\nАдрес, Wi-Fi и правила — в меню ниже.`;
    msg = `${hello}\n\n${stageText}\n\nЕсли есть вопрос — просто напишите сюда.`;
  } else {
    const left: string[] = [];
    if (contractTodo) left.push("подписать договор");
    if (payTodo) left.push("оплатить проживание");
    msg = `${hello}\n\nОсталось ${left.join(" и ")} — ссылки ниже.`;
  }
  await send(to, msg, kb);
  if (!contractTodo && !payTodo && stage === "arrival") await sendEntrancePin(to, instr, session);
  await logMessage(session, "bot", msg, { kind: "welcome_back", stage, day: todayMsk() });
  await logEvent(session, "custom", { kind: "bot_reopened", channel: to.channel, chat_id: to.chatId, from: fromName });

  // Повторные отправки — менеджеру только итог с ошибками (успешные повторы не шлём).
  const report: StartReport = [];
  if (contractTodo) {
    try {
      const link = await maybeCreateContract(session, report);
      if (link) {
        const c = `📄 <b>Договор аренды</b> ещё не подписан. Подпишите, пожалуйста, по ссылке:\n${htmlEscape(link)}`;
        const r = await sendMessage(to, c, { preview: true });
        await logMessage(session, "bot", c, { kind: "okidoki_link", link });
        report.push((r as any)?.ok
          ? { what: "договор", ok: true, text: "Договор — ссылка отправлена" }
          : { what: "договор", ok: false, text: "Договор — ссылка не доставлена гостю" });
      }
    } catch (e) {
      console.error("[bot] repeat start contract failed:", e);
    }
  }

  if (payTodo) {
    try { await sendPaymentLink(to, session, true, report); }
    catch (e) { console.error("[bot] repeat start payment failed:", e); }
  }

  // Залог — только если холд доживёт до выезда; без повторных предупреждений менеджеру.
  try {
    const toCheckout = daysFromToday(bk?.end_date);
    if (toCheckout != null && toCheckout >= 0 && toCheckout <= AUTO_MAX_DAYS) await sendDepositLink(to, session, "bot", report);
  } catch (e) {
    console.error("[bot] repeat start deposit failed:", e);
  }

  try { await sendStartReport(session, report, fromName, to.channel, true); }
  catch (e) { console.error("[bot] sendStartReport (repeat) failed:", e); }
}

/**
 * Если активных броней несколько — предлагаем гостю выбрать, к какой относится действие.
 * Новые кнопки выбора несут booking_id — последующий клик резолвится точно.
 */
async function askWhichBooking(to: Recipient, cmd: string, activeList: Array<{ booking_id: number; apartment_title: string | null; end_date: string | null }>) {
  const rows: Btn[][] = activeList.map((a) => [{
    text: `${a.apartment_title || "Бронь №" + a.booking_id} · до ${a.end_date ? fmtDateShort(a.end_date) : "?"}`,
    data: cmdWithBooking(cmd, a.booking_id),
  }]);
  await send(to, "У вас несколько активных бронирований. Выберите, к какому относится ваш вопрос:", rows);
}

async function handleCommand(to: Recipient, cmd: string, bookingIdFromCallback: number | null = null) {
  const { session, needChoice, activeCount } = await resolveGuestSession(to, bookingIdFromCallback);
  if (needChoice) {
    const active = await findActiveSessions(to);
    await askWhichBooking(to, cmd, active.map((a) => ({ booking_id: a.booking_id, apartment_title: a.apartment_title, end_date: a.end_date })));
    return;
  }
  if (!session) {
    // Нет активных — если вообще нет сессий, гворим о ссылке; если были но все прошли — о нет активных.
    const any = await findSessionByRcpt(to);
    if (!any) {
      await send(to, "Сначала откройте бота по персональной ссылке от менеджера (она содержит код вашего бронирования).");
    } else {
      await send(to, "У вас нет активных бронирований. Если нужна помощь — напишите сюда, менеджер ответит.");
    }
    return;
  }
  void activeCount;

  const { id: apartmentId } = await resolveApartmentId(session.user_id, session.realty_id, session.booking_id);
  const instrBase = await loadInstructions(session.user_id, apartmentId);
  const settings = (await loadManagerSettings(session.user_id)) as ManagerSettings | null;
  const fallback = "Инструкция ещё не заполнена менеджером. Напишите сюда — менеджер ответит.";
  const st = await loadStage(session);
  const instr = withBookingTimes(instrBase, st);
  const early = st.stage === "before";
  let reply = "";
  switch (cmd) {
    // До дня заезда адрес, Wi-Fi и способ попасть в квартиру не выдаём.
    case "address": case "info": reply = early ? blockBeforeArrival(instr, st.begin) : (blockAddress(instr) || fallback); break;
    case "wifi": reply = early ? blockBeforeArrival(instr, st.begin) : (blockWifi(instr) || fallback); break;
    case "checkin": case "checkin_info": reply = early ? blockBeforeArrival(instr, st.begin) : (blockCheckin(instr) || fallback); break;
    case "problem": {
      // Следующее сообщение гостя (в течение часа) уйдёт менеджеру, не в ИИ.
      await svc().from("guest_sessions").update({
        awaiting_feedback: "problem",
        awaiting_feedback_until: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      }).eq("id", session.id);
      reply = "Опишите, пожалуйста, проблему одним сообщением. Можно приложить фото или видео — я сразу передам менеджеру.";
      await send(to, reply);
      await logMessage(session, "bot", reply, { kind: "command", cmd });
      return;
    }
    case "checkin_ok": {
      // «Всё отлично» под вопросом после заселения: ожидание ответа снимаем, менеджера не беспокоим.
      await svc().from("guest_sessions").update({ awaiting_feedback: null, awaiting_feedback_until: null }).eq("id", session.id);
      const bkR = await loadBookingForReview(session.user_id, session.booking_id);
      const { data: rvR } = await svc().from("guest_reviews").select("checkin_comment")
        .eq("user_id", session.user_id).eq("booking_id", session.booking_id).maybeSingle();
      // Уже написанный гостем комментарий не затираем.
      if (!rvR?.checkin_comment) await upsertReview(session, bkR, { checkin_comment: "Всё отлично 👍" });
      await logMessage(session, "system", "Гость: «Всё отлично 👍» после заселения", { kind: "checkin_ok" });
      reply = "Отлично, рады это слышать! 🙏 Хорошего отдыха. Если что-то понадобится — пишите сюда.";
      break;
    }
    case "extend": {
      const fromName = [session.tg_first_name, session.tg_last_name].filter(Boolean).join(" ") || session.tg_username || "Гость";
      await notifyGuestBot(svc(), session.user_id, card("📅", "Гость хочет продлить проживание", await sessionHead(session, fromName), [
        `Проверьте, свободна ли квартира, и ответьте гостю в приложении: <a href="${APP_URL}">открыть приложение</a>.`,
      ]));
      reply = "Передал менеджеру, что вы хотите продлить проживание. Он проверит, свободна ли квартира, и напишет вам здесь. На сколько суток хотите продлить? Можете написать сюда.";
      break;
    }
    case "checkout": case "checkout_info": reply = blockCheckout(instr) || fallback; break;
    case "rules": reply = blockRules(instr) || "Особых правил нет. Будьте аккуратны и уважайте соседей."; break;
    case "help": reply = blockHelp(instr); break;
    case "pay": case "payment":
      await sendPaymentLink(to, session, false);
      await logMessage(session, "inbound", "Запрос оплаты", { kind: "command", cmd });
      return;
    case "menu": case "start_menu": reply = "Выберите, что вас интересует:"; break;
    default: reply = "Команда не распознана. Используйте кнопки ниже.";
  }
  await send(to, reply, guestKeyboard(settings?.guest_channel_url ?? null, Boolean((settings as any)?.tochka_enabled), session.booking_id, st.stage));
  await logMessage(session, "bot", reply, { kind: "command", cmd });
  if ((cmd === "address" || cmd === "info") && !early) await sendEntrancePin(to, instr, session);
}

async function handleArrival(to: Recipient, from: InboundEvent["from"], kind: "arrived" | "leaving", bookingIdFromCallback: number | null = null) {
  const { session, needChoice } = await resolveGuestSession(to, bookingIdFromCallback);
  if (needChoice) {
    const active = await findActiveSessions(to);
    await askWhichBooking(to, kind === "arrived" ? "i_arrived" : "i_leaving", active.map((a) => ({ booking_id: a.booking_id, apartment_title: a.apartment_title, end_date: a.end_date })));
    return;
  }
  if (!session) { await send(to, "У вас нет активных бронирований. Напишите сюда — менеджер ответит."); return; }
  const fromName = [from?.firstName, from?.lastName].filter(Boolean).join(" ") || from?.username || "";
  const settings = (await loadManagerSettings(session.user_id)) as ManagerSettings | null;
  const st = await loadStage(session);
  // После «Я приехал» в день заезда показываем меню проживания (проблема, продление).
  const kbStage: GuestStage | null = kind === "arrived" && st.stage === "arrival" ? "stay" : st.stage;
  const kb = guestKeyboard(settings?.guest_channel_url ?? null, Boolean((settings as any)?.tochka_enabled), session.booking_id, kbStage);
  // Кнопка из старого меню до дня заезда — менеджеру не сообщаем.
  if (st.stage === "before") {
    const early = `Ваш заезд ${ddmm(st.begin)} — нажмите эту кнопку, когда будете в квартире.`;
    await send(to, early, kb);
    await logMessage(session, "bot", early, { kind: "command", cmd: kind === "arrived" ? "i_arrived" : "i_leaving" });
    return;
  }
  if (kind === "arrived") {
    const reply = "Спасибо! ✅ Я передал менеджеру, что вы приехали. Хорошего отдыха!";
    await send(to, reply, kb);
    await logMessage(session, "bot", reply, { kind: "arrival" });
    await logEvent(session, "checkin", { from: fromName });
    // Первое нажатие: через час спросим, всё ли в квартире в порядке.
    if (!session.arrived_at) {
      const now = Date.now();
      await svc().from("guest_sessions").update({
        arrived_at: new Date(now).toISOString(),
        checkin_ask_due_at: new Date(now + CHECKIN_ASK_DELAY_MS).toISOString(),
      }).eq("id", session.id);
    }
    await notifyGuestBot(svc(), session.user_id, card("✅", "Гость заселился", await sessionHead(session, fromName), ["Гость нажал «Я приехал»"]), { flag: "notify_on_checkin" });
  } else {
    // Горничную предупреждаем один раз — при первом нажатии «Я уезжаю».
    const maidTold = !session.left_at ? await notifyMaidGuestLeft(session) : false;
    const reply = maidTold
      ? "Спасибо, что были у нас! 👋 Мы сообщили горничной, что вы выезжаете."
      : "Спасибо, что были у нас! 👋 Я передал менеджеру, что вы уезжаете.";
    await send(to, reply, kb);
    await logMessage(session, "bot", reply, { kind: "departure" });
    await logEvent(session, "checkout", { from: fromName });
    if (!session.left_at) {
      await svc().from("guest_sessions").update({ left_at: new Date().toISOString() }).eq("id", session.id);
    }
    await notifyGuestBot(svc(), session.user_id, card("👋", "Гость уезжает", await sessionHead(session, fromName), ["Гость нажал «Я уезжаю»"]), { flag: "notify_on_checkout" });
  }
}

/**
 * Гость нажал «Я уезжаю»: горничной, принявшей сегодняшнюю уборку этой брони,
 * сообщаем через бот горничных, что квартира уже свободна.
 * Возвращает true, если сообщение горничной доставлено.
 */
async function notifyMaidGuestLeft(session: Session): Promise<boolean> {
  try {
    const sb = svc();
    const { data: c } = await sb.from("cleanings")
      .select("id, user_id, maid_id, realty_id, apartment_title, scheduled_date, scheduled_time, status")
      .eq("user_id", session.user_id)
      .eq("booking_id", String(session.booking_id))
      .eq("scheduled_date", todayMsk())
      .in("status", ["accepted", "on_site"])
      .not("maid_id", "is", null)
      .limit(1)
      .maybeSingle();
    if (!c) return false;
    const { data: maid } = await sb.from("maids").select("channel, channel_chat_id, tg_chat_id").eq("id", c.maid_id).maybeSingle();
    const to = maid ? maidRcpt(maid) : null;
    if (!to) return false;
    const address = await cleaningAddress(sb, c.user_id, c.realty_id);
    const now = new Date(Date.now() + 3 * 3600000).toISOString().slice(11, 16);
    const time = String(c.scheduled_time || "").slice(0, 5);
    const text = `🔓 Квартира уже свободна — гость выехал в ${now}.\nУборка сегодня${time ? ", " + time : ""}.\n${placeLines(c.apartment_title, address)}`;
    const kb: Btn[][] = c.status === "on_site" ? [] : [[{ text: "🧹 Приступила к уборке", data: `maid_on_site:${c.id}` }]];
    const r = await sendMessage(to, text, { buttons: kb.length ? kb : undefined, botProfile: "maid" });
    if (!r.ok) return false;
    await sb.from("maid_messages").insert({
      user_id: c.user_id,
      maid_id: c.maid_id,
      tg_chat_id: to.channel === "telegram" ? Number(to.chatId) : null,
      tg_message_id: to.channel === "telegram" && r.messageId != null ? Number(r.messageId) : null,
      channel: to.channel,
      channel_chat_id: to.chatId,
      direction: "outbound",
      sender: "bot",
      text: text.replace(/<[^>]+>/g, ""),
    });
    return true;
  } catch (e) {
    console.error("[bot] notifyMaidGuestLeft:", (e as Error).message);
    return false;
  }
}

/** Почта в свободном тексте. */
function extractEmail(text: string): string | null {
  const m = String(text || "").match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  return m ? m[0].toLowerCase() : null;
}

/** Ответ гостя на вопрос о почте для чека. */
async function handleEmailAnswer(to: Recipient, session: Session, text: string): Promise<boolean> {
  const sb = svc();
  const email = extractEmail(text);
  if (!email) {
    await sb.from("guest_sessions").update({ awaiting_email: false }).eq("id", session.id);
    (session as any).awaiting_email = false;
    return false;
  }
  await sb.from("rc_bookings")
    .update({ client_email: email })
    .eq("user_id", session.user_id)
    .eq("booking_id", session.booking_id);
  await sb.from("guest_sessions").update({ awaiting_email: false }).eq("id", session.id);
  (session as any).awaiting_email = false;

  const ok = `Спасибо, чек пришлём на <code>${htmlEscape(email)}</code>. Готовлю ссылку на оплату…`;
  await send(to, ok);
  await logMessage(session, "bot", ok, { kind: "email_saved" });
  await sendPaymentLink(to, session, false);
  return true;
}

// Один запрос к Perplexity Agent API (POST /v1/agent, формат OpenAI Responses).
// Веб-поиск не включаем: бот отвечает только по инструкциям квартиры.
// Возвращает текст ответа или описание ошибки; стоимость — для логов.
async function callPerplexityAgent(
  model: string,
  systemPrompt: string,
  userText: string,
): Promise<{ text: string | null; error: string; costUsd: number | null }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  try {
    const r = await fetch("https://api.perplexity.ai/v1/agent", {
      method: "POST",
      headers: { "Authorization": `Bearer ${PPLX_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        instructions: systemPrompt,
        input: userText,
        max_output_tokens: 700,
      }),
      signal: ctrl.signal,
    });
    const bodyText = await r.text();
    if (!r.ok) return { text: null, error: `http_${r.status}: ${bodyText.slice(0, 200)}`, costUsd: null };
    let data: any;
    try { data = JSON.parse(bodyText); } catch (e) { return { text: null, error: `parse_error: ${String(e)}`, costUsd: null }; }
    const out = (Array.isArray(data?.output) ? data.output : [])
      .filter((o: any) => o?.type === "message")
      .flatMap((o: any) => (Array.isArray(o?.content) ? o.content : []))
      .filter((c: any) => c?.type === "output_text" && typeof c?.text === "string")
      .map((c: any) => c.text)
      .join("")
      .trim();
    const costUsd = Number(data?.usage?.cost?.total_cost);
    // Ответ, обрезанный по лимиту токенов, гостю не отправляем — пробуем следующую модель.
    if (data?.status === "incomplete") return { text: null, error: `incomplete: ${JSON.stringify(data?.incomplete_details ?? null)}`, costUsd: Number.isFinite(costUsd) ? costUsd : null };
    if (!out) return { text: null, error: "empty_response", costUsd: Number.isFinite(costUsd) ? costUsd : null };
    return { text: out, error: "", costUsd: Number.isFinite(costUsd) ? costUsd : null };
  } catch (e) {
    return { text: null, error: `fetch_exception: ${String(e)}`, costUsd: null };
  } finally {
    clearTimeout(timer);
  }
}

// ─── Память диалога для ИИ ─────────────────────────────────────────
const AI_HISTORY_LIMIT = 10;                    // сколько последних сообщений помнит ИИ
const AI_HISTORY_MAX_AGE_MS = 3 * 24 * 3600000; // и не старше 3 суток
const AI_HISTORY_MSG_CHARS = 600;               // длинные сообщения обрезаем
// Служебные сообщения с деньгами, ссылками и почтой в ИИ не передаём.
const AI_HISTORY_SKIP_KINDS = new Set([
  "payment_link", "deposit_link", "okidoki_link", "ask_email", "email_saved", "rating", "rating_reply", "review_ask",
]);

/** Убираем из текста почту, телефоны и ссылки — ИИ они не нужны (152-ФЗ). */
function scrubForAi(s: string): string {
  return s
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[почта скрыта]")
    .replace(/(?:\+7|8)[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}/g, "[телефон скрыт]")
    .replace(/https?:\/\/\S+/g, "[ссылка]");
}

/**
 * Последние сообщения переписки с гостем (без текущего) — чтобы ИИ понимал
 * уточняющие вопросы вроде «а где он?». Гость — user, бот и менеджер — assistant.
 */
async function loadAiHistory(session: Session, currentText: string): Promise<Array<{ role: "user" | "assistant"; content: string }>> {
  try {
    const { data } = await svc()
      .from("guest_messages")
      .select("direction, body, payload, created_at")
      .eq("session_id", session.id)
      .in("direction", ["inbound", "bot", "manager"])
      .gte("created_at", new Date(Date.now() - AI_HISTORY_MAX_AGE_MS).toISOString())
      .order("created_at", { ascending: false })
      .limit(AI_HISTORY_LIMIT + 1);
    const rows = (data || []).slice();
    // Самое свежее входящее — это текущий вопрос, его передаём отдельно.
    if (rows[0]?.direction === "inbound" && String(rows[0]?.body || "").trim() === currentText.trim()) rows.shift();
    return rows
      .slice(0, AI_HISTORY_LIMIT)
      .reverse()
      .filter((m: any) => !AI_HISTORY_SKIP_KINDS.has(String(m?.payload?.kind || "")) && String(m?.body || "").trim())
      .map((m: any) => {
        let body = scrubForAi(String(m.body).replace(/<[^>]+>/g, "")).trim();
        if (body.length > AI_HISTORY_MSG_CHARS) body = body.slice(0, AI_HISTORY_MSG_CHARS) + "…";
        if (m.direction === "manager") body = `(Ответ менеджера) ${body}`;
        return { role: m.direction === "inbound" ? "user" as const : "assistant" as const, content: body };
      });
  } catch (e) {
    console.error("[bot] loadAiHistory:", e);
    return [];
  }
}

/** Метка, которой ИИ сообщает, что не знает ответа и нужен менеджер. */
const AI_NEED_MANAGER = "[[MANAGER]]";
/** Запасная проверка: модель ответила «не знаю / спросите менеджера» своими словами. */
const AI_DUNNO_RE = /не знаю|не могу (точно )?(ответить|подсказать)|нет (такой |этой )?информации|(спросить|уточнить)[^.!?\n]{0,15}(у )?менеджер/i;

/**
 * ИИ не смог ответить гостю — просим менеджера ответить как можно скорее через приложение.
 * Шлём всегда, даже если обычные уведомления о сообщениях гостей выключены: гость ждёт.
 */
async function callManagerForGuest(session: Session, fromName: string, question: string, partial: string) {
  await notifyGuestBot(svc(), session.user_id, card("🙋", "Гость ждёт ответа", await sessionHead(session, fromName), [
    `«${htmlEscape(question)}»`,
    partial ? `<i>ИИ ответил частично:</i> ${htmlEscape(partial.slice(0, 800))}` : "ИИ не знает ответа.",
    `Ответьте гостю как можно скорее в приложении: <a href="${APP_URL}">открыть приложение</a>. Гостю сказали, что вы скоро ответите.`,
  ]));
}

async function handleFreeText(to: Recipient, from: InboundEvent["from"], text: string, messageId: string | null) {
  const sb = svc();
  // Сначала ищем сессию с awaiting_email=true — ответ на наш вопрос о email.
  const { data: waitingRow } = await sb
    .from("guest_sessions")
    .select(SESSION_COLS)
    .eq("channel", to.channel)
    .eq("channel_chat_id", to.chatId)
    .eq("awaiting_email", true)
    .order("started_at", { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle();

  const active = await findActiveSessions(to);
  const nowMs = Date.now();
  // 1) Ждём ответ на вопрос после заселения или отзыв — это важнее всего.
  const feedbackRow = active.find((s) =>
    s.awaiting_feedback && s.awaiting_feedback_until && Date.parse(s.awaiting_feedback_until) > nowMs) ?? null;
  // 2) Ждём почту. Старая бронь с забытым флагом не должна перехватывать
  //    сообщения, если у гостя есть действующая бронь.
  const waitingOk = waitingRow && (!active.length || active.some((s) => s.id === (waitingRow as Session).id));
  let session: Session | null = feedbackRow ?? (waitingOk ? (waitingRow as Session) : null);
  if (!session) {
    session = active.length ? active[0] : await findSessionByRcpt(to);
  }
  if (!session) {
    await send(to, "Сессия не найдена. Откройте бота по персональной ссылке от менеджера (она содержит код вашего бронирования).");
    return;
  }
  const fromName = [from?.firstName, from?.lastName].filter(Boolean).join(" ") || from?.username || "Гость";
  await logMessage(session, "inbound", text, { message_id: messageId, channel: to.channel, from });

  // Ждём почту — разбираем её до всей логики.
  if ((session as any).awaiting_email) {
    const handled = await handleEmailAnswer(to, session, text);
    if (handled) return;
  }

  // Ответ на «всё ли в порядке» или отзыв после оценки — сразу менеджеру, без ИИ.
  if (await handleFeedbackAnswer(to, session, fromName, text)) return;

  const { id: apartmentId, diag: resolveDiag } = await resolveApartmentId(session.user_id, session.realty_id, session.booking_id);
  const instrBase = await loadInstructions(session.user_id, apartmentId);
  const settings = (await loadManagerSettings(session.user_id)) as ManagerSettings | null;
  const st = await loadStage(session);
  const instr = withBookingTimes(instrBase, st);
  // Под ответами на свободный текст — одна кнопка «Меню» вместо 9–10 кнопок.
  const kbMini: Btn[][] = [[{ text: "☰ Меню", data: cmdWithBooking("menu", session.booking_id) }]];
  void settings;

  const aiInstrLen = (instr?.ai_instructions ?? "").toString().trim().length;
  const sessionAiEnabled = session.ai_enabled !== false;
  const aiEnabled = (!!OR_API_KEY || !!PPLX_API_KEY) && aiInstrLen > 0 && sessionAiEnabled;
  const diag: Record<string, any> = {
    has_key: !!OR_API_KEY,
    key_len: OR_API_KEY.length,
    has_pplx_key: !!PPLX_API_KEY,
    apartment_id: apartmentId,
    resolve: resolveDiag,
    instr_found: !!instr,
    ai_instr_len: aiInstrLen,
    ai_enabled: aiEnabled,
    session_ai_enabled: sessionAiEnabled,
    channel: to.channel,
    model: OR_MODEL,
  };
  console.log(`[bot] handleFreeText diag: ${JSON.stringify(diag)}`);
  try {
    await svc().from("guest_sessions").update({ debug_last: { kind: "ai_diag", at: new Date().toISOString(), ...diag } }).eq("id", session.id);
  } catch (e) { console.error("[bot] debug_last diag update failed:", e); }

  if (aiEnabled) {
    const systemPrompt = buildAiSystemPrompt(instr, st.stage);
    const history = await loadAiHistory(session, text);
    // История передаётся текстом перед вопросом в одном сообщении: так её понимают
    // все модели (некоторые не принимают подряд несколько реплик одной роли).
    const question = scrubForAi(text);
    const aiInput = history.length
      ? "Предыдущая переписка (для контекста):\n" +
        history.map((h) => `${h.role === "user" ? "Гость" : "Помощник"}: ${h.content}`).join("\n") +
        `\n\nНовое сообщение гостя (ответь на него): ${question}`
      : question;
    let aiText: string | null = null;
    let usedModel: string | null = null;
    const modelErrors: Array<{ model: string; error: string }> = [];
    const modelsToTry = !OR_API_KEY ? [] : [
      OR_MODEL,
      "google/gemma-4-31b-it:free",
      "google/gemma-4-26b-a4b-it:free",
      "openrouter/free",
    ].filter((m, i, arr) => m && !OR_DEAD_MODELS.has(m) && arr.indexOf(m) === i);

    for (const modelId of modelsToTry) {
      let modelErr = "";
      try {
        const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${OR_API_KEY}`,
            "Content-Type": "application/json",
            "HTTP-Referer": OR_REFERER,
            "X-Title": OR_TITLE,
          },
          body: JSON.stringify({
            model: modelId,
            temperature: 0.2,
            max_tokens: 500,
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user",   content: aiInput },
            ],
          }),
        });
        const bodyText = await r.text();
        if (!r.ok) modelErr = `http_${r.status}: ${bodyText.slice(0, 200)}`;
        else {
          try {
            const data = JSON.parse(bodyText);
            const msg = data?.choices?.[0]?.message?.content;
            if (typeof msg === "string" && msg.trim()) { aiText = msg.trim(); usedModel = modelId; break; }
            else modelErr = `empty_response`;
          } catch (e) { modelErr = `parse_error: ${String(e)}`; }
        }
      } catch (e) { modelErr = `fetch_exception: ${String(e)}`; }
      modelErrors.push({ model: modelId, error: modelErr });
      console.error(`[bot] openrouter model failed ${modelId}: ${modelErr}`);
    }

    // Платный резерв Perplexity — только если ни одна бесплатная модель не ответила.
    if (!aiText && PPLX_API_KEY) {
      for (const modelId of PPLX_MODELS) {
        const r = await callPerplexityAgent(modelId, systemPrompt, aiInput);
        if (r.text) {
          aiText = r.text;
          usedModel = `perplexity:${modelId}`;
          console.log(`[bot] perplexity reserve ok ${modelId} cost_usd=${r.costUsd ?? "?"}`);
          break;
        }
        modelErrors.push({ model: `perplexity:${modelId}`, error: r.error });
        console.error(`[bot] perplexity model failed ${modelId}: ${r.error}`);
      }
    }

    try {
      await svc().from("guest_sessions").update({ debug_last: { kind: "ai_result", at: new Date().toISOString(), ok: !!aiText, reply_len: aiText?.length ?? 0, used_model: usedModel, errors: modelErrors } }).eq("id", session.id);
    } catch (e) { console.error("[bot] debug_last result update failed:", e); }

    // ИИ не знает ответа — зовём менеджера и честно говорим об этом гостю.
    if (aiText && (aiText.includes(AI_NEED_MANAGER) || AI_DUNNO_RE.test(aiText))) {
      // С меткой — убираем её; без метки (модель сказала «не знаю» своими словами) — оставляем ответ как есть.
      const partial = aiText.split(AI_NEED_MANAGER).join("").trim();
      const callMsg = "Я уже позвал менеджера — постараемся ответить как можно скорее. 🙏";
      const outText = partial
        ? `${partial.length > 3500 ? partial.slice(0, 3500) + "…" : partial}\n\n${callMsg}`
        : `Точного ответа у меня нет. ${callMsg}`;
      await sendMessage(to, outText, { buttons: kbMini, plain: true });
      await logMessage(session, "bot", outText, { kind: "ai_need_manager", model: usedModel });
      await callManagerForGuest(session, fromName, text, partial);
      return;
    }

    if (aiText) {
      const outText = aiText.length > 3800 ? aiText.slice(0, 3800) + "…" : aiText;
      // Ответ модели — обычный текст: разметку не интерпретируем.
      await sendMessage(to, outText, { buttons: kbMini, plain: true });
      await logMessage(session, "bot", outText, { kind: "ai_reply", model: usedModel });
      // ИИ ответил сам — менеджеру не пишем (переписка видна в приложении).
      return;
    }
    console.warn("[bot] AI включён, но вызов не удался — передаём сообщение менеджеру");
  }

  const reply = sessionAiEnabled
    ? "Спасибо за сообщение! ✉️ Я передал его менеджеру — он скоро ответит."
    : "Спасибо за сообщение! ✉️ Менеджер увидит его и ответит лично.";
  // Несколько сообщений подряд — одно «передал менеджеру» за 10 минут; уведомление менеджеру — на каждое.
  const { data: lastAck } = await svc().from("guest_messages")
    .select("id")
    .eq("session_id", session.id)
    .eq("payload->>kind", "ack")
    .gte("created_at", new Date(Date.now() - 10 * 60000).toISOString())
    .limit(1);
  if (!(Array.isArray(lastAck) && lastAck.length)) {
    await send(to, reply, kbMini);
    await logMessage(session, "bot", reply, { kind: "ack" });
  }
  await notifyGuestBot(svc(), session.user_id, card("💬", "Сообщение гостя", await sessionHead(session, fromName), [htmlEscape(text)]), { flag: "notify_on_inbound" });
}

// ═══════════════════════════════════════════════════════════════════
// КОНТРОЛЬ КАЧЕСТВА: вопрос после заселения, напоминание о кнопке
// «Я приехал», оценка квартиры накануне выезда
// ═══════════════════════════════════════════════════════════════════

const CHECKIN_ASK_DELAY_MS = 60 * 60000;     // вопрос «всё ли в порядке» — через час после «Я приехал»
const CHECKIN_ASK_STALE_MS = 14 * 3600000;   // позже этого вопрос уже неактуален
const CHECKIN_FEEDBACK_MS = 1 * 3600000;     // столько ждём ответ на вопрос после заселения
const REVIEW_FEEDBACK_MS = 48 * 3600000;     // столько ждём отзыв после оценки ниже 5
const ARRIVAL_INFO_HOUR = 10;                // информация к заезду утром в день заезда
const ARRIVAL_REMINDER_HOUR = 17;            // напоминание о кнопке «Я приехал» в день заезда
const REVIEW_HOUR_BEFORE = 19;               // оценка — накануне выезда в 19:00
const REVIEW_HOUR_ONE_NIGHT = 10;            // бронь на одну ночь — в день выезда в 10:00
const REVIEW_DEADLINE_HOUR = 14;             // после 14:00 в день выезда оценку не просим
const QUIET_FROM = 23;                       // ночью (23:00–09:00) гостям не пишем
const QUIET_TO = 9;

// Где гость бронировал — с предлогом, для фразы «оставьте отзыв …».
// Ручные брони и бронирования с сайта — без площадки.
const PLATFORM_PHRASE: Record<string, string> = {
  "avito": "на Авито",
  "sutochno.ru": "на Суточно.ру",
  "ostrovok.ru": "на Островке",
  "cian": "на Циане",
  "yandextravel": "в Яндекс Путешествиях",
  "bronevik": "на Броневике",
  "otello": "в Отелло",
  "domclick": "на Домклике",
};
const NO_PLATFORM_SOURCES = new Set(["", "manual", "widget"]);

function platformPhrase(source: string | null | undefined): string | null {
  const key = String(source || "").trim().toLowerCase();
  if (NO_PLATFORM_SOURCES.has(key)) return null;
  return PLATFORM_PHRASE[key] || "на площадке, где вы бронировали";
}

/** Дата (YYYY-MM-DD) и час по Москве. */
function mskParts(ms = Date.now()): { date: string; hour: number } {
  const d = new Date(ms + 3 * 3600000);
  return { date: d.toISOString().slice(0, 10), hour: d.getUTCHours() };
}
/** Момент «дата в hour:00 по Москве» в миллисекундах. */
function mskAt(dateIso: string, hour: number): number {
  return Date.parse(`${dateIso}T${String(hour).padStart(2, "0")}:00:00+03:00`);
}
function addDaysIso(dateIso: string, n: number): string {
  const d = new Date(`${dateIso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function nightsOf(begin: string, end: string): number {
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${begin}T00:00:00Z`)) / 86400000);
}

function ratingKeyboard(bookingId: number | string): Btn[][] {
  return [[1, 2, 3, 4, 5].map((n) => ({ text: `${n} ⭐`, data: cmdWithBooking(`rate_${n}`, bookingId) }))];
}

/** Имя гостя для отзыва: ФИО из брони, иначе имя из мессенджера. */
function guestNameOf(session: Session, bk: any): string {
  const fio = String(bk?.client_fio || "").trim();
  if (fio) return fio;
  return [session.tg_first_name, session.tg_last_name].filter(Boolean).join(" ") || session.tg_username || "Гость";
}

async function loadBookingForReview(userId: string, bookingId: number): Promise<any | null> {
  const { data } = await svc().from("rc_bookings")
    .select("booking_id, realty_id, apartment_title, begin_date, end_date, status, source, client_fio")
    .eq("user_id", userId)
    .eq("booking_id", bookingId)
    .maybeSingle();
  return data ?? null;
}

/** Создаёт или дополняет строку отзыва по брони. */
async function upsertReview(session: Session, bk: any, patch: Record<string, any>): Promise<void> {
  const row = {
    user_id: session.user_id,
    booking_id: session.booking_id,
    session_id: session.id,
    realty_id: bk?.realty_id ?? session.realty_id ?? null,
    apartment_title: bk?.apartment_title ?? null,
    guest_name: guestNameOf(session, bk),
    begin_date: bk?.begin_date ?? null,
    end_date: bk?.end_date ?? null,
    source: bk?.source ?? null,
    channel: session.channel,
    updated_at: new Date().toISOString(),
    ...patch,
  };
  const { error } = await svc().from("guest_reviews").upsert(row, { onConflict: "user_id,booking_id" });
  if (error) console.error("[bot] upsertReview:", error.message);
}

function isBookedStatus(status: string | null | undefined): boolean {
  return !["cancelled", "canceled", "deleted"].includes(String(status || "").toLowerCase());
}

/** Гость нажал оценку 1–5 под сообщением «Оцените квартиру». */
async function handleRating(to: Recipient, from: InboundEvent["from"], rating: number, bookingIdFromCallback: number | null) {
  const { session } = await resolveGuestSession(to, bookingIdFromCallback);
  if (!session) {
    await send(to, "Не нашёл ваше бронирование. Напишите сюда — менеджер ответит.");
    return;
  }
  const sb = svc();
  const { data: existing } = await sb.from("guest_reviews")
    .select("rating")
    .eq("user_id", session.user_id)
    .eq("booking_id", session.booking_id)
    .maybeSingle();
  if (existing?.rating) {
    await send(to, `Вы уже поставили оценку ${existing.rating} ⭐ — спасибо!`);
    return;
  }

  const bk = await loadBookingForReview(session.user_id, session.booking_id);
  await upsertReview(session, bk, { rating, rated_at: new Date().toISOString() });
  await logMessage(session, "inbound", `Оценка: ${rating} из 5`, { kind: "rating", rating });

  let reply: string;
  if (rating < 5) {
    await sb.from("guest_sessions").update({
      awaiting_feedback: "review",
      awaiting_feedback_until: new Date(Date.now() + REVIEW_FEEDBACK_MS).toISOString(),
    }).eq("id", session.id);
    reply = "Спасибо за оценку! 🙏\n\nПоделитесь, пожалуйста, впечатлениями: что понравилось, а что стоит улучшить. Если что-то не понравилось — расскажите честно, мы обязательно это исправим.\n\nНапишите ответ одним сообщением.";
  } else {
    const where = platformPhrase(bk?.source);
    reply = where
      ? `Спасибо за высокую оценку, нам очень приятно! 🙏\n\nБудем благодарны, если вы оставите отзыв ${where} — после выезда площадка сама предложит это сделать.`
      : "Спасибо за высокую оценку, нам очень приятно! 🙏";
  }
  await send(to, reply);
  await logMessage(session, "bot", reply, { kind: "rating_reply", rating });

  const fromName = [from?.firstName, from?.lastName].filter(Boolean).join(" ") || guestNameOf(session, bk);
  await notifyGuestBot(svc(), session.user_id, card(rating < 5 ? "⚠️" : "⭐", `Оценка гостя: ${rating} из 5`, await sessionHead(session, fromName),
    [rating < 5 ? "Попросил гостя рассказать, что не понравилось." : null]));
}

/**
 * Ответ гостя на вопрос после заселения или отзыв после оценки ниже 5.
 * Такое сообщение не уходит в ИИ, а сохраняется и пересылается менеджеру.
 */
async function handleFeedbackAnswer(to: Recipient, session: Session, fromName: string, text: string): Promise<boolean> {
  const kind = session.awaiting_feedback;
  if (kind !== "checkin" && kind !== "review" && kind !== "problem") return false;
  const until = session.awaiting_feedback_until ? Date.parse(session.awaiting_feedback_until) : 0;
  const sb = svc();
  await sb.from("guest_sessions").update({ awaiting_feedback: null, awaiting_feedback_until: null }).eq("id", session.id);
  if (!until || until < Date.now()) return false;

  const bk = await loadBookingForReview(session.user_id, session.booking_id);
  const { data: existing } = await sb.from("guest_reviews")
    .select("rating, comment, checkin_comment")
    .eq("user_id", session.user_id)
    .eq("booking_id", session.booking_id)
    .maybeSingle();
  const clean = text.trim().slice(0, 4000);
  const join = (prev: string | null | undefined) => (prev ? `${prev}\n${clean}` : clean);

  let reply: string;
  let notice: string;
  const head = await sessionHead(session, fromName);
  if (kind === "problem") {
    // Кнопка «Сообщить о проблеме»: в отзывы не пишем, сразу зовём менеджера.
    reply = "Спасибо! Я передал проблему менеджеру — он скоро ответит. Фото или видео можно прислать сюда же.";
    notice = card("⚠️", "Гость сообщил о проблеме", head, [htmlEscape(clean), `Ответьте гостю как можно скорее в приложении: <a href="${APP_URL}">открыть приложение</a>.`]);
  } else if (kind === "review") {
    await upsertReview(session, bk, { comment: join(existing?.comment) });
    reply = "Спасибо, что поделились! Я передал ваш отзыв менеджеру.";
    notice = card("📝", `Отзыв гостя${existing?.rating ? ` (оценка ${existing.rating} из 5)` : ""}`, head, [htmlEscape(clean)]);
  } else {
    await upsertReview(session, bk, { checkin_comment: join(existing?.checkin_comment) });
    reply = "Спасибо! Я передал ваше сообщение менеджеру — он скоро ответит.";
    notice = card("🏠", "Ответ гостя после заселения", head, [htmlEscape(clean)]);
  }
  await send(to, reply);
  await logMessage(session, "bot", reply, { kind: "feedback_ack", feedback: kind });
  await notifyGuestBot(svc(), session.user_id, notice);
  return true;
}

/**
 * Атомарно «занимает» отправку: ставит отметку времени, только если её ещё нет.
 * Так одно и то же сообщение не уйдёт дважды, даже если запуски пересеклись.
 */
async function claimSession(sessionId: string, column: string): Promise<boolean> {
  const { data } = await svc().from("guest_sessions")
    .update({ [column]: new Date().toISOString() })
    .eq("id", sessionId)
    .is(column, null)
    .select("id");
  return Array.isArray(data) && data.length > 0;
}

/** Последняя запущенная сессия по каждой брони (гость мог открыть бота дважды). */
async function latestSessionsFor(bookings: any[]): Promise<Map<string, Session & Record<string, any>>> {
  const out = new Map<string, any>();
  if (!bookings.length) return out;
  const ids = Array.from(new Set(bookings.map((b) => b.booking_id)));
  const { data } = await svc().from("guest_sessions")
    .select(`${SESSION_COLS},arrival_reminder_sent_at,review_ask_sent_at`)
    .in("booking_id", ids)
    .not("started_at", "is", null)
    .order("started_at", { ascending: false });
  const owners = new Map(bookings.map((b) => [`${b.user_id}:${b.booking_id}`, true]));
  for (const s of (data || []) as any[]) {
    const key = `${s.user_id}:${s.booking_id}`;
    if (!owners.has(key) || out.has(key)) continue;
    out.set(key, s);
  }
  return out;
}

/** Вопрос «всё ли в порядке» после заселения; ответ гостя уйдёт менеджеру. */
async function sendCheckinAsk(s: Session): Promise<boolean> {
  const msg = "Надеемся, вы хорошо устроились 🏠\n\nВсё ли в порядке в квартире? Если что-то не так — грязно, что-то не работает или чего-то не хватает, — нажмите «Есть проблема» или просто напишите сюда. Мы быстро всё исправим.";
  const r = await send(sessionRcpt(s), msg, [[
    { text: "Всё отлично 👍", data: cmdWithBooking("checkin_ok", s.booking_id) },
    { text: "⚠️ Есть проблема", data: cmdWithBooking("problem", s.booking_id) },
  ]]);
  if (!(r as any)?.ok) return false;
  await svc().from("guest_sessions").update({
    awaiting_feedback: "checkin",
    awaiting_feedback_until: new Date(Date.now() + CHECKIN_FEEDBACK_MS).toISOString(),
  }).eq("id", s.id);
  await logMessage(s, "bot", msg, { kind: "checkin_ask" });
  return true;
}

/** Напоминание о кнопке «Я приехал» — с самой кнопкой под сообщением. */
async function sendArrivalReminder(s: Session): Promise<boolean> {
  const msg = "Вы уже заселились? 🔑\n\nМы узнаем о вашем приезде, только когда вы нажмёте кнопку «Я приехал». Пожалуйста, нажмите её, как только окажетесь в квартире.";
  const r = await send(sessionRcpt(s), msg, [[{ text: "✅ Я приехал", data: cmdWithBooking("i_arrived", s.booking_id) }]]);
  if (!(r as any)?.ok) return false;
  await logMessage(s, "bot", msg, { kind: "arrival_reminder" });
  return true;
}

/** Утро дня заезда: адрес, как попасть в квартиру, Wi-Fi и кнопка «Я приехал». */
async function sendArrivalInfo(s: Session): Promise<boolean> {
  const { id: apartmentId } = await resolveApartmentId(s.user_id, s.realty_id, s.booking_id);
  const instr = withBookingTimes(await loadInstructions(s.user_id, apartmentId), await loadStage(s));
  const info = blockArrivalInfo(instr);
  // Инструкция не заполнена — гостю не пишем пустое сообщение.
  if (!info) return false;
  const msg = `Сегодня ваш заезд с ${htmlEscape(instr?.checkin_from || "14:00")} 🏠\n\n${info}\n\nКогда будете в квартире, нажмите «Я приехал».`;
  const settings = (await loadManagerSettings(s.user_id)) as ManagerSettings | null;
  const kb = guestKeyboard(settings?.guest_channel_url ?? null, Boolean((settings as any)?.tochka_enabled), s.booking_id, "arrival");
  const r = await send(sessionRcpt(s), msg, kb);
  if (!(r as any)?.ok) return false;
  await logMessage(s, "bot", msg, { kind: "arrival_info", day: todayMsk() });
  await sendEntrancePin(sessionRcpt(s), instr, s);
  return true;
}

/** Информация к заезду уже ушла сегодня (утренняя рассылка или приветствие в день заезда). */
async function arrivalInfoSentToday(userId: string, bookingId: number, today: string): Promise<boolean> {
  const { data } = await svc().from("guest_messages")
    .select("id")
    .eq("user_id", userId)
    .eq("booking_id", bookingId)
    .eq("payload->>day", today)
    .or("payload->>kind.eq.arrival_info,payload->>stage.eq.arrival")
    .limit(1);
  return Array.isArray(data) && data.length > 0;
}

/** Просьба оценить квартиру от 1 до 5 кнопками. */
async function sendReviewAsk(s: Session): Promise<boolean> {
  const msg = "Как вам у нас? ⭐\n\nОцените, пожалуйста, квартиру от 1 до 5 — просто нажмите на оценку ниже.";
  const r = await send(sessionRcpt(s), msg, ratingKeyboard(s.booking_id));
  if (!(r as any)?.ok) return false;
  await logMessage(s, "bot", msg, { kind: "review_ask" });
  return true;
}

/**
 * Плановая задача (каждые 10 минут): вопрос после заселения, напоминание
 * о кнопке «Я приехал» и просьба оценить квартиру. Защита: заголовок x-cron-secret.
 * ?dry=1 — только показать, кому ушли бы сообщения, ничего не отправляя.
 */
async function endpointQualityTick(req: Request, url: URL): Promise<Response> {
  const got = req.headers.get("x-cron-secret") || "";
  const sb = svc();
  const { data: cfg } = await sb.from("cron_config").select("secret").eq("key", "quality_tick").maybeSingle();
  const secret = cfg?.secret || "";
  if (!secret || got !== secret) return json({ ok: false, error: "forbidden" }, 403);

  // Ручная проверка: отправить одно сообщение цепочки сразу, без учёта времени.
  // ?test_booking=<id>&test_kind=checkin|arrival|review
  const testBooking = Number(url.searchParams.get("test_booking") || 0);
  if (testBooking) {
    const kind = url.searchParams.get("test_kind") || "";
    const { data: ts } = await sb.from("guest_sessions")
      .select(SESSION_COLS)
      .eq("booking_id", testBooking)
      .not("started_at", "is", null)
      .order("started_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!ts) return json({ ok: false, error: "session_not_found" }, 404);
    const s = ts as Session;
    const sent = kind === "checkin" ? await sendCheckinAsk(s)
      : kind === "arrival" ? await sendArrivalReminder(s)
      : kind === "arrival_info" ? await sendArrivalInfo(s)
      : kind === "review" ? await sendReviewAsk(s)
      : null;
    if (sent === null) return json({ ok: false, error: "bad_kind" }, 400);
    return json({ ok: sent, test: kind, booking_id: testBooking });
  }

  // Ручная проверка сводки по уборкам: ?test_digest=<user_id> — отправить сейчас (без отметки в журнале).
  const testDigest = url.searchParams.get("test_digest");
  if (testDigest) {
    const n = await runMaidDigest(sb, { force: true, userId: testDigest });
    return json({ ok: true, test: "maid_digest", sent: n });
  }

  const dry = url.searchParams.get("dry") === "1";
  // Уведомления менеджеру по расписанию (каждые 10 минут, отметки в manager_notify_log — без повторов):
  //  • 14:00 дня заезда — частичный итог «оплачено, но договор не подписан» и т. п.;
  //  • 17:00 — сводка по уборкам в бот горничных.
  const mgr: Record<string, number> = { stay_deadline: 0, maid_digest: 0 };
  if (!dry) {
    try { mgr.stay_deadline = await runStayDeadline(sb); } catch (e) { console.error("[bot] runStayDeadline:", e); }
    try { mgr.maid_digest = await runMaidDigest(sb); } catch (e) { console.error("[bot] runMaidDigest:", e); }
  }
  // Для проверки в режиме dry можно подставить момент времени: ?dry=1&at=2026-11-04T19:05:00%2B03:00
  const atParam = dry ? Date.parse(url.searchParams.get("at") || "") : NaN;
  const now = Number.isFinite(atParam) ? atParam : Date.now();
  const { date: today, hour } = mskParts(now);
  const result: Record<string, any> = { ok: true, dry, today, hour, checkin_ask: 0, arrival_reminder: 0, review_ask: 0, planned: [], mgr };
  if (hour >= QUIET_FROM || hour < QUIET_TO) return json({ ...result, quiet: true });
  const plan = (kind: string, s: any) => result.planned.push({ kind, booking_id: s.booking_id, channel: s.channel });

  // 1) Через час после «Я приехал»: всё ли в порядке.
  const { data: dueRows } = await sb.from("guest_sessions")
    .select(SESSION_COLS)
    .lte("checkin_ask_due_at", new Date(now).toISOString())
    .gt("checkin_ask_due_at", new Date(now - CHECKIN_ASK_STALE_MS).toISOString())
    .is("checkin_ask_sent_at", null)
    .is("left_at", null)
    .limit(100);
  for (const s of (dueRows || []) as Session[]) {
    try {
      const to = sessionRcpt(s);
      if (!to.chatId) continue;
      const bk = await loadBookingForReview(s.user_id, s.booking_id);
      if (bk && !isBookedStatus(bk.status)) continue;
      if (dry) { plan("checkin_ask", s); continue; }
      if (!(await claimSession(s.id, "checkin_ask_sent_at"))) continue;
      if (await sendCheckinAsk(s)) result.checkin_ask++;
    } catch (e) {
      console.error("[bot] quality checkin_ask:", (e as Error).message);
    }
  }

  // 1a) В день заезда с 10:00: адрес, как попасть в квартиру и Wi-Fi (один раз).
  if (hour >= ARRIVAL_INFO_HOUR) {
    const { data: arrivalsInfo } = await sb.from("rc_bookings")
      .select("user_id, booking_id, status")
      .eq("begin_date", today)
      .limit(500);
    const listInfo = (arrivalsInfo || []).filter((b: any) => isBookedStatus(b.status));
    const infoSessions = await latestSessionsFor(listInfo);
    for (const s of infoSessions.values()) {
      try {
        if (s.arrived_at || s.left_at) continue;
        const to = sessionRcpt(s);
        if (!to.chatId) continue;
        if (await arrivalInfoSentToday(s.user_id, s.booking_id, today)) continue;
        if (dry) { plan("arrival_info", s); continue; }
        if (await sendArrivalInfo(s)) result.arrival_info = (result.arrival_info || 0) + 1;
      } catch (e) {
        console.error("[bot] quality arrival_info:", (e as Error).message);
      }
    }
  }

  // 2) В день заезда с 17:00: гость открыл бота, но не нажал «Я приехал».
  if (hour >= ARRIVAL_REMINDER_HOUR) {
    const { data: arrivals } = await sb.from("rc_bookings")
      .select("user_id, booking_id, status")
      .eq("begin_date", today)
      .limit(500);
    const list = (arrivals || []).filter((b: any) => isBookedStatus(b.status));
    const sessions = await latestSessionsFor(list);
    for (const s of sessions.values()) {
      try {
        if (s.arrived_at || s.left_at || s.arrival_reminder_sent_at) continue;
        // Гость только что открыл бота — у него и так перед глазами кнопки.
        if (s.started_at && Date.parse(s.started_at) > now - 30 * 60000) continue;
        const to = sessionRcpt(s);
        if (!to.chatId) continue;
        if (dry) { plan("arrival_reminder", s); continue; }
        if (!(await claimSession(s.id, "arrival_reminder_sent_at"))) continue;
        if (await sendArrivalReminder(s)) result.arrival_reminder++;
      } catch (e) {
        console.error("[bot] quality arrival_reminder:", (e as Error).message);
      }
    }
  }

  // 3) Оценка: накануне выезда в 19:00, бронь на одну ночь — в день выезда в 10:00.
  const { data: departures } = await sb.from("rc_bookings")
    .select("user_id, booking_id, begin_date, end_date, status")
    .in("end_date", [today, addDaysIso(today, 1)])
    .limit(500);
  const due = (departures || []).filter((b: any) => {
    if (!isBookedStatus(b.status) || !b.begin_date || !b.end_date) return false;
    const nights = nightsOf(b.begin_date, b.end_date);
    if (nights < 1) return false;
    const target = nights >= 2 ? mskAt(addDaysIso(b.end_date, -1), REVIEW_HOUR_BEFORE) : mskAt(b.end_date, REVIEW_HOUR_ONE_NIGHT);
    return now >= target && now < mskAt(b.end_date, REVIEW_DEADLINE_HOUR);
  });
  const reviewSessions = await latestSessionsFor(due);
  for (const s of reviewSessions.values()) {
    try {
      if (s.left_at || s.review_ask_sent_at) continue;
      const { data: rv } = await sb.from("guest_reviews")
        .select("rating")
        .eq("user_id", s.user_id)
        .eq("booking_id", s.booking_id)
        .maybeSingle();
      if (rv?.rating) continue;
      const to = sessionRcpt(s);
      if (!to.chatId) continue;
      if (dry) { plan("review_ask", s); continue; }
      if (!(await claimSession(s.id, "review_ask_sent_at"))) continue;
      if (await sendReviewAsk(s)) result.review_ask++;
    } catch (e) {
      console.error("[bot] quality review_ask:", (e as Error).message);
    }
  }

  return json(result);
}

// ═══════════════════════════════════════════════════════════════════
// ЕДИНЫЙ ОБРАБОТЧИК ВХОДЯЩИХ СОБЫТИЙ (общий для всех каналов)
// ═══════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════
// ПРИЧИНА ОТМЕНЫ БРОНИ (ответ менеджера / «Игнорировать»)
// ═══════════════════════════════════════════════════════════════════

/**
 * Брони с этим номером, к которым чат имеет доступ как менеджер (есть среди получателей
 * уведомлений владельца брони). Чужие брони не трогаем.
 */
async function managerBookingOwners(to: Recipient, bookingId: number): Promise<string[]> {
  const sb = svc();
  const { data: rows } = await sb.from("rc_bookings").select("user_id").eq("booking_id", bookingId).limit(10);
  const owners: string[] = [];
  for (const r of rows || []) {
    const s = await loadManagerSettings(r.user_id);
    if (managerRecipients(s).some((x) => x.channel === to.channel && String(x.chatId) === String(to.chatId))) {
      owners.push(r.user_id);
    }
  }
  return owners;
}

/** Кнопка «Игнорировать»: бронь не попадёт в отчёт по отменам. */
async function handleCancelIgnore(to: Recipient, bookingId: number): Promise<boolean> {
  const owners = await managerBookingOwners(to, bookingId);
  if (owners.length === 0) return false;
  const { error } = await svc().from("rc_bookings")
    .update({ cancel_ignored: true, cancel_wait_rcpt: null, cancel_wait_until: null })
    .eq("booking_id", bookingId)
    .in("user_id", owners);
  if (error) {
    console.error("[bot] cancel ignore failed:", error.message);
    await send(to, "Не удалось сохранить, попробуйте ещё раз.");
    return true;
  }
  await send(to, "Хорошо, запись не попадет в отчет по отменам");
  return true;
}

/** Ответ менеджера на запрос причины: записываем в «Причина отмены». */
async function handleCancelReasonReply(to: Recipient, bookingId: number, text: string): Promise<boolean> {
  const owners = await managerBookingOwners(to, bookingId);
  if (owners.length === 0) return false;
  const reason = text.trim().slice(0, 1000);
  if (!reason) return true;
  const { error } = await svc().from("rc_bookings")
    .update({ cancellation_reason: reason, cancel_ignored: false, cancel_wait_rcpt: null, cancel_wait_until: null })
    .eq("booking_id", bookingId)
    .in("user_id", owners);
  if (error) {
    console.error("[bot] cancel reason save failed:", error.message);
    await send(to, "Не удалось сохранить причину, попробуйте ещё раз.");
    return true;
  }
  await send(to, `Причина отмены записана (${await stayTextById(svc(), bookingId)}):\n${htmlEscape(reason)}`);
  return true;
}

/** Ключ чата для ожидания причины: «канал:chat_id». */
function waitKey(to: Recipient): string {
  return `${to.channel}:${to.chatId}`;
}

/**
 * Кнопка «Указать причину»: запоминаем, что этот чат ждёт причину по брони.
 * Следующее сообщение из чата (в течение CANCEL_WAIT_MINUTES) станет причиной отмены.
 */
async function handleCancelReasonStart(to: Recipient, bookingId: number): Promise<boolean> {
  const owners = await managerBookingOwners(to, bookingId);
  if (owners.length === 0) return false;
  const sb = svc();
  const key = waitKey(to);
  // Ждём причину только по одной брони на чат: прежнее ожидание снимаем.
  await sb.from("rc_bookings")
    .update({ cancel_wait_rcpt: null, cancel_wait_until: null })
    .eq("cancel_wait_rcpt", key);
  const until = new Date(Date.now() + CANCEL_WAIT_MINUTES * 60_000).toISOString();
  const { error } = await sb.from("rc_bookings")
    .update({ cancel_wait_rcpt: key, cancel_wait_until: until })
    .eq("booking_id", bookingId)
    .in("user_id", owners);
  if (error) {
    console.error("[bot] cancel wait save failed:", error.message);
    await send(to, "Не удалось начать ввод причины, попробуйте ещё раз.");
    return true;
  }
  await send(to, `✍️ Напишите причину отмены брони (${await stayTextById(svc(), bookingId)}) одним сообщением.`);
  return true;
}

/** Бронь, по которой этот чат сейчас ждёт причину отмены (или null). */
async function pendingCancelBooking(to: Recipient): Promise<number | null> {
  const { data } = await svc().from("rc_bookings")
    .select("booking_id")
    .eq("cancel_wait_rcpt", waitKey(to))
    .gt("cancel_wait_until", new Date().toISOString())
    .order("cancel_wait_until", { ascending: false })
    .limit(1);
  const id = data?.[0]?.booking_id;
  return id != null ? Number(id) : null;
}

async function handleEvent(ev: InboundEvent) {
  const to: Recipient = { channel: ev.channel, chatId: ev.chatId };

  // ─── Нажатие кнопки ───────────────────────────────────────────────
  if (ev.kind === "callback") {
    if (ev.callbackId) await answerCallback(ev.channel, ev.callbackId);
    const data = ev.callbackData || "";

    // Сначала горничная: её кнопки начинаются с maid_
    if (data.startsWith("maid_")) {
      const maid = await findMaidByRcpt(to);
      if (maid) {
        const handled = await handleMaidCallback(maid, to, data, ev.messageId ?? null);
        if (handled) return;
      }
    }

    // Разбираем новый формат callback с booking_id: "<cmd>:bk<id>".
    const { cmd, bookingId } = parseCallbackData(data);
    // Менеджер: «Игнорировать» отменённую бронь в отчёте по отменам.
    if (cmd === CANCEL_IGNORE_CMD) {
      if (bookingId) await handleCancelIgnore(to, bookingId);
      return;
    }
    // Менеджер: «Указать причину» — ждём следующее сообщение с причиной.
    if (cmd === CANCEL_REASON_CMD) {
      if (bookingId) await handleCancelReasonStart(to, bookingId);
      return;
    }
    // Гость: оценка квартиры 1–5 («rate_5:bk123»).
    const rateMatch = cmd.match(/^rate_([1-5])$/);
    if (rateMatch) {
      await handleRating(to, ev.from, Number(rateMatch[1]), bookingId);
      return;
    }
    if (cmd === "i_arrived") await handleArrival(to, ev.from, "arrived", bookingId);
    else if (cmd === "i_leaving") await handleArrival(to, ev.from, "leaving", bookingId);
    else await handleCommand(to, cmd, bookingId);
    return;
  }

  // ─── Переход по ссылке-приглашению ────────────────────────────────
  if (ev.kind === "start") {
    const arg = (ev.startPayload || "").trim();
    if (arg.startsWith("maid_")) {
      await handleMaidStart(to, arg.slice(5), ev.from);
      return;
    }
    await handleStart(to, arg, ev.from);
    return;
  }

  // ─── Обычное сообщение ────────────────────────────────────────────
  const text = ev.text || "";

  // Если чат уже привязан к горничной — весь трафик её
  const maid = await findMaidByRcpt(to);
  if (maid) {
    if (text.trim() || ev.photoUrl) {
      await handleMaidFreeText(maid, to, text, ev.messageId ?? null, ev.photoUrl ?? undefined);
    }
    return;
  }

  // Фото или видео от гостя — благодарим и пересылаем менеджеру.
  // Правку уже отправленного медиа повторно не пересылаем.
  if (ev.media) {
    if (!ev.edited) await handleGuestMedia(ev, to);
    return;
  }

  // Гость исправил уже отправленный текст: второй ответ ИИ и второе уведомление
  // не шлём — только сохраняем исправленный вариант в переписке для менеджера.
  if (ev.edited) {
    if (text.trim() && !text.startsWith("/")) {
      const active = await findActiveSessions(to);
      const s = active.length ? active[0] : await findSessionByRcpt(to);
      if (s) await logMessage(s, "inbound", `✏️ Исправлено: ${text}`, { kind: "edited", message_id: ev.messageId ?? null, channel: to.channel });
    }
    return;
  }

  // Ответ менеджера на запрос причины отмены («Ответить» на сообщение бота).
  const cancelBk = bookingIdFromNotice(ev.replyToText);
  if (cancelBk && text.trim() && !text.startsWith("/")) {
    if (await handleCancelReasonReply(to, cancelBk, text)) return;
  }

  // Менеджер нажал «Указать причину» — это сообщение и есть причина отмены.
  if (text.trim() && !text.startsWith("/")) {
    const waitBk = await pendingCancelBooking(to);
    if (waitBk && await handleCancelReasonReply(to, waitBk, text)) return;
  }

  // Команда /id (или просто «id»): бот сообщает chat_id — чтобы менеджер
  // мог скопировать его в настройки уведомлений. Работает без сессии.
  if (/^\/?id$/i.test(text.trim())) {
    await send(to, `Ваш chat_id: <code>${to.chatId}</code>\n\nСкопируйте его в настройки уведомлений менеджеру.`);
    return;
  }

  if (text.startsWith("/")) {
    const cmd = text.split(/\s+/)[0].replace(/^\//, "").split("@")[0];
    await handleCommand(to, cmd);
    return;
  }
  if (text.trim()) await handleFreeText(to, ev.from, text, ev.messageId ?? null);
}

/** Окно, в котором несколько фото подряд (альбом) считаются одной отправкой. */
const MEDIA_BURST_MS = 60_000;

/**
 * Гость прислал фото или видео (с подписью или без).
 * 1) Сохраняем в переписку; 2) пересылаем менеджеру во все каналы:
 *    в Telegram — само фото/видео, в остальные — ссылкой; 3) благодарим гостя.
 * Альбом из нескольких фото — одна благодарность и один заголовок менеджеру.
 */
async function handleGuestMedia(ev: InboundEvent, to: Recipient) {
  const media = ev.media!;
  const label = media.kind === "video" ? "видео" : "фото";
  const caption = (ev.text || "").trim();

  const active = await findActiveSessions(to);
  const session = active.length ? active[0] : await findSessionByRcpt(to);
  if (!session) {
    await send(to, "Спасибо! Чтобы я передал это менеджеру, откройте бота по персональной ссылке из сообщения о бронировании.");
    return;
  }

  // Было ли медиа от гостя в последнюю минуту (альбом или серия фото).
  const sb = svc();
  const { data: recent } = await sb
    .from("guest_messages")
    .select("id")
    .eq("session_id", session.id)
    .eq("direction", "inbound")
    .eq("payload->>kind", "media")
    .gte("created_at", new Date(Date.now() - MEDIA_BURST_MS).toISOString())
    .limit(1);
  const first = !recent?.length;

  await logMessage(session, "inbound", caption ? `[${label}] ${caption}` : `[${label}]`, {
    kind: "media", media_kind: media.kind, url: media.url, message_id: ev.messageId ?? null, channel: to.channel, from: ev.from,
  });

  // Менеджеру — во все каналы.
  const settings = await loadManagerSettings(session.user_id);
  if ((settings as any)?.notify_on_inbound !== false) {
    const fromName = [ev.from?.firstName, ev.from?.lastName].filter(Boolean).join(" ") || ev.from?.username || "Гость";
    const link = media.url ? `\n<a href="${media.url}">Открыть ${label}</a>` : "";
    const header = card("📷", `Гость прислал ${label}`, await sessionHead(session, fromName), [caption ? htmlEscape(caption) : null]);
    await Promise.all(managerRecipients(settings).map(async (m) => {
      try {
        // Telegram → Telegram: пересылаем само сообщение, ссылка не нужна.
        const canCopy = m.channel === "telegram" && to.channel === "telegram" && !!ev.messageId;
        if (first || caption) await send(m, header + (canCopy ? "" : link));
        else if (!canCopy) await send(m, `📷 Ещё ${label} от <b>${htmlEscape(fromName)}</b>.${link}`);
        if (canCopy) {
          const ok = await tgCopyMessage(m.chatId, to.chatId, ev.messageId!);
          if (!ok && !first && !caption) await send(m, `📷 Ещё ${label} от <b>${htmlEscape(fromName)}</b>.${link}`);
          else if (!ok && link) await send(m, link.trim());
        }
      } catch (e) {
        console.error(`[bot] media → менеджер ошибка (${m.channel}:${m.chatId}):`, e);
      }
    }));
  }

  // Гостю — одна благодарность на серию.
  if (first) {
    const reply = `Спасибо! 🙏 Я отправил ${label} менеджеру — он посмотрит и ответит здесь.`;
    await send(to, reply);
    await logMessage(session, "bot", reply, { kind: "media_ack" });
  }
}

// ═══════════════════════════════════════════════════════════════════
// ВЕБХУКИ КАНАЛОВ
// ═══════════════════════════════════════════════════════════════════

async function endpointTelegramWebhook(req: Request): Promise<Response> {
  if (TG_SECRET) {
    const got = req.headers.get("x-telegram-bot-api-secret-token");
    if (got !== await tgWebhookToken()) return json({ ok: false, error: "bad_secret" }, 401);
  }
  let update: any = null;
  try { update = await req.json(); }
  catch { return json({ ok: false, error: "bad_json" }, 400); }
  try {
    const ev = await parseTelegramUpdate(update);
    if (ev) await handleEvent(ev);
  } catch (e) { console.error("[bot] telegram handleEvent error:", e); }
  return json({ ok: true });
}

/**
 * MAX не передаёт секретный заголовок, поэтому секрет кладём в адрес вебхука:
 * .../telegram-bot/max?s=<MAX_WEBHOOK_SECRET>
 */
async function endpointMaxWebhook(req: Request, url: URL): Promise<Response> {
  // Секрет сравниваем без хвостовых пробелов/переводов строки:
  // панель Supabase может дописывать их в конец значения.
  const expected = MAX_SECRET.trim();
  const got = (url.searchParams.get("s") ?? "").trim();
  if (expected && got !== expected) {
    return json({ ok: false, error: "bad_secret" }, 401);
  }
  let update: any = null;
  try { update = await req.json(); }
  catch { return json({ ok: false, error: "bad_json" }, 400); }
  try {
    const ev = parseMaxUpdate(update);
    if (ev) await handleEvent(ev);
  } catch (e) { console.error("[bot] max handleEvent error:", e); }
  return json({ ok: true });
}

/** WhatsApp сначала проверяет адрес GET-запросом с контрольным токеном. */
function endpointWhatsappVerify(url: URL): Response {
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge") ?? "";
  if (mode === "subscribe" && WA_VERIFY && token === WA_VERIFY) {
    return new Response(challenge, { status: 200, headers: { "Content-Type": "text/plain" } });
  }
  return new Response("forbidden", { status: 403 });
}

async function endpointWhatsappWebhook(req: Request): Promise<Response> {
  let body: any = null;
  try { body = await req.json(); }
  catch { return json({ ok: false, error: "bad_json" }, 400); }
  try {
    const events = await parseWhatsappUpdate(body);
    for (const ev of events) await handleEvent(ev);
  } catch (e) { console.error("[bot] whatsapp handleEvent error:", e); }
  // WhatsApp повторяет доставку при любом ответе кроме 200.
  return json({ ok: true });
}

// ═══════════════════════════════════════════════════════════════════
// ЭНДПОИНТЫ ДЛЯ ПРИЛОЖЕНИЯ
// ═══════════════════════════════════════════════════════════════════

/** Какие каналы настроены на сервере и как выглядят ссылки-приглашения. */
async function endpointChannels(req: Request): Promise<Response> {
  const userId = await getUserIdFromJwt(req);
  if (!userId) return json({ ok: false, error: "unauthorized" }, 401);
  const list = enabledChannels();
  return json({
    ok: true,
    channels: list.map((c) => ({
      id: c,
      title: CHANNEL_TITLE[c],
      // Пример ссылки с подставным кодом — чтобы интерфейс мог показать формат.
      invite_example: inviteLink(c, "КОД"),
    })),
  });
}

// Регистрирует вебхук Telegram с секретным токеном. Доступ — только менеджеру
// (по JWT), сам токен бота и секрет читаются из окружения и в ответ не попадают.
async function endpointSetupWebhook(req: Request): Promise<Response> {
  const userId = await getUserIdFromJwt(req);
  if (!userId) return json({ ok: false, error: "unauthorized" }, 401);
  const token = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
  if (!token)     return json({ ok: false, error: "no_bot_token" }, 500);
  if (!TG_SECRET) return json({ ok: false, error: "no_webhook_secret" }, 500);
  const hookUrl = `${SUPABASE_URL}/functions/v1/telegram-bot`;
  try {
    const resp = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: hookUrl,
        secret_token: await tgWebhookToken(),
        allowed_updates: ["message", "callback_query"],
        drop_pending_updates: false,
      }),
    });
    const data = await resp.json();
    // Проверяем состояние вебхука (без секрета в ответе).
    let info: any = null;
    try {
      const ir = await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`);
      const ij = await ir.json();
      if (ij?.ok) info = {
        url_set: Boolean(ij.result?.url),
        pending: ij.result?.pending_update_count ?? null,
        last_error: ij.result?.last_error_message ?? null,
        has_secret: Boolean(ij.result?.has_custom_certificate) || undefined,
      };
    } catch { /* не критично */ }
    return json({ ok: Boolean(data?.ok), webhook_url: hookUrl, description: data?.description ?? null, info });
  } catch (e) {
    console.error("[bot] setup_webhook error:", e);
    return json({ ok: false, error: "telegram_request_failed" }, 502);
  }
}

async function endpointSend(req: Request): Promise<Response> {
  const userId = await getUserIdFromJwt(req);
  if (!userId) return json({ ok: false, error: "unauthorized" }, 401);
  let body: any = null;
  try { body = await req.json(); }
  catch { return json({ ok: false, error: "bad_json" }, 400); }
  const sessionId = body?.session_id;
  const text = (body?.text || "").toString().trim();
  if (!sessionId || !text) return json({ ok: false, error: "session_id_and_text_required" }, 400);
  const sb = svc();
  const { data: session, error } = await sb
    .from("guest_sessions")
    .select("id,user_id,booking_id,tg_chat_id,channel,channel_chat_id")
    .eq("id", sessionId)
    .maybeSingle();
  if (error || !session) return json({ ok: false, error: "session_not_found" }, 404);
  if (session.user_id !== userId) return json({ ok: false, error: "forbidden" }, 403);
  const to = sessionRcpt(session as Session);
  if (!to.chatId) return json({ ok: false, error: "guest_not_connected" }, 409);

  const res = await send(to, text);
  if (!res.ok) {
    console.error("[bot] endpointSend ошибка отправки:", res.error);
    return json({ ok: false, error: "channel_error" }, 502);
  }
  const { error: insErr } = await sb.from("guest_messages").insert({
    user_id: session.user_id,
    session_id: session.id,
    booking_id: session.booking_id,
    direction: "manager",
    body: text,
    payload: { message_id: res.messageId, channel: to.channel, via: "endpoint_send" },
    is_read_by_manager: true,
  });
  if (insErr) console.error("[bot] endpointSend insert:", insErr.message);
  await sb.from("guest_sessions").update({ last_message_at: new Date().toISOString() }).eq("id", session.id);
  return json({ ok: true, message_id: res.messageId, channel: to.channel, tg_message_id: res.messageId });
}

async function endpointTest(req: Request): Promise<Response> {
  const userId = await getUserIdFromJwt(req);
  if (!userId) return json({ ok: false, error: "unauthorized" }, 401);
  const settings = await loadManagerSettings(userId);
  const rcpts = managerRecipients(settings);
  if (rcpts.length === 0) return json({ ok: false, error: "manager_chat_id_not_set" }, 400);
  // Шлём тест каждому получателю; собираем успешные/неудачные каналы.
  const results = await Promise.all(rcpts.map(async (to) => {
    const text = `✅ <b>Это тестовое сообщение от Green Yard.</b>\n\nКанал: <b>${CHANNEL_TITLE[to.channel]}</b>.\nЕсли вы видите его — уведомления настроены корректно и бот будет писать сюда о действиях гостей.`;
    let ok = false;
    try { ok = (await send(to, text)).ok; }
    catch (e) { console.error(`[bot] endpointTest ошибка (${to.channel}:${to.chatId}):`, e); }
    return { channel: to.channel, chat_id: to.chatId, ok };
  }));
  const okCount = results.filter((r) => r.ok).length;
  if (okCount === 0) return json({ ok: false, error: "channel_error", results }, 502);
  return json({ ok: true, sent: okCount, total: results.length, results });
}

/** Сообщение от менеджера горничной. */
async function endpointSendMaid(req: Request): Promise<Response> {
  const userId = await getUserIdFromJwt(req);
  if (!userId) return json({ ok: false, error: "unauthorized" }, 401);
  let body: any = null;
  try { body = await req.json(); }
  catch { return json({ ok: false, error: "bad_json" }, 400); }
  const maidId = body?.maid_id;
  const text = (body?.text || "").toString().trim();
  if (!maidId || !text) return json({ ok: false, error: "maid_id_and_text_required" }, 400);
  const sb = svc();
  const { data: maid, error } = await sb
    .from("maids")
    .select("id, user_id, tg_chat_id, channel, channel_chat_id, name")
    .eq("id", maidId)
    .maybeSingle();
  if (error || !maid) return json({ ok: false, error: "maid_not_found" }, 404);
  if (maid.user_id !== userId) return json({ ok: false, error: "forbidden" }, 403);
  const to = maidRcpt(maid);
  if (!to) return json({ ok: false, error: "maid_not_connected" }, 409);

  const res = await send(to, text);
  if (!res.ok) {
    console.error("[bot] endpointSendMaid ошибка отправки:", res.error);
    return json({ ok: false, error: "channel_error" }, 502);
  }
  await sb.from("maid_messages").insert({
    user_id: maid.user_id,
    maid_id: maid.id,
    tg_chat_id: to.channel === "telegram" ? Number(to.chatId) : null,
    tg_message_id: to.channel === "telegram" && res.messageId ? Number(res.messageId) : null,
    channel: to.channel,
    channel_chat_id: to.chatId,
    direction: "outbound",
    sender: "manager",
    text,
  });
  return json({ ok: true, message_id: res.messageId, channel: to.channel, tg_message_id: res.messageId });
}

/**
 * Ссылка-приглашение для горничной в выбранном канале.
 * Тело: { maid_id, channel }.
 */
async function endpointMaidInvite(req: Request): Promise<Response> {
  const userId = await getUserIdFromJwt(req);
  if (!userId) return json({ ok: false, error: "unauthorized" }, 401);
  let body: any = null;
  try { body = await req.json(); }
  catch { return json({ ok: false, error: "bad_json" }, 400); }
  const maidId = body?.maid_id;
  const channel = isChannel(body?.channel) ? body.channel : "telegram";
  if (!maidId) return json({ ok: false, error: "maid_id_required" }, 400);

  const sb = svc();
  const { data: maid } = await sb.from("maids").select("id, user_id, invite_token").eq("id", maidId).maybeSingle();
  if (!maid) return json({ ok: false, error: "maid_not_found" }, 404);
  if (maid.user_id !== userId) return json({ ok: false, error: "forbidden" }, 403);

  // Токен одноразовый: если его уже погасили при подключении — выпускаем новый.
  let token: string = maid.invite_token ?? "";
  if (!token) {
    token = crypto.randomUUID().replace(/-/g, "").slice(0, 24);
    await sb.from("maids").update({ invite_token: token, updated_at: new Date().toISOString() }).eq("id", maid.id);
  }

  const link = inviteLink(channel, `maid_${token}`);
  if (!link) return json({ ok: false, error: "channel_not_configured", channel }, 409);
  return json({ ok: true, channel, link });
}

/**
 * Ссылка-приглашение для гостя в выбранном канале.
 * Тело: { session_id, channel }.
 */
async function endpointGuestInvite(req: Request): Promise<Response> {
  const userId = await getUserIdFromJwt(req);
  if (!userId) return json({ ok: false, error: "unauthorized" }, 401);
  let body: any = null;
  try { body = await req.json(); }
  catch { return json({ ok: false, error: "bad_json" }, 400); }
  const sessionId = body?.session_id;
  const channel = isChannel(body?.channel) ? body.channel : "telegram";
  if (!sessionId) return json({ ok: false, error: "session_id_required" }, 400);

  const sb = svc();
  const { data: session } = await sb.from("guest_sessions").select("id, user_id, secure_id").eq("id", sessionId).maybeSingle();
  if (!session) return json({ ok: false, error: "session_not_found" }, 404);
  if (session.user_id !== userId) return json({ ok: false, error: "forbidden" }, 403);
  if (!session.secure_id) return json({ ok: false, error: "no_secure_id" }, 409);

  const link = inviteLink(channel, session.secure_id);
  if (!link) return json({ ok: false, error: "channel_not_configured", channel }, 409);
  return json({ ok: true, channel, link });
}

/** Утренние напоминания горничным в день уборки. Защита: заголовок x-cron-secret. */
async function endpointCleaningReminders(req: Request): Promise<Response> {
  const got = req.headers.get("x-cron-secret") || "";
  const sb = svc();
  const { data: cfg } = await sb.from("cron_config").select("secret").eq("key", "cleaning_reminders").maybeSingle();
  const secret = cfg?.secret || Deno.env.get("CRON_SECRET") || "";
  if (!secret || got !== secret) return json({ ok: false, error: "forbidden" }, 403);

  const today = new Date().toISOString().slice(0, 10);

  const { data: cleanings } = await sb
    .from("cleanings")
    .select("id, user_id, booking_id, maid_id, realty_id, apartment_title, scheduled_date, scheduled_time, status, reminded_at")
    .eq("scheduled_date", today)
    .in("status", ["accepted", "pending_response"])
    .is("reminded_at", null);

  let sent = 0;
  for (const c of cleanings || []) {
    if (!c.maid_id) continue;
    const { data: maid } = await sb.from("maids").select("channel, channel_chat_id, tg_chat_id, name").eq("id", c.maid_id).maybeSingle();
    const to = maid ? maidRcpt(maid) : null;
    if (!to) continue;
    const address = await cleaningAddress(sb, c.user_id, c.realty_id);
    const time = String(c.scheduled_time || "").slice(0, 5);
    const guestTimes = await cleaningGuestTimes(sb, c.user_id, c.booking_id, c.realty_id, c.scheduled_date);
    const text = `⏰ Напоминание: сегодня уборка${time ? ", " + time : ""}.\n${placeLines(c.apartment_title, address)}${guestTimes ? "\n" + guestTimes : ""}`;
    // Кнопки: ещё не ответила — «Принять/Отказаться», приняла — «Приступила», бельё, расходники.
    const kb: Btn[][] = c.status === "pending_response"
      ? [[
          { text: "✅ Принять", data: `maid_accept:${c.id}` },
          { text: "❌ Отказаться", data: `maid_decline:${c.id}` },
        ]]
      : [
          [{ text: "🧹 Приступила к уборке", data: `maid_on_site:${c.id}` }],
          [
            { text: "📋 Бельё", data: `linen_show:${c.id}` },
            { text: "⚠️ Проблема с ID", data: `linen_report:${c.id}` },
          ],
          [{ text: "📦 Нужны расходники", data: `maid_supply:${c.id}` }],
        ];
    // Горничные подключены к отдельному боту — шлём через него (профиль "maid").
    const r = await sendMessage(to, text, { buttons: kb, botProfile: "maid" });
    if (r.ok) {
      try {
        await sb.from("maid_messages").insert({
          user_id: c.user_id,
          maid_id: c.maid_id,
          tg_chat_id: to.channel === "telegram" ? Number(to.chatId) : null,
          tg_message_id: to.channel === "telegram" && r.messageId != null ? Number(r.messageId) : null,
          channel: to.channel,
          channel_chat_id: to.chatId,
          direction: "outbound",
          sender: "bot",
          text: text.replace(/<[^>]+>/g, ""),
        });
      } catch (e) { console.error("[tg-bot] reminder log failed:", e); }
      await sb.from("cleanings").update({ reminded_at: new Date().toISOString() }).eq("id", c.id);
      sent++;
    }
  }

  return json({ ok: true, sent, total: (cleanings || []).length });
}

/**
 * Ежедневно (09:00 МСК): залог гостям, у которых сегодня заезд и до выезда
 * не больше 5 дней. Только тем, кто уже запускал бота, и только если по брони
 * ещё нет залога. Защита: заголовок x-cron-secret.
 */
async function endpointDepositAutosend(req: Request): Promise<Response> {
  const got = req.headers.get("x-cron-secret") || "";
  const sb = svc();
  const { data: cfg } = await sb.from("cron_config").select("secret").eq("key", "deposit_autosend").maybeSingle();
  const secret = cfg?.secret || "";
  if (!secret || got !== secret) return json({ ok: false, error: "forbidden" }, 403);

  const today = todayMsk();
  const { data: bookings } = await sb.from("rc_bookings")
    .select("user_id, booking_id, end_date")
    .eq("begin_date", today)
    .limit(500);

  let sent = 0;
  let checked = 0;
  for (const bk of bookings || []) {
    const toCheckout = daysFromToday(bk.end_date);
    if (toCheckout == null || toCheckout < 0 || toCheckout > AUTO_MAX_DAYS) continue;
    checked++;

    // Уже был залог (внесён, возвращён, списан или ссылка действует) — не дублируем.
    const { data: prev } = await sb.from("booking_deposits")
      .select("id")
      .eq("user_id", bk.user_id)
      .eq("booking_id", bk.booking_id)
      .not("status", "in", "(canceled,expired,failed)")
      .limit(1);
    if (prev && prev.length) continue;

    const { data: session } = await sb.from("guest_sessions")
      .select(SESSION_COLS)
      .eq("user_id", bk.user_id)
      .eq("booking_id", bk.booking_id)
      .not("started_at", "is", null)
      .order("started_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!session) continue;
    const to = sessionRcpt(session as Session);
    if (!to.chatId) continue;

    try {
      if (await sendDepositLink(to, session as Session, "auto")) sent++;
    } catch (e) {
      console.error("[bot] deposit_autosend:", (e as Error).message);
    }
  }
  return json({ ok: true, today, checked, sent });
}

// ═══════════════════════════════════════════════════════════════════
// МАРШРУТИЗАЦИЯ
// ═══════════════════════════════════════════════════════════════════

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/telegram-bot/, "") || "/";
  try {
    // Вебхуки мессенджеров
    if (req.method === "POST" && (path === "/" || path === ""))    return await endpointTelegramWebhook(req);
    if (req.method === "POST" && path === "/max")                  return await endpointMaxWebhook(req, url);
    if (req.method === "GET"  && path === "/whatsapp")             return endpointWhatsappVerify(url);
    if (req.method === "POST" && path === "/whatsapp")             return await endpointWhatsappWebhook(req);
    // Просмотр фото/видео из Telegram без токена бота в ссылке.
    if (req.method === "GET"  && path === "/tg_file")              return await handleTgFileProxy(url);

    // Эндпоинты приложения
    if (req.method === "POST" && path === "/send")                 return await endpointSend(req);
    if (req.method === "POST" && path === "/send_maid")            return await endpointSendMaid(req);
    if (req.method === "POST" && path === "/test")                 return await endpointTest(req);
    if (req.method === "POST" && path === "/maid_invite")          return await endpointMaidInvite(req);
    if (req.method === "POST" && path === "/guest_invite")         return await endpointGuestInvite(req);
    if (req.method === "GET"  && path === "/channels")             return await endpointChannels(req);
    if (req.method === "POST" && path === "/cleaning_reminders")   return await endpointCleaningReminders(req);
    if (req.method === "POST" && path === "/deposit_autosend")     return await endpointDepositAutosend(req);
    if (req.method === "POST" && path === "/quality_tick")         return await endpointQualityTick(req, url);
    if (req.method === "POST" && path === "/setup_webhook")        return await endpointSetupWebhook(req);

    if (req.method === "GET" && (path === "/" || path === "")) {
      return json({
        ok: true,
        service: "green-yard-bot",
        version: 15,
        enabled_channels: enabledChannels(),
        endpoints: [
          "POST /", "POST /max", "GET|POST /whatsapp",
          "POST /send", "POST /send_maid", "POST /test",
          "POST /maid_invite", "POST /guest_invite",
          "GET /channels", "POST /cleaning_reminders", "POST /deposit_autosend", "POST /setup_webhook",
        ],
      });
    }
    return json({ ok: false, error: "not_found", path }, 404);
  } catch (e) {
    // Полные детали (включая stack) — только в серверный лог;
    // клиенту отдаём общее сообщение (CodeQL js/stack-trace-exposure).
    console.error("[bot] router error:", e);
    return json({ ok: false, error: "Internal server error" }, 500);
  }
});
