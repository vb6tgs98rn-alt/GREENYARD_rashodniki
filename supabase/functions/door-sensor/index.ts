/*!
 * Green Yard / Расходники — проприетарное ПО.
 * Copyright (c) 2026 Гусейнов Давид. Все права защищены.
 */
// door-sensor — датчик двери (ESP32 + Xiaomi MCCGQ02HL), 01.12.2026.
//
// Маршруты (verify_jwt = false, проверка внутри):
//   POST /ingest          — ESP32: события и сигнал «на связи». Заголовок x-device-token.
//   POST /device_create   — приложение (JWT): {apartment_id, name?} → {device, token} (токен показывается один раз).
//   POST /device_rotate   — приложение (JWT): {device_id} → новый токен, старый перестаёт работать.
//   POST /device_revoke   — приложение (JWT): {device_id} → устройство отключено, токен удалён.
//   POST /check           — приложение (JWT): {device_id} → разрешён ли доступ прямо сейчас.
//   POST /tick            — pg_cron каждые 5 мин (x-cron-secret): потеря связи, завершение серий.
//
// Антиспам: первое подозрительное открытие — сразу; дальше серия. Пока открытия идут
// с промежутком меньше часа, не чаще одного сообщения в час («ещё N открытий»);
// через час тишины — итог серии, если были неотправленные открытия.
// Потеря связи: 15 мин без сигнала → одно сообщение; повтор не чаще раза в час;
// после восстановления — «связь восстановлена», если о потере сообщали.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { htmlEscape } from "../_shared/channels.ts";
import { notifyGuestBot } from "../_shared/mgr_notify.ts";
import { checkAccess, fmtLocal, loadApartment, tzLabel, type DeviceRow } from "../_shared/door_access.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";

const SERIES_MS = 60 * 60_000;      // окно серии и минимальный интервал между сообщениями серии
const OFFLINE_MS = 15 * 60_000;     // нет сигнала дольше — «нет связи»
const LINK_REPEAT_MS = 60 * 60_000; // сообщения о связи — не чаще раза в час
const LATE_MS = 5 * 60_000;         // событие получено позже — помечаем «с опозданием»
const MAX_AGE_MS = 7 * 24 * 3600_000;
const COUNTER_DUP_MS = 10 * 60_000; // тот же счётчик пакета датчика в пределах 10 мин — повтор
const KINDS = new Set(["open", "closed", "left_open", "reset"]);

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

function svc(): any {
  return createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false, autoRefreshToken: false } });
}

async function sha256hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function newToken(): string {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return "ds_" + btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function userIdFromJwt(req: Request): Promise<string | null> {
  const auth = req.headers.get("authorization") || "";
  if (!auth.toLowerCase().startsWith("bearer ")) return null;
  try {
    const c = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: auth } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await c.auth.getUser();
    return error || !data?.user ? null : data.user.id;
  } catch { return null; }
}

async function readJson(req: Request, max = 16_384): Promise<any> {
  const text = await req.text();
  if (text.length > max) throw new Error("too_large");
  return text ? JSON.parse(text) : {};
}

// ─── Тексты уведомлений ──────────────────────────────────────────────

function head(apt: string, dev: any): string {
  const name = dev.name && dev.name !== "Входная дверь" ? ` · ${htmlEscape(dev.name)}` : "";
  return `🏠 ${htmlEscape(apt)}${name}`;
}

function when(ms: number, tz: string): string {
  return `🕒 ${fmtLocal(ms, tz)} (${tzLabel(tz)})`;
}

// ─── Загрузка устройства ─────────────────────────────────────────────

const DEV_COLS = "id, user_id, apartment_id, name, control_enabled, schedule_mode, tz, revoked_at, link_state, " +
  "last_seen_at, offline_since, offline_notified, link_notified_at, last_state, last_state_at, " +
  "alarm_started_at, alarm_last_open_at, alarm_count, alarm_reported, alarm_last_sent_at";

