/*!
 * Green Yard / Расходники — проприетарное ПО.
 * Copyright (c) 2026 Гусейнов Давид. Все права защищены.
 *
 * Копирование, распространение, переработка и обратная разработка
 * (reverse engineering) запрещены без письменного разрешения правообладателя.
 * Условия: см. файл LICENSE. Нарушение влечёт ответственность по ст. 1252,
 * 1301 ГК РФ.
 */
// Edge Function: отдельный бот для горничных (v1).
//
// Держит собственный Telegram- и MAX-токен (MAID_TELEGRAM_BOT_TOKEN /
// MAID_MAX_BOT_TOKEN), работает независимо от общего бота гостей/менеджера.
// Все ответы горничной идут через botProfile: "maid". Уведомления менеджеру по
// уборкам (29.11.2026) — сюда же, в чаты менеджера, подключённые по ссылке mgr_<token>
// (manager_bot_links, отдельно для каждого аккаунта); пока не подключён — в гостевой бот.
// См. ../_shared/mgr_notify.ts.
//
// deno-lint-ignore-file no-explicit-any
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import {
  answerCallback,
  type BotProfile,
  type Btn,
  type ChannelId,
  CHANNEL_TITLE,
  channelEnabled,
  enabledChannels,
  handleTgFileProxy,
  htmlEscape,
  type InboundEvent,
  inviteLink,
  isChannel,
  parseMaxUpdate,
  parseTelegramUpdate,
  type Recipient,
  sendMessage,
} from "../_shared/channels.ts";
import { cleaningAddress, cleaningGuestTimes, placeLines } from "../_shared/cleaning_address.ts";
import {
  card,
  cleaningHead,
  notifyMaidBot,
  onCleaningAccepted,
  onCleaningDeclined,
  onMaidJoined,
  runMaidDigest,
} from "../_shared/mgr_notify.ts";
import { APP_URL } from "../_shared/tochka.ts";

const MAID_PROFILE: BotProfile = "maid";

const TG_SECRET    = Deno.env.get("MAID_TELEGRAM_WEBHOOK_SECRET")   ?? "";
const MAX_SECRET   = Deno.env.get("MAID_MAX_WEBHOOK_SECRET")        ?? "";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")                   ?? "";
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")      ?? "";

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

// Telegram разрешает в secret_token только [A-Za-z0-9_-]; менеджер мог задать
// произвольный секрет. Приводим к SHA-256 hex, как в общем боте.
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

// ─── Отправка ─────────────────────────────────────────────────────────

/** Надпись на постоянной reply-клавиатуре в чате горничной. */
const MAID_KB_LABEL = "🧹 Мои уборки";

/**
 * Отправка в Telegram-чат горничной с постоянной reply-клавиатурой.
 * Если указаны inline-кнопки — шлём их (inline_keyboard); клавиатура снизу
 * при этом всё равно остаётся, потому что мы её ставим с is_persistent.
 * Если inline-кнопок нет — шлём reply-клавиатуру с одной кнопкой «Мои уборки».
 */
async function sendMaidTg(chatId: string, html: string, inlineButtons?: Btn[][]) {
  const token = (Deno.env.get("MAID_TELEGRAM_BOT_TOKEN") ?? "").replace(/\s/g, "");
  if (!token) return { ok: false, messageId: null, error: "no_token" } as const;

  const payload: Record<string, any> = {
    chat_id: chatId,
    text: html,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };

  if (inlineButtons?.length) {
    payload.reply_markup = {
      inline_keyboard: inlineButtons.map((row) =>
        row.map((b) => (b.url ? { text: b.text, url: b.url } : { text: b.text, callback_data: b.data ?? "" }))
      ),
    };
  } else {
    payload.reply_markup = {
      keyboard: [[{ text: MAID_KB_LABEL }]],
      resize_keyboard: true,
      is_persistent: true,
    };
  }

  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await r.json().catch(() => ({}));
  if (!data?.ok) {
    console.error("[maid-bot] sendMaidTg:", JSON.stringify(data).slice(0, 500));
    return { ok: false, messageId: null, error: "tg_send_failed" } as const;
  }
  return { ok: true, messageId: data?.result?.message_id != null ? String(data.result.message_id) : null } as const;
}

/** Горничной: через bot-профиль "maid". В Telegram — с постоянной клавиатурой. */
async function sendMaid(to: Recipient, html: string, buttons?: Btn[][]) {
  if (to.channel === "telegram") return await sendMaidTg(to.chatId, html, buttons);
  return await sendMessage(to, html, { buttons, botProfile: MAID_PROFILE });
}

/** Менеджеру: через общий бот (профиль "default"). */
async function sendManagerRcpt(to: Recipient, html: string) {
  return await sendMessage(to, html, { botProfile: "default" });
}

// ─── Настройки менеджера ──────────────────────────────────────────────

type ManagerSettings = {
  manager_tg_chat_id: number | null;
  manager_channel: ChannelId | null;
  manager_channel_chat_id: string | null;
  notify_on_inbound: boolean | null;
  notify_on_cleaning_response: boolean | null;
  notify_on_supply_request: boolean | null;
  manager_recipients: Array<{ channel: string; chat_id: string }> | null;
};

function managerRcpt(s: any): Recipient | null {
  const channel = (isChannel(s?.manager_channel) ? s.manager_channel : "telegram") as ChannelId;
  const chatId = s?.manager_channel_chat_id
    ?? (channel === "telegram" && s?.manager_tg_chat_id != null ? String(s.manager_tg_chat_id) : null);
  return chatId ? { channel, chatId } : null;
}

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

async function loadManagerSettings(userId: string) {
  const sb = svc();
  const { data, error } = await sb
    .from("manager_settings")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) console.error("[maid-bot] loadManagerSettings:", error.message);
  return data;
}

