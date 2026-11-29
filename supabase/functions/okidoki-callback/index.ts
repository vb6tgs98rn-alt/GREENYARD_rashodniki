/*!
 * Green Yard / Расходники — проприетарное ПО.
 * Copyright (c) 2026 Гусейнов Давид. Все права защищены.
 *
 * Копирование, распространение, переработка и обратная разработка
 * (reverse engineering) запрещены без письменного разрешения правообладателя.
 * Условия: см. файл LICENSE. Нарушение влечёт ответственность по ст. 1252,
 * 1301 ГК РФ.
 */
// okidoki-callback — приёмник webhook'ов от Okidoki о смене статуса договора.
// external_id = booking_id в rc_bookings. Обновляет статус и уведомляет менеджера
// в том мессенджере, который он выбрал в настройках.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { bookingHead, card, checkStayDone, notifyGuestBot } from "../_shared/mgr_notify.ts";
import { stayText } from "../_shared/stay.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const supa = createClient(SUPABASE_URL, SERVICE_ROLE);

const RUS_STATUS_BY_INTERNAL: Record<number, string> = {
  0: "Черновик",
  1: "Выставлен",
  2: "Подписан",
  3: "Отклонён",
  4: "Ожидает проверки",
  5: "Аннулирован",
};

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  let body: any = {};
  try { body = await req.json(); } catch {}
  const external_id = String(body.external_id || "");
  const status_name = body?.status?.name ?? RUS_STATUS_BY_INTERNAL[body?.status?.internal_id] ?? "";
  const status_internal = body?.status?.internal_id ?? null;
  const okidoki_id = String(body?._id || "");

  console.log(`[okidoki-callback] external_id=${external_id} status=${status_name} (${status_internal}) oki_id=${okidoki_id}`);

  if (!external_id) return new Response(JSON.stringify({ ok: false, error: "no external_id" }), { status: 400 });

  // Ищем бронь
  const { data: bk } = await supa
    .from("rc_bookings")
    .select("user_id, booking_id, apartment_title, client_fio, okidoki_link, begin_date, end_date")
    .eq("booking_id", Number(external_id))
    .maybeSingle();

  if (!bk) {
    console.warn(`[okidoki-callback] booking ${external_id} not found`);
    return new Response(JSON.stringify({ ok: true, note: "booking not found (ignored)" }), { status: 200 });
  }

  const patch: Record<string, unknown> = {
    contract_status: status_name,
    contract_status_internal: status_internal,
    contract_updated_at: new Date().toISOString(),
  };
  if (okidoki_id) patch.okidoki_contract_id = okidoki_id;
  if (status_internal === 2) patch.contract_signed_at = new Date().toISOString();

  await supa.from("rc_bookings").update(patch).eq("booking_id", bk.booking_id).eq("user_id", bk.user_id);

  // Менеджеру (гостевой бот, все получатели):
  //  • подписан — промежуточное событие, итог «всё оплачено и подписано» (или частичный в 14:00);
  //  • отклонён / аннулирован — сразу, это требует действий;
  //  • выставлен / ожидает проверки — молчим.
  if (status_internal === 2) {
    await checkStayDone(supa, bk.user_id, bk.booking_id, "event");
  } else if (status_internal === 3 || status_internal === 5) {
    const head = await bookingHead(supa, bk.user_id, bk.booking_id, bk.client_fio);
    await notifyGuestBot(supa, bk.user_id, card("⚠️", `Договор ${String(status_name || "").toLowerCase() || "отклонён"}`, head, [
      "Свяжитесь с гостем и при необходимости отправьте договор заново.",
      bk.okidoki_link ? `<a href="${bk.okidoki_link}">Открыть договор</a>` : null,
    ]), { key: `contract_st:${bk.booking_id}:${status_internal}:${okidoki_id || ""}` });
  }

  return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
});