async function aptName(sb: any, dev: any): Promise<string> {
  try { return (await loadApartment(sb, dev.user_id, dev.apartment_id))?.name || "Квартира"; }
  catch { return "Квартира"; }
}

// ─── /ingest ─────────────────────────────────────────────────────────

type InEvent = { uid: string; kind: string; counter: number | null; age_ms: number };

function validateIngest(body: any): { ok: true; events: InEvent[]; meta: any } | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "bad_body" };
  const raw = Array.isArray(body.events) ? body.events : [];
  if (raw.length > 20) return { ok: false, error: "too_many_events" };
  const events: InEvent[] = [];
  for (const e of raw) {
    const uid = String(e?.uid ?? "");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(uid)) return { ok: false, error: "bad_uid" };
    const kind = String(e?.kind ?? "");
    if (!KINDS.has(kind)) return { ok: false, error: "bad_kind" };
    const age = Number(e?.age_ms ?? 0);
    if (!Number.isFinite(age) || age < 0 || age > MAX_AGE_MS) return { ok: false, error: "bad_age" };
    let counter: number | null = null;
    if (e?.counter != null) {
      counter = Number(e.counter);
      if (!Number.isInteger(counter) || counter < 0 || counter > 0xFFFFFFFF) return { ok: false, error: "bad_counter" };
    }
    events.push({ uid, kind, counter, age_ms: Math.round(age) });
  }
  const num = (v: any, lo: number, hi: number) => {
    const n = Number(v);
    return v == null || !Number.isFinite(n) ? null : Math.max(lo, Math.min(hi, Math.round(n)));
  };
  const meta = {
    boot: typeof body.boot === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(body.boot) ? body.boot : null,
    fw: typeof body.fw === "string" ? body.fw.slice(0, 32) : null,
    rssi: num(body.rssi, -127, 0),
    battery: num(body.battery, 0, 100),
    sensor_age_ms: num(body.sensor_age_ms, 0, MAX_AGE_MS),
  };
  return { ok: true, events, meta };
}