// ─── Горничные ────────────────────────────────────────────────────────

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

/** Сегодняшняя дата по Москве (YYYY-MM-DD). */
function mskToday(): string {
  return new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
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

/**
 * Уведомить СЛЕДУЮЩЕГО гостя, что квартира готова.
 * Уборка привязана к брони выезжающего гостя, поэтому ищем бронь той же квартиры
 * с заездом в день уборки (или уже наступившим, если уборку закрыли позже).
 * Если следующий гость заезжает в другой день или уже отметил «Я приехал» — ничего не шлём.
 * Шлём через общий гостиный бот (профиль "default"), без кнопок.
 */
async function notifyGuestCleaningDone(userId: string, cleaning: { booking_id: string | null; realty_id: number | null; scheduled_date: string | null }) {
  if (!cleaning?.realty_id || !cleaning?.scheduled_date) return;
  const sb = svc();
  const day = String(cleaning.scheduled_date).slice(0, 10);
  const today = mskToday();
  const upTo = day > today ? day : today;

  const { data: next } = await sb
    .from("rc_bookings")
    .select("booking_id, begin_date")
    .eq("user_id", userId)
    .eq("realty_id", cleaning.realty_id)
    .eq("status", "booked")
    .gte("begin_date", day)
    .lte("begin_date", upTo)
    .neq("booking_id", Number(cleaning.booking_id) || 0)
    .order("begin_date", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (!next) return;

  const { data: gs } = await sb
    .from("guest_sessions")
    .select("id, booking_id, channel, channel_chat_id, tg_chat_id, arrived_at")
    .eq("user_id", userId)
    .eq("booking_id", next.booking_id)
    .not("started_at", "is", null)
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!gs || gs.arrived_at) return;
  const channel = (isChannel(gs.channel) ? gs.channel : "telegram") as ChannelId;
  const chatId = gs.channel_chat_id
    ?? (channel === "telegram" && gs.tg_chat_id != null ? String(gs.tg_chat_id) : null);
  if (!chatId) return;

  const html = "🏠 Квартира готова к вашему заезду — уборка завершена. Ждём вас!";
  const r = await sendMessage({ channel, chatId }, html, { botProfile: "default" });
  if (r?.ok) {
    // Чтобы менеджер видел это сообщение в переписке с гостем.
    await sb.from("guest_messages").insert({
      user_id: userId,
      session_id: gs.id,
      booking_id: gs.booking_id,
      direction: "bot",
      body: html,
      payload: { kind: "cleaning_done" },
      is_read_by_manager: true,
    });
  }
}

// ─── Бельё: поиск apartment_id и сводка ─────────────────────────────────

/**
 * Возвращает apartment_id квартиры по realty_id, читая клиентский app_state.
 * Точно так же делает telegram-bot/resolveApartmentId. Без apartment_id мы
 * не сможем прочитать таблицы linen_items/linen_events/apartment_linen_norms.
 */
async function resolveApartmentIdByRealty(userId: string, realtyId: number | null): Promise<string | null> {
  if (!realtyId) return null;
  const sb = svc();
  const { data, error } = await sb.from("app_state").select("state").eq("user_id", userId).maybeSingle();
  if (error || !data?.state) return null;
  const apts = (data.state?.apartments ?? []) as any[];
  const found = apts.find((a) => String(a?.externalIds?.realtyCalendarUnitId ?? "") === String(realtyId));
  return found?.id ? String(found.id) : null;
}

/** Человеческие подписи типов белья (те же, что в клиентском linen.js). */
const LINEN_TYPE_LABELS: Record<string, string> = {
  navolochka: "Наволочки",
  pododeyalnik: "Пододеяльники",
  pododeyalnik_s: "Пододеяльники S",
  prostynya: "Простыни",
  prostynya_s: "Простыни S",
  polotence_s: "Полотенца S",
  polotence_m: "Полотенца M",
  polotence_l: "Полотенца L",
};
const LINEN_STATUS_LABELS: Record<string, string> = {
  ready: "готово",
  in_use: "в исп.",
  laundry: "в стирке",
  stained: "пятно",
  retired: "списано",
};

/** Словарь ключевых слов для распознавания типа белья в тексте клинера. */
function detectLinenType(text: string): string | null {
  const t = (text || "").toLowerCase();
  if (/\bnav|наволоч/.test(t)) return "navolochka";
  // СНАЧАЛА проверяем _s-варианты (чтобы не поесть их общим паттерном).
  if (/\bpods\b|пододеял.*\bs\b|пододеял.*(односпал|мал)/.test(t)) return "pododeyalnik_s";
  if (/\bpros\b|простын.*\bs\b|простын.*(односпал|мал)/.test(t)) return "prostynya_s";
  if (/\bpod\b|пододеял/.test(t)) return "pododeyalnik";
  if (/\bpro\b|простын/.test(t)) return "prostynya";
  if (/\bpols\b|полотен.*\bs\b|полотен.*мал/.test(t)) return "polotence_s";
  if (/\bpolm\b|полотен.*\bm\b|полотен.*сред/.test(t)) return "polotence_m";
  if (/\bpoll\b|полотен.*\bl\b|полотен.*больш/.test(t)) return "polotence_l";
  return null;
}

/** Извлечь все короткие цифровые ID (1–6 цифр) из текста, нормализовать в 4 цифры. */
function extractShortIds(text: string): string[] {
  const matches = String(text || "").match(/\b\d{1,6}\b/g) || [];
  const norm = matches.map((m) => m.padStart(4, "0"));
  return Array.from(new Set(norm));
}

/**
 * Читает состояние белья квартиры и возвращает готовый HTML-фрагмент.
 * Если apartment_id не найден — возвращает предупреждающий текст.
 * Не бросает исключений: любую ошибку конвертирует в подсказку.
 */
async function buildLinenSummary(userId: string, apartmentId: string | null): Promise<string> {
  if (!apartmentId) return "ℹ️ Учёт белья не подключён для этой квартиры.";
  const sb = svc();
  const { data: items, error } = await sb
    .from("linen_items")
    .select("id, short_id, type, status")
    .eq("user_id", userId)
    .eq("apartment_id", apartmentId)
    .neq("status", "retired")
    .order("type", { ascending: true })
    .order("short_id", { ascending: true });
  if (error) {
    console.error("[maid-bot] buildLinenSummary:", error.message);
    return "⚠️ Не удалось загрузить бельё.";
  }
  if (!items || items.length === 0) return "ℹ️ Учёт белья для этой квартиры ещё не заведён.";

  // Группируем по типу: в «есть» — все не-retired ID; в «пятно» — только stained.
  const byType = new Map<string, { have: string[]; stained: string[] }>();
  for (const it of items as any[]) {
    const key = String(it.type);
    if (!byType.has(key)) byType.set(key, { have: [], stained: [] });
    const bucket = byType.get(key)!;
    const shownId = String(it.short_id || it.id);
    bucket.have.push(shownId);
    if (String(it.status) === "stained") bucket.stained.push(shownId);
  }

  const lines: string[] = ["🛏 <b>Бельё квартиры</b>"];
  const orderedTypes = ["navolochka", "pododeyalnik", "pododeyalnik_s", "prostynya", "prostynya_s", "polotence_s", "polotence_m", "polotence_l"];
  for (const t of orderedTypes) {
    const b = byType.get(t);
    if (!b || b.have.length === 0) continue;
    const label = LINEN_TYPE_LABELS[t] || t;
    lines.push(
      `\n<b>${htmlEscape(label)}</b> — есть ${b.have.length}` +
      `\n  ID: ${htmlEscape(b.have.join(", "))}` +
      (b.stained.length ? `\n  ⚠️ пятно: ${htmlEscape(b.stained.join(", "))}` : "")
    );
  }
  if (lines.length === 1) return "ℹ️ Все позиции белья списаны.";
  return lines.join("\n");
}

/**
 * Кнопки для сообщения о принятой уборке: показать бельё + сообщить о проблеме.
 * Обе кнопки безопасны — ничего в базе не меняют без явного подтверждения.
 */
function linenActionButtons(cleaningId: string): Btn[] {
  return [
    { text: "📋 Бельё", data: `linen_show:${cleaningId}` },
    { text: "⚠️ Проблема с ID", data: `linen_report:${cleaningId}` },
  ];
}

/**
 * Рабочие кнопки уборки по статусу:
 * принята — «Приступила», на месте — «Завершена»; плюс бельё и расходники.
 */
function workButtons(cleaningId: string, status: string): Btn[][] {
  const main: Btn[] = status === "on_site"
    ? [{ text: "✅ Уборка завершена", data: `maid_completed:${cleaningId}` }]
    : [{ text: "🧹 Приступила к уборке", data: `maid_on_site:${cleaningId}` }];
  return [
    main,
    linenActionButtons(cleaningId),
    [{ text: "📦 Нужны расходники", data: `maid_supply:${cleaningId}` }],
  ];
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
    await sendMaid(to, "Уборка не найдена или уже неактуальна.");
    return true;
  }

  // Кнопка из списка «Мои уборки»: карточка одной уборки с кнопками действий.
  if (action === "maid_card") {
    if (cleaning.maid_id !== maid.id || !["accepted", "on_site"].includes(cleaning.status)) {
      await sendMaid(to, "Эта уборка уже неактуальна.");
      return true;
    }
    const time = (cleaning.scheduled_time || "").slice(0, 5);
    const addr = await cleaningAddress(sb, maid.user_id, cleaning.realty_id);
    const stText = cleaning.status === "on_site" ? " — <i>вы на месте</i>" : "";
    const gt = await cleaningGuestTimes(sb, maid.user_id, cleaning.booking_id, cleaning.realty_id, cleaning.scheduled_date);
    await sendMaid(to, `🧹 <b>${fmtDateShort(cleaning.scheduled_date)}${time ? ", " + time : ""}</b>${stText}\n${placeLines(cleaning.apartment_title, addr)}${gt ? "\n" + gt : ""}`, workButtons(cleaning.id, cleaning.status));
    return true;
  }

  // Старое предложение (дата уборки уже прошла) — горничной не предлагаем.
  if ((action === "maid_accept" || action === "maid_decline") &&
      cleaning.status === "pending_response" && cleaning.scheduled_date && cleaning.scheduled_date < mskToday()) {
    await sendMaid(to, "Эта уборка уже неактуальна.");
    return true;
  }

  if (action === "maid_accept") {
    if (cleaning.status !== "pending_response") {
      if (cleaning.maid_id && cleaning.maid_id !== maid.id) {
        await sendMaid(to, `Эта уборка уже принята другой горничной. Спасибо.`);
      } else {
        await sendMaid(to, `Статус уборки: ${cleaning.status}.`);
      }
      return true;
    }
    // Кто первый принял — тот и получает: обновляем, только если уборка ещё свободна.
    const { data: won } = await sb.from("cleanings").update({
      status: "accepted",
      maid_id: maid.id,
      accepted_at: new Date().toISOString(),
      tg_message_id: to.channel === "telegram" && messageId ? Number(messageId) : null,
      channel: to.channel,
      channel_message_id: messageId,
    }).eq("id", cleaning.id)
      .eq("status", "pending_response")
      .or(`maid_id.is.null,maid_id.eq.${maid.id}`)
      .select("id");
    if (!Array.isArray(won) || won.length === 0) {
      await sendMaid(to, `Эта уборка уже принята другой горничной. Спасибо.`);
      return true;
    }

    const offered: string[] = Array.isArray(cleaning.offered_to) ? cleaning.offered_to : [];
    for (const otherId of offered) {
      if (otherId === maid.id) continue;
      const { data: other } = await sb.from("maids").select("channel, channel_chat_id, tg_chat_id").eq("id", otherId).maybeSingle();
      const otherTo = other ? maidRcpt(other) : null;
      if (otherTo) {
        await sendMaid(otherTo, `ℹ️ Уборка (${htmlEscape(cleaning.apartment_title || "")}, ${fmtDateShort(cleaning.scheduled_date)}) уже принята другой горничной.`);
      }
    }

    // Подтверждение принятия уборки + рабочие кнопки («Приступила», бельё, расходники).
    await sendMaid(
      to,
      `✅ Спасибо. Уборка <b>${fmtDateShort(cleaning.scheduled_date)}</b> за вами.\nКогда придёте на место — нажмите «Приступила к уборке».`,
      workButtons(cleaning.id, "accepted"),
    );
    // Обычное принятие — в сводку 17:00; после переноса — сразу «согласна на перенос».
    await onCleaningAccepted(sb, maid.user_id, cleaning, maid.name);
    return true;
  }

  if (action === "maid_decline") {
    if (cleaning.status !== "pending_response") {
      await sendMaid(to, `Уборка уже в статусе: ${cleaning.status}.`);
      return true;
    }
    const offered: string[] = Array.isArray(cleaning.offered_to) ? cleaning.offered_to : [];
    const others = offered.filter((id) => id !== maid.id);
    const updatePatch: any = { declined_at: new Date().toISOString(), offered_to: others };
    if (others.length === 0) updatePatch.status = "declined";
    await sb.from("cleanings").update(updatePatch).eq("id", cleaning.id);

    await sendMaid(to, `❌ Хорошо, передали менеджеру. Уборка <b>${fmtDateShort(cleaning.scheduled_date)}</b>.`);
    await onCleaningDeclined(sb, maid.user_id, cleaning, maid.name, others.length === 0);
    return true;
  }

  if (action === "maid_on_site") {
    if (cleaning.maid_id !== maid.id) {
      await sendMaid(to, "Эта уборка не назначена вам.");
      return true;
    }
    if (cleaning.status === "completed") {
      await sendMaid(to, "Уборка уже завершена.");
      return true;
    }
    await sb.from("cleanings").update({
      status: "on_site",
      on_site_at: new Date().toISOString(),
    }).eq("id", cleaning.id);

    const kb: Btn[][] = workButtons(cleaning.id, "on_site");
    await sendMaid(to, `🏠 Отмечено: вы на месте.\n📍 ${htmlEscape(cleaning.apartment_title || "")}\n\nКогда закончите — нажмите кнопку ниже.`, kb);
    // «На месте» — в сводку 17:00 (если не завершила — в «проблемы статуса»).
    return true;
  }

  if (action === "maid_completed") {
    if (cleaning.maid_id !== maid.id) {
      await sendMaid(to, "Эта уборка не назначена вам.");
      return true;
    }
    if (cleaning.status === "completed") {
      await sendMaid(to, "Уборка уже отмечена как завершённая.");
      return true;
    }
    await sb.from("cleanings").update({
      status: "completed",
      completed_at: new Date().toISOString(),
    }).eq("id", cleaning.id);

    await sendMaid(to, `✅ Спасибо! Уборка отмечена как завершённая.\n📍 ${htmlEscape(cleaning.apartment_title || "")}`);
    // «Завершила» — в сводку 17:00.

    // Уведомление гостю: квартира готова. Не ломаем уборку, если не вышло.
    try { await notifyGuestCleaningDone(cleaning.user_id, cleaning); }
    catch (e) { console.error("[maid-bot] notifyGuestCleaningDone:", e); }
    return true;
  }

  if (action === "maid_supply") {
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
    await sendMaid(to, `📦 Напишите, что нужно докупить — можно текстом и/или фото.\nВаше следующее сообщение будет отправлено менеджеру как заявка.`);
    return true;
  }

  return false;
}

