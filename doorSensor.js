/*!
 * Green Yard / Расходники — проприетарное ПО.
 * Copyright (c) 2026 Гусейнов Давид. Все права защищены.
 */
/**
 * doorSensor.js — раздел «Датчик двери» в квартире (01.12.2026).
 *
 * Показывает: контроль вкл./выкл., временные разрешения, последнее состояние двери,
 * связь с ESP32, журнал за 48 часов. Тревоги проверяет сервер (функция door-sensor);
 * браузер читает только свои строки (RLS) и меняет только настройки и разрешения.
 *
 * Таблицы: door_devices, door_access_grants, door_events.
 * Действия с токеном устройства — только через функцию door-sensor (JWT).
 */
import { supabase, requireUser } from './supabase-client.js';
import { SUPABASE_URL } from './config.js';
import { currentApartment } from './state.js';

const FN_URL = `${SUPABASE_URL}/functions/v1/door-sensor`;
const OFFLINE_MS = 15 * 60_000;

let _token = 0;
let _aptId = '';
let _timer = null;
let _shownToken = null; // {deviceId, token} — показываем один раз, только в памяти

const KIND = {
  open: 'Открыта', closed: 'Закрыта', left_open: 'Не закрыта', reset: 'Сброс датчика',
  link_lost: 'Нет связи', link_restored: 'Связь восстановлена',
};
const VERDICT = {
  allowed: ['Разрешено', 'ok'], suspicious: ['Тревога', 'low'], unavailable: ['Расписание недоступно', 'warn'],
  control_off: ['Контроль выкл.', ''], info: ['', ''],
};
const NOTIFY = { sent: 'отправлено', series: 'в серии', failed: 'ошибка отправки', limited: 'ограничено', none: '—' };

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmt(iso, tz, withDate = true) {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: tz || 'Europe/Moscow', hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
    ...(withDate ? { day: '2-digit', month: '2-digit' } : {}),
  }).format(new Date(iso)).replace(',', '');
}