async function endpointIngest(req: Request): Promise<Response> {
  const token = req.headers.get("x-device-token") || "";
  if (!/^ds_[A-Za-z0-9_-]{20,80}$/.test(token)) return json({ ok: false, error: "unauthorized" }, 401);
  let body: any;
  try { body = await readJson(req); } catch { return json({ ok: false, error: "bad_json" }, 400); }
  const v = validateIngest(body);
  if (!v.ok) return json({ ok: false, error: v.error }, 400);

  const sb = svc();
  const hash = await sha256hex(token);
  const { data: sec } = await sb.from("door_device_secrets").select("device_id").eq("token_hash", hash).maybeSingle();
  if (!sec) return json({ ok: false, error: "unauthorized" }, 401);
  const { data: dev0 } = await sb.from("door_devices").select(DEV_COLS).eq("id", sec.device_id).maybeSingle();
  if (!dev0 || dev0.revoked_at) return json({ ok: false, error: "unauthorized" }, 401);
  let dev: any = dev0;

  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  let apt: string | null = null;
  const getApt = async () => apt ??= await aptName(sb, dev);

  // Связь с ESP32.
  const patch: any = { last_seen_at: nowIso, updated_at: nowIso, link_state: "online" };
  if (v.meta.fw) patch.fw = v.meta.fw;
  if (v.meta.rssi != null) patch.rssi = v.meta.rssi;
  if (v.meta.battery != null) patch.battery = v.meta.battery;
  if (v.meta.boot) patch.boot_id = v.meta.boot;
  if (v.meta.sensor_age_ms != null) patch.last_sensor_at = new Date(now - v.meta.sensor_age_ms).toISOString();
  const wasOffline = dev.link_state === "offline";
  if (wasOffline) { patch.offline_since = null; patch.offline_notified = false; }
  await sb.from("door_devices").update(patch).eq("id", dev.id);

  if (wasOffline) {
    const since = dev.offline_since ? Date.parse(dev.offline_since) : (dev.last_seen_at ? Date.parse(dev.last_seen_at) : now);
    await logInfo(sb, dev, "link_restored", now, `Не было связи ${fmtLocal(since, dev.tz)}–${fmtLocal(now, dev.tz, false)}`,
      dev.offline_notified ? await sendLink(sb, dev, await getApt(), false, since, now) : "none");
  }

  // События — по времени события.
  const accepted: string[] = [];
  const dup: string[] = [];
  const items = v.events.map((e) => ({ ...e, at: now - e.age_ms })).sort((a, b) => a.at - b.at);
  for (const e of items) {
    // Повтор того же пакета датчика (например, после перезагрузки ESP32).
    if (e.counter != null) {
      const { data: same } = await sb.from("door_events").select("id")
        .eq("device_id", dev.id).eq("kind", e.kind).eq("sensor_counter", e.counter)
        .gte("event_at", new Date(e.at - COUNTER_DUP_MS).toISOString())
        .lte("event_at", new Date(e.at + COUNTER_DUP_MS).toISOString())
        .limit(1);
      if (same && same.length) { dup.push(e.uid); continue; }
    }
    const atIso = new Date(e.at).toISOString();
    const late = e.age_ms > LATE_MS;
    const { data: ins, error: insErr } = await sb.from("door_events")
      .upsert({
        user_id: dev.user_id, device_id: dev.id, uid: e.uid, kind: e.kind, sensor_counter: e.counter,
        event_at: atIso, received_at: nowIso, late, verdict: "info",
      }, { onConflict: "device_id,uid", ignoreDuplicates: true })
      .select("id");
    if (insErr) { console.error("[door] insert:", insErr.message); return json({ ok: false, error: "db" }, 500); }
    if (!ins || !ins.length) { dup.push(e.uid); continue; }
    const rowId = ins[0].id;
    accepted.push(e.uid);

    // Последнее состояние двери (поздние события не перетирают более свежее).
    if (e.kind !== "reset" && (!dev.last_state_at || e.at >= Date.parse(dev.last_state_at))) {
      await sb.from("door_devices").update({ last_state: e.kind, last_state_at: atIso }).eq("id", dev.id);
      dev = { ...dev, last_state: e.kind, last_state_at: atIso };
    }

    if (e.kind !== "open" && e.kind !== "left_open") continue;

    if (!dev.control_enabled) {
      await sb.from("door_events").update({ verdict: "control_off", basis: "Контроль выключен" }).eq("id", rowId);
      continue;
    }
    const acc = await checkAccess(sb, dev as DeviceRow, e.at);
    let notify = "none";
    if (acc.verdict === "suspicious") {
      const r = await onSuspicious(sb, dev, await getApt(), e, acc.basis, late);
      notify = r.status;
      dev = r.dev;
    } else if (acc.verdict === "unavailable" && e.kind === "open") {
      notify = await onUnavailable(sb, dev, await getApt(), e.at, acc.basis);
    }
    await sb.from("door_events").update({ verdict: acc.verdict, basis: acc.basis, notify_status: notify }).eq("id", rowId);
  }

  return json({ ok: true, accepted, dup });
}