/**
 * Обработка кнопок белья (`linen_show`, `linen_report`).
 * Важно: в базе ничего не меняем — только пересылка владельцу.
 * Списание делает только владелец в веб-приложении.
 */
async function handleLinenCallback(maid: Maid, to: Recipient, data: string): Promise<boolean> {
  const [action, cleaningId] = data.split(":");
  if (!cleaningId) return false;
  const sb = svc();

  const { data: cleaning } = await sb
    .from("cleanings")
    .select("id, user_id, maid_id, apartment_title, realty_id")
    .eq("id", cleaningId)
    .maybeSingle();
  if (!cleaning || cleaning.user_id !== maid.user_id) return false;
  // Защита от чужой уборки: кнопки видны только «своей», но вдруг кликнул старую.
  if (cleaning.maid_id && cleaning.maid_id !== maid.id) return false;

  const apartmentId = await resolveApartmentIdByRealty(maid.user_id, cleaning.realty_id ?? null);

  if (action === "linen_show") {
    const html = await buildLinenSummary(maid.user_id, apartmentId);
    await sendMaid(to, html);
    return true;
  }

  if (action === "linen_report") {
    if (!apartmentId) {
      await sendMaid(to, "ℹ️ Учёт белья не подключён для этой квартиры. Сообщите менеджеру обычным сообщением.");
      return true;
    }
    // Ставим ожидание в maid_messages — следующее сообщение клинера будет отчётом о проблеме.
    await sb.from("maid_messages").insert({
      user_id: maid.user_id,
      maid_id: maid.id,
      tg_chat_id: to.channel === "telegram" ? Number(to.chatId) : null,
      channel: to.channel,
      channel_chat_id: to.chatId,
      direction: "system",
      sender: "bot",
      text: `awaiting_linen_report:${cleaning.id}`,
    });
    await sendMaid(
      to,
      `⚠️ Напишите <b>тип</b> и <b>ID</b> белья с проблемой, например:\n<code>наволочка 0001</code>\n<code>полотенце M 0003</code>\nМожно несколько ID через запятую. Фото — желательно.\n\nСледующее сообщение будет считаться отчётом о пятне.`,
    );
    return true;
  }

  return false;
}