function ago(iso) {
  if (!iso) return '';
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (m < 1) return 'только что';
  if (m < 60) return `${m} мин назад`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} ч назад` : `${Math.floor(h / 24)} дн назад`;
}

async function callFn(path, body) {
  const { data: { session } } = await supabase.auth.getSession();
  const res = await fetch(`${FN_URL}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token || ''}` },
    body: JSON.stringify(body || {}),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.ok) throw new Error(j.error || `HTTP ${res.status}`);
  return j;
}

async function loadAll(aptId) {
  const { data: devs, error } = await supabase.from('door_devices')
    .select('*').eq('apartment_id', aptId).is('revoked_at', null).limit(1);
  if (error) throw error;
  const dev = devs?.[0] || null;
  if (!dev) return { dev: null, grants: [], events: [], now: null };
  const nowIso = new Date().toISOString();
  const [g, e, c] = await Promise.all([
    supabase.from('door_access_grants').select('*').eq('device_id', dev.id).is('cancelled_at', null)
      .gt('ends_at', nowIso).order('starts_at'),
    supabase.from('door_events').select('*').eq('device_id', dev.id)
      .gte('received_at', new Date(Date.now() - 48 * 3600_000).toISOString())
      .order('event_at', { ascending: false }).limit(300),
    callFn('check', { device_id: dev.id }).catch((err) => ({ verdict: 'unavailable', basis: String(err.message || err) })),
  ]);
  if (g.error) throw g.error;
  if (e.error) throw e.error;
  return { dev, grants: g.data || [], events: e.data || [], now: c };
}

function linkLine(dev) {
  if (dev.link_state === 'never' || !dev.last_seen_at) return ['Ещё не выходил на связь', 'warn'];
  const stale = Date.now() - Date.parse(dev.last_seen_at) > OFFLINE_MS;
  if (dev.link_state === 'offline' || stale) {
    return [`Нет связи с ${fmt(dev.offline_since || dev.last_seen_at, dev.tz)} — тревоги не приходят`, 'low'];
  }
  return [`На связи · сигнал ${ago(dev.last_seen_at)}${dev.rssi != null ? ` · Wi-Fi ${dev.rssi} дБм` : ''}`, 'ok'];
}

function nowLine(c) {
  if (!c) return ['—', ''];
  if (c.verdict === 'allowed') return [`Открытие сейчас разрешено: ${c.basis}`, 'ok'];
  if (c.verdict === 'suspicious') return [`Открытие сейчас вызовет тревогу: ${c.basis}`, 'low'];
  if (c.verdict === 'control_off') return ['Контроль выключен — тревог не будет', ''];
  return [`Не удалось проверить расписание: ${c.basis}`, 'warn'];
}

function tokenBox() {
  if (!_shownToken) return '';
  return `<div class="door-token">
    <strong>Токен устройства — показывается один раз</strong>
    <p class="small">Вставьте его в <code>secrets.h</code> прошивки как <code>DEVICE_TOKEN</code>. Никому не пересылайте; при утечке нажмите «Перевыпустить токен».</p>
    <div class="door-token-row"><input type="text" readonly value="${esc(_shownToken.token)}" id="doorTokenValue" />
    <button class="mini-btn" type="button" data-door="copy-token">Копировать</button>
    <button class="mini-btn" type="button" data-door="hide-token">Скрыть</button></div>
  </div>`;
}

function render(root, st) {
  const { dev, grants, events, now } = st;
  if (!dev) {
    delete root.dataset.deviceId;
    root.innerHTML = `<div class="door-empty">
      <p class="small">Датчик открытия двери (Xiaomi + ESP32) присылает тревогу «Возможно несанкционированное проникновение», если дверь открыли без проживания, уборки или вашего разрешения.</p>
      <button class="btn btn-primary" type="button" data-door="create">Подключить датчик</button>
    </div>${tokenBox()}`;
    return;
  }
  const tz = dev.tz || 'Europe/Moscow';
  const [link, linkCls] = linkLine(dev);
  const [nowTxt, nowCls] = nowLine(now);
  const door = dev.last_state
    ? `${KIND[dev.last_state] || dev.last_state} · ${fmt(dev.last_state_at, tz)}`
    : 'Нет данных';
  const sensor = dev.last_sensor_at
    ? `последний пакет ${ago(dev.last_sensor_at)}${dev.battery != null ? ` · батарея ${dev.battery}%` : ''}`
    : 'пакетов ещё не было';

  const grantRows = grants.length ? grants.map((g) => `<div class="line door-grant">
      <span>${fmt(g.starts_at, tz)} – ${fmt(g.ends_at, tz)}${g.note ? ` · ${esc(g.note)}` : ''}${Date.parse(g.starts_at) <= Date.now() ? ' <span class="badge ok">действует</span>' : ''}</span>
      <button class="mini-btn" type="button" data-door="grant-cancel" data-id="${esc(g.id)}">Отменить</button>
    </div>`).join('') : '<div class="small">Нет действующих разрешений.</div>';

  const evRows = events.length ? events.map((e) => {
    const [vt, vc] = VERDICT[e.verdict] || ['', ''];
    return `<tr>
      <td>${fmt(e.event_at, tz)}${e.late ? ` <span class="small" title="Получено ${esc(fmt(e.received_at, tz))}">(с опозд.)</span>` : ''}</td>
      <td>${esc(KIND[e.kind] || e.kind)}</td>
      <td>${vt ? `<span class="badge ${vc}">${esc(vt)}</span>` : ''}</td>
      <td class="small">${esc(e.basis || '')}</td>
      <td class="small">${esc(NOTIFY[e.notify_status] || e.notify_status)}</td>
    </tr>`;
  }).join('') : '<tr><td colspan="5" class="small">За 48 часов событий нет.</td></tr>';

  root.innerHTML = `
    ${tokenBox()}
    <div class="door-status">
      <label class="door-switch"><input type="checkbox" data-door="toggle" ${dev.control_enabled ? 'checked' : ''} />
        <span><strong>Контроль ${dev.control_enabled ? 'включён' : 'выключен'}</strong>
        <span class="small">${dev.control_enabled ? 'Тревога при открытии без разрешённого доступа' : 'Открытия только записываются в журнал'}</span></span></label>
      <div class="line"><span>Сейчас</span><span class="badge ${nowCls}">${esc(nowTxt)}</span></div>
      <div class="line"><span>Дверь</span><strong>${esc(door)}</strong></div>
      <div class="line"><span>ESP32</span><span class="badge ${linkCls}">${esc(link)}</span></div>
      <div class="line"><span>Датчик</span><span class="small">${esc(sensor)}</span></div>
      <div class="line"><span>Расписание</span>
        <select data-door="mode" class="door-mode">
          <option value="rc" ${dev.schedule_mode === 'rc' ? 'selected' : ''}>Брони, уборки и разрешения</option>
          <option value="manual" ${dev.schedule_mode === 'manual' ? 'selected' : ''}>Только разрешения (квартира без броней)</option>
        </select></div>
    </div>

    <h4 class="door-h">Временное разрешение</h4>
    <div class="door-quick">
      <button class="mini-btn" type="button" data-door="grant" data-h="1">На 1 час</button>
      <button class="mini-btn" type="button" data-door="grant" data-h="3">На 3 часа</button>
      <button class="mini-btn" type="button" data-door="grant" data-h="day">До конца дня</button>
    </div>
    <div class="door-custom">
      <label><span class="small">С</span><input type="datetime-local" id="doorGrantFrom" /></label>
      <label><span class="small">До</span><input type="datetime-local" id="doorGrantTo" /></label>
      <label><span class="small">Комментарий</span><input type="text" id="doorGrantNote" maxlength="60" placeholder="Например, мастер" /></label>
      <button class="mini-btn" type="button" data-door="grant-custom">Добавить</button>
    </div>
    <div class="list">${grantRows}</div>

    <h4 class="door-h">Журнал за 48 часов</h4>
    <div class="door-log"><table><thead><tr><th>Время</th><th>Событие</th><th>Проверка</th><th>Основание</th><th>Уведомление</th></tr></thead>
    <tbody>${evRows}</tbody></table></div>

    <div class="door-actions">
      <button class="mini-btn" type="button" data-door="refresh">Обновить</button>
      <button class="mini-btn" type="button" data-door="rotate">Перевыпустить токен</button>
      <button class="mini-btn door-danger" type="button" data-door="revoke">Отключить датчик</button>
    </div>
    <p class="small door-foot">Время — ${tz === 'Europe/Moscow' ? 'московское' : esc(tz)}. Нет связи или расписание недоступно — это отдельные состояния, а не признак безопасности или проникновения.</p>`;
  root.dataset.deviceId = dev.id;
}

function localInputToIso(v) {
  // datetime-local — в часовом поясе браузера; для тестовой квартиры это МСК.
  return v ? new Date(v).toISOString() : null;
}

async function onClick(e) {
  const btn = e.target.closest('[data-door]');
  const root = document.getElementById('doorSensorRoot');
  if (!btn || !root || !root.contains(btn) || btn.tagName === 'INPUT' || btn.tagName === 'SELECT') return;
  const act = btn.dataset.door;
  const apt = currentApartment();
  const devId = root.dataset.deviceId;
  try {
    btn.disabled = true;
    if (act === 'create') {
      const r = await callFn('device_create', { apartment_id: apt.id });
      _shownToken = { deviceId: r.device_id, token: r.token };
    } else if (act === 'rotate') {
      if (!confirm('Старый токен перестанет работать. Перевыпустить?')) return;
      const r = await callFn('device_rotate', { device_id: devId });
      _shownToken = { deviceId: r.device_id, token: r.token };
    } else if (act === 'revoke') {
      if (!confirm('Отключить датчик? ESP32 больше не сможет отправлять события, журнал перестанет пополняться.')) return;
      await callFn('device_revoke', { device_id: devId });
      _shownToken = null;
    } else if (act === 'copy-token') {
      await navigator.clipboard?.writeText(_shownToken?.token || '');
      btn.textContent = 'Скопировано';
      return;
    } else if (act === 'hide-token') {
      _shownToken = null;
    } else if (act === 'grant' || act === 'grant-custom') {
      const user = await requireUser();
      let from = new Date(), to;
      let note = null;
      if (act === 'grant') {
        if (btn.dataset.h === 'day') { to = new Date(); to.setHours(23, 59, 0, 0); }
        else to = new Date(Date.now() + Number(btn.dataset.h) * 3600_000);
      } else {
        const f = localInputToIso(document.getElementById('doorGrantFrom').value);
        const t = localInputToIso(document.getElementById('doorGrantTo').value);
        if (!t) { alert('Укажите, до какого времени разрешён доступ.'); return; }
        from = f ? new Date(f) : new Date();
        to = new Date(t);
        note = document.getElementById('doorGrantNote').value.trim() || null;
      }
      if (!(to > from)) { alert('Конец разрешения должен быть позже начала.'); return; }
      if (to - from > 14 * 24 * 3600_000) { alert('Разрешение — не дольше 14 дней.'); return; }
      const { error } = await supabase.from('door_access_grants').insert({
        user_id: user.id, device_id: devId, starts_at: from.toISOString(), ends_at: to.toISOString(), note,
      });
      if (error) throw error;
    } else if (act === 'grant-cancel') {
      const { error } = await supabase.from('door_access_grants')
        .update({ cancelled_at: new Date().toISOString() }).eq('id', btn.dataset.id);
      if (error) throw error;
    }
    await renderDoorSection(true);
  } catch (err) {
    console.warn('[doorSensor]', err);
    alert('Не получилось: ' + (err?.message || err));
  } finally {
    btn.disabled = false;
  }
}

async function onChange(e) {
  const el = e.target.closest('[data-door]');
  const root = document.getElementById('doorSensorRoot');
  if (!el || !root || !root.contains(el)) return;
  const devId = root.dataset.deviceId;
  let patch = null;
  if (el.dataset.door === 'toggle') patch = { control_enabled: el.checked };
  if (el.dataset.door === 'mode') patch = { schedule_mode: el.value };
  if (!patch) return;
  const { error } = await supabase.from('door_devices').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', devId);
  if (error) { alert('Не сохранилось: ' + error.message); }
  await renderDoorSection(true);
}

let _bound = false;
function bindOnce() {
  if (_bound) return;
  _bound = true;
  document.addEventListener('click', onClick);
  document.addEventListener('change', onChange);
  _timer = setInterval(() => {
    if (document.visibilityState === 'visible' && document.getElementById('doorSensorRoot')) renderDoorSection(true);
  }, 30_000);
}

let _lastLoad = 0;

/** Вызов из общего render(): не дёргаем сервер чаще раза в 15 с для той же квартиры. */
export function paintDoorSection() {
  const root = document.getElementById('doorSensorRoot');
  const apt = currentApartment();
  if (!root || !apt) return renderDoorSection();
  if (apt.id === _aptId && root.dataset.loaded === '1' && Date.now() - _lastLoad < 15_000) return;
  return renderDoorSection(apt.id === _aptId && root.dataset.loaded === '1');
}

/** Отрисовка раздела для текущей квартиры. quiet — без «Загрузка…». */
export async function renderDoorSection(quiet = false) {
  const root = document.getElementById('doorSensorRoot');
  if (!root) return;
  bindOnce();
  const apt = currentApartment();
  if (!apt) { root.innerHTML = '<div class="empty">Выберите квартиру.</div>'; return; }
  // Пользователь печатает в форме разрешения — не перерисовываем по таймеру.
  if (quiet && root.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
  const my = ++_token;
  if (apt.id !== _aptId) { _aptId = apt.id; if (_shownToken) _shownToken = null; quiet = false; }
  if (!quiet) { root.innerHTML = '<div class="empty">Загрузка…</div>'; root.dataset.loaded = '0'; }
  _lastLoad = Date.now();
  try {
    const st = await loadAll(apt.id);
    if (my !== _token) return;
    render(root, st);
    root.dataset.loaded = '1';
  } catch (err) {
    if (my !== _token) return;
    console.warn('[doorSensor] load:', err);
    root.innerHTML = `<div class="empty">Ошибка загрузки: ${esc(err?.message || err)}</div>`;
  }
}