/** Подозрительное открытие: старт серии (сразу) или учёт в серии (не чаще раза в час). */
async function onSuspicious(sb: any, dev: any, apt: string, e: { uid: string; kind: string; at: number }, basis: string, late: boolean):
  Promise<{ status: string; dev: any }> {
  const tz = dev.tz;
  const atIso = new Date(e.at).toISOString();
  const isOpen = e.kind === "open";

  // Атомарно начинаем серию, если активной нет (последнее открытие серии раньше чем час назад).
  const cutoff = new Date(e.at - SERIES_MS).toISOString();
  const { data: started } = await sb.from("door_devices")
    .update({
      alarm_started_at: atIso, alarm_last_open_at: atIso, alarm_count: 1, alarm_reported: 1,
      alarm_last_sent_at: new Date().toISOString(),
    })
    .eq("id", dev.id)
    .or(`alarm_last_open_at.is.null,alarm_last_open_at.lt."${cutoff}"`)
    .select(DEV_COLS);
  if (started && started.length) {
    const lines = [
      `🚨 <b>Возможно несанкционированное проникновение</b>`,
      head(apt, dev),
      when(e.at, tz),
      isOpen ? `Дверь открыта.` : `Дверь открыта и не закрыта.`,
      `Причина: ${htmlEscape(basis)}`,
    ];
    if (late) lines.push(`⚠️ Получено с опозданием на ${Math.round((Date.now() - e.at) / 60_000)} мин (не было связи).`);
    lines.push(`Повторные открытия в течение часа придут одной сводкой.`);
    const sent = await notifyGuestBot(sb, dev.user_id, lines.join("\n"), { key: `door_alarm:${dev.id}:${e.uid}` });
    return { status: sent > 0 ? "sent" : "failed", dev: started[0] };
  }

  // Серия уже идёт.
  if (!isOpen) return { status: "series", dev };
  const { data: cur } = await sb.from("door_devices").select(DEV_COLS).eq("id", dev.id).maybeSingle();
  const d = cur || dev;
  const count = (d.alarm_count || 0) + 1;
  const lastOpen = Math.max(e.at, d.alarm_last_open_at ? Date.parse(d.alarm_last_open_at) : 0);
  const upd: any = { alarm_count: count, alarm_last_open_at: new Date(lastOpen).toISOString() };
  const lastSent = d.alarm_last_sent_at ? Date.parse(d.alarm_last_sent_at) : 0;
  let status = "series";
  if (Date.now() - lastSent >= SERIES_MS) {
    const extra = count - (d.alarm_reported || 0);
    const html = [
      `🚨 <b>Повторные открытия без разрешения</b>`,
      head(apt, d),
      `Серия с ${fmtLocal(Date.parse(d.alarm_started_at), tz)} (${tzLabel(tz)}): ещё ${extra} откр., последнее в ${fmtLocal(lastOpen, tz, false)}.`,
      `Причина: ${htmlEscape(basis)}`,
      `Возможно несанкционированное проникновение.`,
    ].join("\n");
    const sent = await notifyGuestBot(sb, dev.user_id, html, { key: `door_series:${dev.id}:${e.uid}` });
    if (sent > 0) { upd.alarm_reported = count; upd.alarm_last_sent_at = new Date().toISOString(); status = "sent"; }
    else status = "failed";
  }
  await sb.from("door_devices").update(upd).eq("id", dev.id);
  return { status, dev: { ...d, ...upd } };
}

/** Расписание недоступно — отдельное сообщение, не чаще раза в 6 часов на устройство. */
async function onUnavailable(sb: any, dev: any, apt: string, at: number, basis: string): Promise<string> {
  const bucket = Math.floor(at / (6 * 3600_000));
  const html = [
    `⚠️ <b>Открытие двери: не удалось проверить расписание</b>`,
    head(apt, dev),
    when(at, dev.tz),
    `Причина: ${htmlEscape(basis)}`,
    `Это не подтверждает ни проникновение, ни разрешённый доступ. Повторы — не чаще раза в 6 ч.`,
  ].join("\n");
  const sent = await notifyGuestBot(sb, dev.user_id, html, { key: `door_unavail:${dev.id}:${bucket}` });
  return sent > 0 ? "sent" : "limited";
}