/** Горничная перешла по ссылке-приглашению: привязываем её чат к каналу. */
async function handleMaidStart(to: Recipient, token: string, from: InboundEvent["from"]) {
  const maid = await findMaidByInviteToken(token);
  if (!maid) {
    await sendMaid(to, "Ссылка-приглашение недействительна или уже использована. Попросите менеджера прислать новую.");
    return;
  }
  const sb = svc();
  await sb.from("maids").update({
    tg_chat_id: to.channel === "telegram" ? Number(to.chatId) : null,
    channel: to.channel,
    channel_chat_id: to.chatId,
    invite_token: null,
    updated_at: new Date().toISOString(),
  }).eq("id", maid.id);

  const bound: Maid = { ...maid, channel: to.channel, channel_chat_id: to.chatId };
  const displayName = maid.name || [from?.firstName, from?.lastName].filter(Boolean).join(" ") || "";
  const welcome = `Здравствуйте, <b>${htmlEscape(displayName)}</b>.\n\nКогда появится новая уборка, вы получите сообщение с двумя кнопками: <b>Принять</b> или <b>Отказаться</b>.\n\nВнизу чата есть кнопка <b>🧹 Мои уборки</b> — там всегда актуальный список ваших уборок.\n\nНапишите любое сообщение в этот чат — менеджер его увидит и ответит.`;
  await sendMaid(to, welcome);
  await logMaidMessage(bound, "outbound", "bot", welcome);

  await onMaidJoined(sb, maid.user_id, maid.id, displayName, CHANNEL_TITLE[to.channel]);
}

/** Нормализация текста кнопки «Мои уборки» (без эмодзи, в нижнем регистре). */
function isMyCleaningsCmd(text: string): boolean {
  const t = (text || "").toLowerCase().replace(/[^а-яё\s]/gi, "").trim();
  return t === "мои уборки" || t === "моиуборки";
}

/** Показывает список предстоящих уборок горничной:
 *  — принятые (accepted / on_site) — чьи точно
 *  — предложенные, но ещё никем не принятые (pending_response и горничная в offered_to)
 * Завершённые и отменённые не показываем. Чужие (кто-то уже взял) — тоже не. */
async function showMyCleanings(maid: Maid, to: Recipient) {
  const sb = svc();
  const todayIso = mskToday();

  // Квартиры, закреплённые за горничной сейчас (могут взять любую без приглашения).
  const { data: myApts } = await sb
    .from("maid_apartments")
    .select("realty_id")
    .eq("user_id", maid.user_id)
    .eq("maid_id", maid.id);
  const myRealtyIds = new Set<number>((myApts || []).map((x: any) => x.realty_id));

  const { data: rows } = await sb
    .from("cleanings")
    .select("id, booking_id, apartment_title, scheduled_date, scheduled_time, status, maid_id, offered_to, realty_id")
    .eq("user_id", maid.user_id)
    .gte("scheduled_date", todayIso)
    .in("status", ["pending_response", "accepted", "on_site"])
    .order("scheduled_date", { ascending: true });

  const mine = (rows || []).filter((c: any) => {
    if (c.maid_id === maid.id) return true;
    if (!c.maid_id && c.status === "pending_response") {
      const offered: string[] = Array.isArray(c.offered_to) ? c.offered_to : [];
      // Видим все свободные уборки: или нам предложили конкретно, или мы закреплены
      // за квартирой (при согласии уборка всё равно уйдёт к нам).
      return offered.includes(maid.id) || myRealtyIds.has(c.realty_id);
    }
    return false;
  });

  if (mine.length === 0) {
    await sendMaid(to, "На ближайшее время у вас нет запланированных уборок.");
    return;
  }

  // Все уборки — одним сообщением; под ним по строке кнопок на уборку.
  // Лимит — чтобы сообщение и клавиатура уместились в ограничения мессенджеров.
  const LIST_MAX = 15;
  const shown = (mine as any[]).slice(0, LIST_MAX);

  // Адреса из инструкций для гостей — один раз на квартиру.
  const addrCache = new Map<string, string | null>();
  for (const c of shown) {
    const k = String(c.realty_id ?? "");
    if (!addrCache.has(k)) addrCache.set(k, await cleaningAddress(sb, maid.user_id, c.realty_id));
  }
  // Время гостей (выезд/следующий заезд), если менеджер указал его в брони — параллельно.
  const guestTimes = await Promise.all(shown.map((c: any) =>
    cleaningGuestTimes(sb, maid.user_id, c.booking_id, c.realty_id, c.scheduled_date)));

  const lines: string[] = [];
  const listKb: Btn[][] = [];
  shown.forEach((c: any, i: number) => {
    const n = i + 1;
    const time = (c.scheduled_time || "").slice(0, 5);
    const marker = c.status === "accepted" ? "✅" : c.status === "on_site" ? "🏠" : "❓";
    const statusText = c.status === "pending_response" ? " — <i>ожидает ответа</i>"
      : c.status === "on_site" ? " — <i>вы на месте</i>"
      : "";
    lines.push(`${n}. ${marker} <b>${fmtDateShort(c.scheduled_date)}${time ? ", " + time : ""}</b>${statusText}\n${placeLines(c.apartment_title, addrCache.get(String(c.realty_id ?? "")) ?? null)}${guestTimes[i] ? "\n" + guestTimes[i] : ""}`);
    if (c.status === "pending_response") {
      listKb.push([
        { text: `✅ Принять №${n}`, data: `maid_accept:${c.id}` },
        { text: `❌ Отказаться №${n}`, data: `maid_decline:${c.id}` },
      ]);
    } else {
      listKb.push([{ text: `🧹 №${n} — действия`, data: `maid_card:${c.id}` }]);
    }
  });
  const more = mine.length > shown.length ? `\n\n…и ещё ${mine.length - shown.length}.` : "";
  await sendMaid(to, `<b>Ваши предстоящие уборки (${mine.length}):</b>\n\n${lines.join("\n\n")}${more}`, listKb);
}