async function sendLink(sb: any, dev: any, apt: string, lost: boolean, since: number, now: number): Promise<string> {
  const tz = dev.tz;
  const html = lost
    ? [
      `📡 <b>Нет связи с датчиком двери</b>`,
      head(apt, dev),
      `ESP32 не выходит на связь с ${fmtLocal(since, tz)} (${tzLabel(tz)}).`,
      `Пока связи нет, тревоги не приходят. Это не признак ни проникновения, ни безопасности.`,
    ].join("\n")
    : [
      `📡 <b>Связь с датчиком двери восстановлена</b>`,
      head(apt, dev),
      `Не было связи ${fmtLocal(since, tz)}–${fmtLocal(now, tz, false)} (${tzLabel(tz)}).`,
      `События, сохранённые ESP32 за это время, проверены отдельно.`,
    ].join("\n");
  const sent = await notifyGuestBot(sb, dev.user_id, html, { key: `door_link:${dev.id}:${lost ? "lost" : "back"}:${since}` });
  return sent > 0 ? "sent" : "failed";
}

async function logInfo(sb: any, dev: any, kind: string, at: number, basis: string, notify: string) {
  await sb.from("door_events").insert({
    user_id: dev.user_id, device_id: dev.id, uid: `${kind}-${at}`, kind,
    event_at: new Date(at).toISOString(), verdict: "info", basis, notify_status: notify,
  });
}

// ─── /tick ───────────────────────────────────────────────────────────

async function endpointTick(req: Request): Promise<Response> {
  const sb = svc();
  const got = req.headers.get("x-cron-secret") || "";
  const { data: cfg } = await sb.from("cron_config").select("secret").eq("key", "door_tick").maybeSingle();
  if (!cfg?.secret || got !== cfg.secret) return json({ ok: false, error: "unauthorized" }, 401);

  const now = Date.now();
  const out = { offline: 0, link_msgs: 0, series_closed: 0, series_msgs: 0 };
  const { data: devs } = await sb.from("door_devices").select(DEV_COLS).is("revoked_at", null);
  for (const dev of devs || []) {
    // Потеря связи.
    if (dev.link_state === "online" && dev.last_seen_at && now - Date.parse(dev.last_seen_at) > OFFLINE_MS) {
      const since = Date.parse(dev.last_seen_at);
      const canNotify = !dev.link_notified_at || now - Date.parse(dev.link_notified_at) >= LINK_REPEAT_MS;
      const { data: flipped } = await sb.from("door_devices")
        .update({ link_state: "offline", offline_since: dev.last_seen_at, offline_notified: canNotify,
          ...(canNotify ? { link_notified_at: new Date(now).toISOString() } : {}) })
        .eq("id", dev.id).eq("link_state", "online").select("id");
      if (flipped && flipped.length) {
        out.offline++;
        let st = "limited";
        if (canNotify) { st = await sendLink(sb, dev, await aptName(sb, dev), true, since, now); out.link_msgs++; }
        await logInfo(sb, dev, "link_lost", since, "ESP32 не выходит на связь", st);
      }
    }
    // Завершение серии тревог после часа тишины.
    if (dev.alarm_started_at && dev.alarm_last_open_at && now - Date.parse(dev.alarm_last_open_at) >= SERIES_MS) {
      const { data: closed } = await sb.from("door_devices")
        .update({ alarm_started_at: null, alarm_last_open_at: null, alarm_count: 0, alarm_reported: 0 })
        .eq("id", dev.id).eq("alarm_started_at", dev.alarm_started_at).select("id");
      if (closed && closed.length) {
        out.series_closed++;
        if ((dev.alarm_count || 0) > (dev.alarm_reported || 0)) {
          const tz = dev.tz;
          const html = [
            `🚨 <b>Серия открытий без разрешения завершена</b>`,
            head(await aptName(sb, dev), dev),
            `Всего ${dev.alarm_count} откр.: ${fmtLocal(Date.parse(dev.alarm_started_at), tz)}–${fmtLocal(Date.parse(dev.alarm_last_open_at), tz, false)} (${tzLabel(tz)}).`,
            `Не отправлялись по отдельности: ${dev.alarm_count - dev.alarm_reported}. Час новых открытий не было.`,
          ].join("\n");
          await notifyGuestBot(sb, dev.user_id, html, { key: `door_series_end:${dev.id}:${dev.alarm_started_at}` });
          out.series_msgs++;
        }
      }
    }
  }
  return json({ ok: true, ...out });
}