async function handleMaidFreeText(maid: Maid, to: Recipient, text: string, messageId: string | null, photoUrl?: string) {
  // Кнопка «Мои уборки» — отдаём список, не трогаем менеджера.
  if (!photoUrl && isMyCleaningsCmd(text)) {
    await showMyCleanings(maid, to);
    return;
  }

  const sb = svc();

  // Ищем любое ожидание от клинера: supply или linen_report.
  // Берём самое свежее — в выборке оба типа; какой первым — тот и обрабатываем.
  const { data: sysMsgs } = await sb
    .from("maid_messages")
    .select("id, text")
    .eq("maid_id", maid.id)
    .eq("direction", "system")
    .or("text.like.awaiting_supply:%,text.like.awaiting_linen_report:%")
    .order("created_at", { ascending: false })
    .limit(1);
  const sysMsg = (sysMsgs || [])[0] || null;

  if (sysMsg?.text && String(sysMsg.text).startsWith("awaiting_linen_report:")) {
    const cleaningId = String(sysMsg.text).replace("awaiting_linen_report:", "");
    const { data: cleaning } = await sb
      .from("cleanings")
      .select("realty_id, apartment_title, booking_id")
      .eq("id", cleaningId)
      .maybeSingle();
    const apartmentId = await resolveApartmentIdByRealty(maid.user_id, cleaning?.realty_id ?? null);
    await sb.from("maid_messages").delete().eq("id", sysMsg.id);
    await logMaidMessage(maid, "inbound", "maid", text, messageId, photoUrl);

    // Парсим текст: тип + один/несколько ID.
    const typeKey = detectLinenType(text);
    const shortIds = extractShortIds(text);
    const marked: string[] = [];
    const skipped: string[] = [];
    if (apartmentId && typeKey && shortIds.length > 0) {
      for (const sid of shortIds) {
        const { data: rows } = await sb
          .from("linen_items")
          .select("id, status")
          .eq("user_id", maid.user_id)
          .eq("apartment_id", apartmentId)
          .eq("type", typeKey)
          .eq("short_id", sid)
          .limit(1);
        const item = (rows || [])[0];
        if (!item) { skipped.push(sid); continue; }
        if (item.status === "retired") { skipped.push(sid); continue; }
        const nowIso = new Date().toISOString();
        const { error: updErr } = await sb
          .from("linen_items")
          .update({ status: "stained", stain_note: text || "", updated_at: nowIso })
          .eq("id", item.id)
          .eq("user_id", maid.user_id);
        if (updErr) { skipped.push(sid); continue; }
        await sb.from("linen_events").insert({
          user_id: maid.user_id,
          item_id: item.id,
          apartment_id: apartmentId,
          from_status: item.status,
          to_status: "stained",
          actor: "maid",
          note: text || "",
          photo_url: photoUrl || "",
          cleaning_id: cleaningId,
        });
        marked.push(sid);
      }
    }

    const summaryLine = marked.length
      ? `✅ Помечено как пятно: ${marked.join(", ")}`
      : "ℹ️ Не удалось автоматически распознать тип/ID — владелец посмотрит вручную.";
    const skipLine = skipped.length ? `\n⚠️ Не найдены/списаны: ${skipped.join(", ")}` : "";

    await sendMaid(to, `${summaryLine}${skipLine}\nОтчёт отправлен владельцу.`);
    await notifyMaidBot(sb, maid.user_id, card("⚠️", "Проблема с бельём", await cleaningHead(sb, maid.user_id, cleaning), [
      `От: <b>${htmlEscape(maid.name)}</b>`,
      typeKey ? `Тип: <b>${htmlEscape(LINEN_TYPE_LABELS[typeKey] || typeKey)}</b>` : "Тип: не распознан",
      marked.length ? `ID в статусе «пятно»: <b>${htmlEscape(marked.join(", "))}</b>` : null,
      skipped.length ? `Не найдены: ${htmlEscape(skipped.join(", "))}` : null,
      htmlEscape(text || "(без описания)"),
      photoUrl ? `<a href="${photoUrl}">фото</a>` : null,
      "<i>Решение о списании примите в веб-приложении.</i>",
    ]), { flag: "notify_on_inbound" });
    return;
  }

  if (sysMsg?.text && String(sysMsg.text).startsWith("awaiting_supply:")) {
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
    await sb.from("maid_messages").delete().eq("id", sysMsg.id);

    await logMaidMessage(maid, "inbound", "maid", text, messageId, photoUrl);
    await sendMaid(to, `📦 Заявка на расходники принята. Менеджер уведомлён.`);
    await notifyMaidBot(sb, maid.user_id, card("📦", "Заявка на расходники", { apt: cleaning?.apartment_title || null }, [
      `От: <b>${htmlEscape(maid.name)}</b>`,
      htmlEscape(text || "(без описания)"),
      photoUrl ? `<a href="${photoUrl}">фото</a>` : null,
    ]), { flag: "notify_on_supply_request" });
    return;
  }

  await logMaidMessage(maid, "inbound", "maid", text, messageId, photoUrl);
  await notifyMaidBot(sb, maid.user_id, card("💬", `${maid.name || "Горничная"} пишет`, {}, [
    text ? htmlEscape(text) : null,
    photoUrl ? `<a href="${photoUrl}">фото</a>` : null,
    `Ответить можно в приложении: <a href="${APP_URL}">открыть приложение</a>.`,
  ]), { flag: "notify_on_inbound" });
}