// ─── Действия владельца (JWT) ────────────────────────────────────────

async function ownDevice(sb: any, userId: string, deviceId: unknown): Promise<any | null> {
  if (typeof deviceId !== "string" || !/^[0-9a-f-]{36}$/i.test(deviceId)) return null;
  const { data } = await sb.from("door_devices").select(DEV_COLS).eq("id", deviceId).eq("user_id", userId).maybeSingle();
  return data && !data.revoked_at ? data : null;
}

async function storeToken(sb: any, deviceId: string): Promise<string> {
  const token = newToken();
  const hash = await sha256hex(token);
  const { error } = await sb.from("door_device_secrets")
    .upsert({ device_id: deviceId, token_hash: hash, created_at: new Date().toISOString() }, { onConflict: "device_id" });
  if (error) throw new Error(error.message);
  return token;
}

async function endpointOwner(req: Request, action: string): Promise<Response> {
  const userId = await userIdFromJwt(req);
  if (!userId) return json({ ok: false, error: "unauthorized" }, 401);
  let body: any;
  try { body = await readJson(req, 4096); } catch { return json({ ok: false, error: "bad_json" }, 400); }
  const sb = svc();

  if (action === "device_create") {
    const aptId = typeof body.apartment_id === "string" ? body.apartment_id.trim() : "";
    if (!aptId || aptId.length > 100) return json({ ok: false, error: "bad_apartment" }, 400);
    const apt = await loadApartment(sb, userId, aptId).catch(() => null);
    if (!apt) return json({ ok: false, error: "apartment_not_found" }, 404);
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 60) : "Входная дверь";
    const { data: dev, error } = await sb.from("door_devices")
      .insert({ user_id: userId, apartment_id: aptId, name, schedule_mode: apt.realtyId ? "rc" : "manual" })
      .select("id").single();
    if (error) return json({ ok: false, error: error.code === "23505" ? "already_exists" : "db" }, error.code === "23505" ? 409 : 500);
    const token = await storeToken(sb, dev.id);
    return json({ ok: true, device_id: dev.id, token });
  }

  const dev = await ownDevice(sb, userId, body.device_id);
  if (!dev) return json({ ok: false, error: "not_found" }, 404);

  if (action === "device_rotate") {
    const token = await storeToken(sb, dev.id);
    return json({ ok: true, device_id: dev.id, token });
  }
  if (action === "device_revoke") {
    await sb.from("door_device_secrets").delete().eq("device_id", dev.id);
    await sb.from("door_devices").update({ revoked_at: new Date().toISOString(), link_state: "never" }).eq("id", dev.id);
    return json({ ok: true });
  }
  if (action === "check") {
    if (!dev.control_enabled) return json({ ok: true, verdict: "control_off", basis: "Контроль выключен" });
    const r = await checkAccess(sb, dev as DeviceRow, Date.now());
    return json({ ok: true, ...r });
  }
  return json({ ok: false, error: "not_found" }, 404);
}

// ─── Роутер ──────────────────────────────────────────────────────────

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const path = new URL(req.url).pathname.replace(/^.*\/door-sensor/, "") || "/";
  try {
    if (req.method !== "POST") return json({ ok: false, error: "method" }, 405);
    if (path === "/ingest") return await endpointIngest(req);
    if (path === "/tick") return await endpointTick(req);
    if (["/device_create", "/device_rotate", "/device_revoke", "/check"].includes(path)) {
      return await endpointOwner(req, path.slice(1));
    }
    return json({ ok: false, error: "not_found" }, 404);
  } catch (e) {
    console.error("[door] fatal:", (e as any)?.message || e);
    return json({ ok: false, error: "internal" }, 500);
  }
});