// ─── Менеджер в боте горничных ────────────────────────────────────────
// Менеджер подключает свой чат по одноразовой ссылке mgr_<token> (POST /manager_invite).
// Привязка хранится в manager_bot_links по user_id — каждый аккаунт видит только свои уборки.

async function managerLinksOf(to: Recipient): Promise<string[]> {
  const { data } = await svc().from("manager_bot_links")
    .select("user_id").eq("bot", "maid").eq("channel", to.channel).eq("chat_id", to.chatId);
  return [...new Set<string>((data || []).map((r: any) => String(r.user_id)))];
}

function sendToManager(to: Recipient, html: string) {
  return sendMessage(to, html, { botProfile: MAID_PROFILE });
}

async function handleManagerStart(to: Recipient, token: string) {
  const sb = svc();
  const { data: inv } = await sb.from("manager_bot_link_tokens")
    .select("token, user_id, expires_at").eq("token", token).eq("bot", "maid").maybeSingle();
  if (!inv || Date.parse(inv.expires_at) < Date.now()) {
    await sendToManager(to, "Ссылка для подключения недействительна или устарела. Создайте новую в приложении: Настройки → Уведомления.");
    return;
  }
  const { error } = await sb.from("manager_bot_links").upsert(
    { user_id: inv.user_id, bot: "maid", channel: to.channel, chat_id: to.chatId },
    { onConflict: "user_id,bot,channel,chat_id", ignoreDuplicates: true },
  );
  if (error) {
    console.error("[maid-bot] manager link:", error.message);
    await sendToManager(to, "Не получилось подключить чат. Попробуйте ещё раз чуть позже.");
    return;
  }
  await sb.from("manager_bot_link_tokens").delete().eq("token", token);
  await sendToManager(to,
    "✅ <b>Чат подключён к уведомлениям по уборкам</b>\n\n" +
    "Сюда сразу приходят: отказы горничных, ответы на перенос уборки, уборки без горничной, " +
    "сообщения горничных, заявки на расходники и проблемы с бельём.\n\n" +
    "Каждый день в 17:00 — сводка: выполненные уборки, проблемы со статусом, план на завтра.\n" +
    "Сводку можно запросить в любой момент командой /digest.");
}

async function handleManagerText(to: Recipient, userIds: string[], text: string) {
  if (/^\/?(digest|сводка)$/i.test(text.trim())) {
    let n = 0;
    for (const u of userIds) n += await runMaidDigest(svc(), { force: true, userId: u });
    if (!n) await sendToManager(to, "Пока сообщать нечего: за сегодня нет событий по уборкам.");
    return;
  }
  await sendToManager(to, `Это служебный чат уведомлений по уборкам. Ответить горничной можно в приложении: <a href="${APP_URL}">открыть приложение</a>.\nСводка по уборкам — команда /digest.`);
}

// ─── Единый обработчик входящих ──────────────────────────────────────

async function handleEvent(ev: InboundEvent) {
  const to: Recipient = { channel: ev.channel, chatId: ev.chatId };

  if (ev.kind === "callback") {
    if (ev.callbackId) await answerCallback(ev.channel, ev.callbackId, "", MAID_PROFILE);
    const data = ev.callbackData || "";

    if (data.startsWith("maid_") || data.startsWith("linen_")) {
      const maid = await findMaidByRcpt(to);
      if (maid) {
        const handled = data.startsWith("linen_")
          ? await handleLinenCallback(maid, to, data)
          : await handleMaidCallback(maid, to, data, ev.messageId ?? null);
        if (handled) return;
      }
    }
    return;
  }

  if (ev.kind === "start") {
    const arg = (ev.startPayload || "").trim();
    if (arg.startsWith("mgr_")) { await handleManagerStart(to, arg.slice(4)); return; }
    // Поддерживаем и старый формат (maid_<token>), и просто <token>: бот у нас только для горничных.
    const token = arg.startsWith("maid_") ? arg.slice(5) : arg;
    if (token) await handleMaidStart(to, token, ev.from);
    else await sendMaid(to, "Ссылка-приглашение недействительна. Попросите менеджера прислать новую.");
    return;
  }

  const text = ev.text || "";

  const maid = await findMaidByRcpt(to);
  if (maid) {
    if (text.trim() || ev.photoUrl) {
      await handleMaidFreeText(maid, to, text, ev.messageId ?? null, ev.photoUrl ?? undefined);
    }
    return;
  }

  // Чат менеджера, подключённый к уведомлениям.
  const mgrUsers = await managerLinksOf(to);
  if (mgrUsers.length) {
    await handleManagerText(to, mgrUsers, text);
    return;
  }

  // Незнакомый чат — команда /id и подсказка.
  if (/^\/?id$/i.test(text.trim())) {
    await sendMaid(to, `Ваш chat_id: <code>${to.chatId}</code>`);
    return;
  }

  await sendMaid(to, "Здравствуйте. Это бот горничных Green Yard.\nЧтобы начать — перейдите по ссылке-приглашению, которую пришлёт менеджер.");
}

// ─── Вебхуки ─────────────────────────────────────────────────────────

async function endpointTelegramWebhook(req: Request): Promise<Response> {
  if (TG_SECRET) {
    const got = req.headers.get("x-telegram-bot-api-secret-token");
    if (got !== await tgWebhookToken()) return json({ ok: false, error: "bad_secret" }, 401);
  }
  let update: any = null;
  try { update = await req.json(); }
  catch { return json({ ok: false, error: "bad_json" }, 400); }
  try {
    const ev = await parseTelegramUpdate(update, MAID_PROFILE);
    if (ev) await handleEvent(ev);
  } catch (e) { console.error("[maid-bot] telegram handleEvent error:", e); }
  return json({ ok: true });
}

async function endpointMaxWebhook(req: Request, url: URL): Promise<Response> {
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
  } catch (e) { console.error("[maid-bot] max handleEvent error:", e); }
  return json({ ok: true });
}

// ─── Endpoint'ы для приложения ────────────────────────────────────────

/** Сообщение от менеджера горничной — идёт через бот горничных. */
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

  const res = await sendMaid(to, text);
  if (!res.ok) {
    console.error("[maid-bot] endpointSendMaid ошибка отправки:", res.error);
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
 * Тело: { maid_id, channel }. Ссылка ведёт на бот ГОРНИЧНЫХ (профиль "maid").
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

  let token: string = maid.invite_token ?? "";
  if (!token) {
    token = crypto.randomUUID().replace(/-/g, "").slice(0, 24);
    await sb.from("maids").update({ invite_token: token, updated_at: new Date().toISOString() }).eq("id", maid.id);
  }

  // Без префикса maid_ — этот бот только для горничных.
  const link = inviteLink(channel, token, MAID_PROFILE);
  if (!link) return json({ ok: false, error: "channel_not_configured", channel }, 409);
  return json({ ok: true, channel, link });
}

/**
 * Одноразовая ссылка, чтобы менеджер подключил свой чат к боту горничных.
 * Тело: { channel }. Ссылка действует 24 часа.
 */
async function endpointManagerInvite(req: Request): Promise<Response> {
  const userId = await getUserIdFromJwt(req);
  if (!userId) return json({ ok: false, error: "unauthorized" }, 401);
  let body: any = null;
  try { body = await req.json(); } catch { body = {}; }
  const channel = isChannel(body?.channel) ? body.channel : "telegram";
  if (!channelEnabled(channel, MAID_PROFILE)) return json({ ok: false, error: "channel_not_configured", channel }, 409);
  const token = crypto.randomUUID().replace(/-/g, "").slice(0, 24);
  const sb = svc();
  // Старые неиспользованные ссылки этого аккаунта больше не нужны.
  await sb.from("manager_bot_link_tokens").delete().eq("user_id", userId).lt("expires_at", new Date().toISOString());
  const { error } = await sb.from("manager_bot_link_tokens").insert({
    token, user_id: userId, bot: "maid", expires_at: new Date(Date.now() + 24 * 3600_000).toISOString(),
  });
  if (error) return json({ ok: false, error: error.message }, 500);
  const link = inviteLink(channel, `mgr_${token}`, MAID_PROFILE);
  if (!link) return json({ ok: false, error: "channel_not_configured", channel }, 409);
  return json({ ok: true, channel, link });
}

/** Регистрирует вебхук Telegram у бота горничных. */
async function endpointSetupWebhook(req: Request): Promise<Response> {
  const userId = await getUserIdFromJwt(req);
  if (!userId) return json({ ok: false, error: "unauthorized" }, 401);
  const token = Deno.env.get("MAID_TELEGRAM_BOT_TOKEN") ?? "";
  if (!token)     return json({ ok: false, error: "no_bot_token" }, 500);
  if (!TG_SECRET) return json({ ok: false, error: "no_webhook_secret" }, 500);
  const hookUrl = `${SUPABASE_URL}/functions/v1/maid-bot`;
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
    let info: any = null;
    try {
      const ir = await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`);
      const ij = await ir.json();
      if (ij?.ok) info = {
        url_set: Boolean(ij.result?.url),
        pending: ij.result?.pending_update_count ?? null,
        last_error: ij.result?.last_error_message ?? null,
      };
    } catch { /* не критично */ }
    return json({ ok: Boolean(data?.ok), webhook_url: hookUrl, description: data?.description ?? null, info });
  } catch (e) {
    console.error("[maid-bot] setup_webhook error:", e);
    return json({ ok: false, error: "telegram_request_failed" }, 502);
  }
}

// ─── Роутинг ─────────────────────────────────────────────────────────

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/maid-bot/, "") || "/";
  try {
    if (req.method === "POST" && (path === "/" || path === ""))    return await endpointTelegramWebhook(req);
    if (req.method === "POST" && path === "/max")                  return await endpointMaxWebhook(req, url);
    // Просмотр фото/видео из Telegram без токена бота в ссылке.
    if (req.method === "GET"  && path === "/tg_file")              return await handleTgFileProxy(url);

    if (req.method === "POST" && path === "/send_maid")            return await endpointSendMaid(req);
    if (req.method === "POST" && path === "/maid_invite")          return await endpointMaidInvite(req);
    if (req.method === "POST" && path === "/manager_invite")       return await endpointManagerInvite(req);
    if (req.method === "POST" && path === "/setup_webhook")        return await endpointSetupWebhook(req);

    if (req.method === "GET" && (path === "/" || path === "")) {
      return json({
        ok: true,
        service: "green-yard-maid-bot",
        version: 1,
        enabled_channels: enabledChannels(MAID_PROFILE),
        endpoints: [
          "POST /", "POST /max",
          "POST /send_maid", "POST /maid_invite", "POST /setup_webhook",
        ],
      });
    }
    return json({ ok: false, error: "not_found", path }, 404);
  } catch (e) {
    console.error("[maid-bot] router error:", e);
    return json({ ok: false, error: "Internal server error" }, 500);
  }
});
