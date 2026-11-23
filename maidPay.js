/*!
 * Green Yard / Расходники — проприетарное ПО.
 * Copyright (c) 2026 Гусейнов Давид. Все права защищены.
 *
 * Копирование, распространение, переработка и обратная разработка
 * (reverse engineering) запрещены без письменного разрешения правообладателя.
 * Условия: см. файл LICENSE. Нарушение влечёт ответственность по ст. 1252,
 * 1301 ГК РФ.
 */
// ==================================================
// maidPay.js — расчёты с горничными: уборки к выплате, цены, история выплат
// ==================================================
//
// Данные (Supabase, RLS по user_id):
//   cleanings   — status 'completed' и payout_id is null → к выплате;
//                 pay_amount — сумма, исправленная вручную для уборки;
//                 paid_amount / payout_id — фиксируются при выплате.
//   maid_rates  — цена уборки для горничной в квартире (maid_id + realty_id).
//   maid_payouts — выплаты; создаются и отменяются RPC
//                 maid_payout_create / maid_payout_cancel (атомарно).
// Цена уборки: pay_amount → maid_rates → «Цена уборки» квартиры (state.apartments[].cleaningPrice).
// Пока уборка не оплачена, цена берётся текущая; при выплате сумма фиксируется.
// Финучёт (app_state) не трогаем.
//
// Экспортирует:
//   fetchMaidDebts(maids)   — сводка по горничным для списка: { [maidId]: { count, amount, open, noPrice } }
//   openMaidWorkModal(maid) — окно «Уборки» горничной
//   bindMaidPayEvents()     — обработчики окна (вызвать один раз)
//   setMaidPayOnChange(fn)  — колбэк после изменений (перерисовать список горничных)
// ==================================================

import { getSupabaseClient, requireUser } from './supabase-client.js';
import { openModal, closeModal, setStatus } from './render.js';
import { fetchStays } from './stay.js';

const sb = () => getSupabaseClient();

const OPEN_STATUSES = ['accepted', 'on_site'];

function esc(s = '') {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Сегодня по Москве, YYYY-MM-DD. */
export function todayMsk() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function ddmm(iso) {
  const s = String(iso || '');
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? `${s.slice(8, 10)}.${s.slice(5, 7)}` : '—';
}
function ddmmyy(iso) {
  const s = String(iso || '');
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? `${s.slice(8, 10)}.${s.slice(5, 7)}.${s.slice(2, 4)}` : '—';
}
const MONTHS = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
function monthTitle(key) {
  const [y, m] = key.split('-').map(Number);
  return `${MONTHS[m - 1] || key} ${y}`;
}

export function rub(n) {
  const v = Math.round(Number(n) || 0);
  return v.toLocaleString('ru-RU').replace(/\u00a0/g, ' ') + ' ₽';
}

function plural(n, one, few, many) {
  const a = Math.abs(n) % 100, b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}
export function cleaningsWord(n) { return plural(n, 'уборка', 'уборки', 'уборок'); }

// ─── Квартиры и цены ───

function apartmentsState() {
  return (window.__gyState?.apartments || []);
}
function ridOf(a) {
  return a?.externalIds?.realtyCalendarUnitId || a?.realtyId || null;
}
/** realty_id → { name, price } из настроек квартир. */
function apartmentMap() {
  const map = new Map();
  for (const a of apartmentsState()) {
    const rid = ridOf(a);
    if (rid == null) continue;
    map.set(String(rid), { name: a.name || `Квартира #${rid}`, price: Math.max(0, Number(a.cleaningPrice) || 0) });
  }
  return map;
}

async function fetchRates(maidIds) {
  if (!maidIds.length) return new Map();
  const { data, error } = await sb().from('maid_rates').select('maid_id, realty_id, price').in('maid_id', maidIds);
  if (error) { console.warn('[maidPay] rates:', error.message); return new Map(); }
  const m = new Map();
  for (const r of data || []) m.set(`${r.maid_id}:${r.realty_id}`, Number(r.price));
  return m;
}

/** Цена уборки без ручной правки: своя цена горничной → цена квартиры. null — цена не задана. */
function rateFor(maidId, realtyId, rates, apts) {
  const own = rates.get(`${maidId}:${realtyId}`);
  if (own != null && Number.isFinite(own)) return own;
  const base = apts.get(String(realtyId))?.price;
  return base > 0 ? base : null;
}
function amountFor(c, rates, apts) {
  if (c.pay_amount != null && c.pay_amount !== '') return Number(c.pay_amount);
  return rateFor(c.maid_id, c.realty_id, rates, apts);
}

// ─── Сводка для списка горничных ───

export async function fetchMaidDebts(maids) {
  const ids = (maids || []).map(m => m.id);
  const out = {};
  ids.forEach(id => { out[id] = { count: 0, amount: 0, open: 0, noPrice: 0 }; });
  if (!ids.length) return out;
  const today = todayMsk();
  const [{ data: rows, error }, rates] = await Promise.all([
    sb().from('cleanings')
      .select('id, maid_id, realty_id, status, scheduled_date, pay_amount')
      .in('maid_id', ids)
      .is('payout_id', null)
      .in('status', ['completed', ...OPEN_STATUSES]),
    fetchRates(ids),
  ]);
  if (error) { console.warn('[maidPay] debts:', error.message); return null; }
  const apts = apartmentMap();
  for (const c of rows || []) {
    const s = out[c.maid_id];
    if (!s) continue;
    if (c.status === 'completed') {
      s.count++;
      const a = amountFor(c, rates, apts);
      if (a == null) s.noPrice++; else s.amount += a;
    } else if (c.scheduled_date && String(c.scheduled_date) < today) {
      s.open++;
    }
  }
  return out;
}

/** HTML строки со сводкой в карточке горничной. */
export function debtLineHtml(d) {
  if (!d) return '<span class="maid-debt muted">Не удалось загрузить уборки</span>';
  const parts = [];
  if (d.count > 0) {
    parts.push(`<span class="maid-debt maid-debt--due">${d.count} ${cleaningsWord(d.count)} · ${rub(d.amount)} к выплате</span>`);
    if (d.noPrice) parts.push(`<span class="maid-debt maid-debt--warn">без цены: ${d.noPrice}</span>`);
  } else {
    parts.push('<span class="maid-debt maid-debt--ok">✓ Всё оплачено</span>');
  }
  if (d.open > 0) parts.push(`<span class="maid-debt maid-debt--warn">не закрыто: ${d.open}</span>`);
  return parts.join('');
}

// ─── Окно «Уборки» ───

const W = {
  maid: null,
  tab: 'due',          // due | rates | history
  rows: [],            // неоплаченные completed
  open: [],            // accepted/on_site с прошедшей датой
  rates: new Map(),
  apts: new Map(),
  selected: new Set(),
  payouts: [],
  payoutItems: new Map(),
  month: 'all',
  realtyIds: [],
  stays: new Map(),
};

let _onChange = null;
export function setMaidPayOnChange(fn) { _onChange = fn; }
function changed() { try { _onChange?.(); } catch (e) { console.warn(e); } }

function ensureModal() {
  if (document.getElementById('maidWorkModal')) return;
  const html = `
    <div class="modal-backdrop" id="maidWorkModal" aria-hidden="true">
      <div class="modal mw-modal" role="dialog" aria-modal="true" aria-labelledby="maidWorkTitle">
        <div class="section-head">
          <h2 class="modal-title" id="maidWorkTitle">Уборки</h2>
          <button class="btn btn-secondary" id="closeMaidWorkModal" type="button" aria-label="Закрыть">✕</button>
        </div>
        <div class="mw-tabs" role="tablist">
          <button type="button" class="mw-tab" data-mw-tab="due" role="tab">К выплате</button>
          <button type="button" class="mw-tab" data-mw-tab="rates" role="tab">Цены</button>
          <button type="button" class="mw-tab" data-mw-tab="history" role="tab">История</button>
        </div>
        <div id="maidWorkBody" class="mw-body"></div>
        <div id="maidWorkFoot" class="mw-foot"></div>
      </div>
    </div>`;
  document.body.insertAdjacentHTML('beforeend', html);
}

export async function openMaidWorkModal(maid) {
  ensureModal();
  W.maid = maid;
  W.tab = 'due';
  W.month = 'all';
  W.selected = new Set();
  document.getElementById('maidWorkTitle').textContent = `Уборки: ${maid.name}`;
  openModal('maidWorkModal');
  document.getElementById('maidWorkBody').innerHTML = '<div class="small mw-empty">Загрузка…</div>';
  document.getElementById('maidWorkFoot').innerHTML = '';
  await reloadWork(true);
}

async function reloadWork(selectAll = false) {
  const maid = W.maid;
  if (!maid) return;
  const today = todayMsk();
  const [due, rates, payouts] = await Promise.all([
    sb().from('cleanings')
      .select('id, maid_id, booking_id, realty_id, apartment_title, scheduled_date, status, pay_amount, completed_at, on_site_at')
      .eq('maid_id', maid.id)
      .is('payout_id', null)
      .in('status', ['completed', ...OPEN_STATUSES])
      .order('scheduled_date', { ascending: true }),
    fetchRates([maid.id]),
    sb().from('maid_payouts')
      .select('id, paid_on, amount, cleanings_count, note, created_at')
      .eq('maid_id', maid.id)
      .order('paid_on', { ascending: false })
      .order('created_at', { ascending: false }),
  ]);
  if (due.error) {
    document.getElementById('maidWorkBody').innerHTML = `<div class="small mw-empty mw-err">Ошибка загрузки: ${esc(due.error.message)}</div>`;
    return;
  }
  const all = due.data || [];
  W.rows = all.filter(c => c.status === 'completed');
  W.open = all.filter(c => c.status !== 'completed' && c.scheduled_date && String(c.scheduled_date) < today);
  W.rates = rates;
  W.apts = apartmentMap();
  W.payouts = payouts.data || [];
  W.payoutItems = new Map();
  W.stays = await fetchStays(all.map(c => c.booking_id));
  const ids = new Set(W.rows.map(r => r.id));
  if (selectAll) W.selected = new Set(ids);
  else W.selected = new Set([...W.selected].filter(id => ids.has(id)));
  const rids = new Set((maid.realty_ids || []).map(String));
  all.forEach(c => c.realty_id != null && rids.add(String(c.realty_id)));
  W.realtyIds = [...rids];
  render();
}

function stayOf(c) {
  return c?.booking_id != null ? (W.stays.get(String(c.booking_id)) || '') : '';
}

function aptName(c) {
  return W.apts.get(String(c.realty_id))?.name || c.apartment_title || (c.realty_id ? `#${c.realty_id}` : '—');
}

function render() {
  document.querySelectorAll('#maidWorkModal [data-mw-tab]').forEach(b => {
    const on = b.dataset.mwTab === W.tab;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  const tabDue = document.querySelector('#maidWorkModal [data-mw-tab="due"]');
  if (tabDue) tabDue.textContent = W.rows.length ? `К выплате · ${W.rows.length}` : 'К выплате';
  if (W.tab === 'due') renderDue();
  else if (W.tab === 'rates') renderRates();
  else renderHistory();
}

// ─── Вкладка «К выплате» ───

function renderDue() {
  const body = document.getElementById('maidWorkBody');
  const foot = document.getElementById('maidWorkFoot');
  const parts = [];
  if (!W.rows.length) {
    parts.push('<div class="mw-allpaid">✓ Всё оплачено</div>');
  } else {
    const allOn = W.rows.every(r => W.selected.has(r.id));
    parts.push(`<label class="mw-row mw-row--head">
        <input type="checkbox" data-mw-all ${allOn ? 'checked' : ''} />
        <span class="mw-when">Дата</span><span class="mw-what">Квартира</span><span class="mw-sum">Сумма</span>
      </label>`);
    for (const c of W.rows) {
      const rate = rateFor(c.maid_id, c.realty_id, W.rates, W.apts);
      const amount = amountFor(c, W.rates, W.apts);
      const manual = c.pay_amount != null;
      parts.push(`<div class="mw-row" data-mw-row="${esc(c.id)}">
          <input type="checkbox" data-mw-sel="${esc(c.id)}" ${W.selected.has(c.id) ? 'checked' : ''} aria-label="Включить в выплату" />
          <span class="mw-when">${ddmm(c.scheduled_date)}</span>
          <span class="mw-what"><span class="mw-apt">${esc(aptName(c))}</span>${stayOf(c) ? `<span class="small muted">проживание <span class="mw-nowrap">${esc(stayOf(c))}</span></span>` : ''}</span>
          <span class="mw-sum">
            <input type="number" min="0" step="50" inputmode="numeric" data-mw-amount="${esc(c.id)}" value="${amount == null ? '' : esc(amount)}" placeholder="цена?" class="${amount == null ? 'mw-noprice' : ''}" aria-label="Сумма за уборку" />
            ${manual ? `<button type="button" class="mw-reset" data-mw-reset="${esc(c.id)}" title="Вернуть цену${rate != null ? ' ' + rub(rate) : ''}">изменено ↺</button>` : ''}
          </span>
        </div>`);
    }
  }
  if (W.open.length) {
    parts.push(`<div class="mw-sub">Не закрыты · ${W.open.length}<span class="small muted">Горничная не нажала «Готово». Проверьте и отметьте, если уборка сделана.</span></div>`);
    for (const c of W.open) {
      parts.push(`<div class="mw-row mw-row--open">
          <span></span>
          <span class="mw-when">${ddmm(c.scheduled_date)}</span>
          <span class="mw-what"><span class="mw-apt">${esc(aptName(c))}</span><span class="small muted">${c.status === 'on_site' ? 'на месте' : 'назначена'}${stayOf(c) ? ` · проживание <span class="mw-nowrap">${esc(stayOf(c))}</span>` : ''}</span></span>
          <span class="mw-sum"><button type="button" class="btn btn-secondary btn-sm" data-mw-done="${esc(c.id)}">Выполнена</button></span>
        </div>`);
    }
  }
  body.innerHTML = parts.join('');
  renderDueFoot();
  void foot;
}

function selectedSum() {
  let sum = 0, n = 0, noPrice = 0;
  for (const c of W.rows) {
    if (!W.selected.has(c.id)) continue;
    n++;
    const a = amountFor(c, W.rates, W.apts);
    if (a == null) noPrice++; else sum += a;
  }
  return { sum, n, noPrice };
}

function renderDueFoot() {
  const foot = document.getElementById('maidWorkFoot');
  if (!W.rows.length) { foot.innerHTML = ''; return; }
  const { sum, n, noPrice } = selectedSum();
  const total = W.rows.reduce((s, c) => s + (amountFor(c, W.rates, W.apts) || 0), 0);
  foot.innerHTML = `
    <div class="mw-total">
      <div><span class="small muted">Долг всего</span><strong>${rub(total)}</strong><span class="small muted">${W.rows.length} ${cleaningsWord(W.rows.length)}</span></div>
      <div><span class="small muted">К выплате сейчас</span><strong>${rub(sum)}</strong><span class="small muted">отмечено ${n}</span></div>
    </div>
    ${noPrice ? `<div class="small mw-err">У ${noPrice} ${plural(noPrice, 'уборки', 'уборок', 'уборок')} не задана цена — укажите сумму в строке или на вкладке «Цены».</div>` : ''}
    <div class="mw-pay">
      <label><span class="small">Дата перевода</span><input type="date" id="mwPaidOn" value="${todayMsk()}" max="${todayMsk()}" /></label>
      <button type="button" class="btn btn-primary" id="mwPayBtn" ${n && !noPrice ? '' : 'disabled'}>Отметить выплату ${n ? rub(sum) : ''}</button>
    </div>`;
}

async function saveCleaningAmount(id, raw) {
  const c = W.rows.find(r => r.id === id);
  if (!c) return;
  const rate = rateFor(c.maid_id, c.realty_id, W.rates, W.apts);
  let val = raw === '' || raw == null ? null : Math.max(0, Math.round(Number(raw)));
  if (val != null && !Number.isFinite(val)) val = null;
  // Сумма совпала с ценой — ручную правку не храним.
  if (val != null && rate != null && val === rate) val = null;
  const { error } = await sb().from('cleanings').update({ pay_amount: val }).eq('id', id);
  if (error) { alert('Не удалось сохранить сумму: ' + error.message); return; }
  c.pay_amount = val;
  renderDue();
  changed();
}

async function markDone(id) {
  const c = W.open.find(r => r.id === id);
  if (!c) return;
  if (!confirm(`Отметить уборку ${ddmm(c.scheduled_date)} (${aptName(c)}) выполненной? Она попадёт в список к выплате.`)) return;
  const now = new Date().toISOString();
  const { error } = await sb().from('cleanings')
    .update({ status: 'completed', completed_at: now, updated_at: now })
    .eq('id', id);
  if (error) { alert('Не удалось: ' + error.message); return; }
  W.selected.add(id);
  await reloadWork(false);
  changed();
}

async function payNow() {
  const items = W.rows
    .filter(c => W.selected.has(c.id))
    .map(c => ({ id: c.id, amount: amountFor(c, W.rates, W.apts) }));
  if (!items.length) return;
  if (items.some(i => i.amount == null)) { alert('У части уборок не задана цена'); return; }
  const paidOn = document.getElementById('mwPaidOn')?.value || todayMsk();
  const sum = items.reduce((s, i) => s + i.amount, 0);
  if (!confirm(`Отметить выплату ${rub(sum)} за ${items.length} ${cleaningsWord(items.length)} горничной ${W.maid.name} от ${ddmmyy(paidOn)}?\n\nОтмечайте после фактического перевода.`)) return;
  const btn = document.getElementById('mwPayBtn');
  if (btn) btn.disabled = true;
  const { error } = await sb().rpc('maid_payout_create', { p_maid_id: W.maid.id, p_paid_on: paidOn, p_items: items, p_note: null });
  if (error) {
    alert('Не удалось отметить выплату: ' + error.message);
    if (btn) btn.disabled = false;
    return;
  }
  setStatus(`Выплата ${rub(sum)} отмечена`);
  await reloadWork(true);
  changed();
}

// ─── Вкладка «Цены» ───

function renderRates() {
  const body = document.getElementById('maidWorkBody');
  document.getElementById('maidWorkFoot').innerHTML = '';
  if (!W.realtyIds.length) {
    body.innerHTML = '<div class="small mw-empty">За горничной не закреплено квартир и у неё нет уборок.</div>';
    return;
  }
  const rows = W.realtyIds
    .map(rid => ({ rid, apt: W.apts.get(String(rid)) }))
    .sort((a, b) => String(a.apt?.name || a.rid).localeCompare(String(b.apt?.name || b.rid), 'ru'));
  body.innerHTML = `
    <p class="small muted mw-hint">Цена для этой горничной (${esc(W.maid.name)}) перекрывает «Цену уборки» квартиры. Пустое поле — по цене квартиры. Новая цена применяется ко всем ещё не оплаченным уборкам, кроме исправленных вручную; оплаченные не меняются.</p>
    <div class="mw-rates">
      ${rows.map(({ rid, apt }) => {
        const own = W.rates.get(`${W.maid.id}:${rid}`);
        return `<div class="mw-rate">
          <span class="mw-apt">${esc(apt?.name || `#${rid}`)}</span>
          <span class="small muted">квартира: ${apt?.price ? rub(apt.price) : 'не задана'}</span>
          <input type="number" min="0" step="50" inputmode="numeric" data-mw-rate="${esc(rid)}" value="${own != null ? esc(own) : ''}" placeholder="${apt?.price ? esc(apt.price) : 'цена'}" aria-label="Цена для горничной" />
        </div>`;
      }).join('')}
    </div>`;
}

async function saveRate(rid, raw) {
  const maidId = W.maid.id;
  const val = raw === '' || raw == null ? null : Math.max(0, Math.round(Number(raw)));
  let error;
  if (val == null || !Number.isFinite(val)) {
    ({ error } = await sb().from('maid_rates').delete().eq('maid_id', maidId).eq('realty_id', Number(rid)));
    if (!error) W.rates.delete(`${maidId}:${rid}`);
  } else {
    const user = await requireUser();
    ({ error } = await sb().from('maid_rates').upsert(
      { user_id: user?.id, maid_id: maidId, realty_id: Number(rid), price: val, updated_at: new Date().toISOString() },
      { onConflict: 'maid_id,realty_id' },
    ));
    if (!error) W.rates.set(`${maidId}:${rid}`, val);
  }
  if (error) { alert('Не удалось сохранить цену: ' + error.message); return; }
  setStatus('Цена сохранена');
  changed();
}

// ─── Вкладка «История» ───

function renderHistory() {
  const body = document.getElementById('maidWorkBody');
  document.getElementById('maidWorkFoot').innerHTML = '';
  if (!W.payouts.length) {
    body.innerHTML = '<div class="small mw-empty">Выплат пока не было.</div>';
    return;
  }
  const months = [...new Set(W.payouts.map(p => String(p.paid_on).slice(0, 7)))];
  if (W.month !== 'all' && !months.includes(W.month)) W.month = 'all';
  const list = W.payouts.filter(p => W.month === 'all' || String(p.paid_on).startsWith(W.month));
  const total = list.reduce((s, p) => s + Number(p.amount || 0), 0);
  body.innerHTML = `
    <div class="mw-hist-head">
      <select id="mwMonth" aria-label="Период">
        <option value="all">Все выплаты</option>
        ${months.map(m => `<option value="${m}" ${W.month === m ? 'selected' : ''}>${monthTitle(m)}</option>`).join('')}
      </select>
      <span class="small muted">Итого: <strong>${rub(total)}</strong></span>
    </div>
    <p class="small muted mw-hint">Период относится только к истории — неоплаченные уборки всегда на вкладке «К выплате».</p>
    ${list.map(p => `
      <details class="mw-payout" data-mw-payout="${esc(p.id)}">
        <summary>
          <span class="mw-when">${ddmmyy(p.paid_on)}</span>
          <span class="mw-what">${p.cleanings_count} ${cleaningsWord(p.cleanings_count)}${p.note ? `<span class="small muted mw-note">${esc(p.note)}</span>` : ''}</span>
          <strong class="mw-sum">${rub(p.amount)}</strong>
        </summary>
        <div class="mw-payout-items" data-mw-items="${esc(p.id)}"><span class="small muted">Загрузка…</span></div>
        <div class="mw-payout-actions"><button type="button" class="btn btn-secondary btn-sm" data-mw-cancel="${esc(p.id)}">Отменить выплату</button></div>
      </details>`).join('')}`;
}

async function loadPayoutItems(id) {
  const box = document.querySelector(`[data-mw-items="${CSS.escape(id)}"]`);
  if (!box) return;
  if (!W.payoutItems.has(id)) {
    const { data, error } = await sb().from('cleanings')
      .select('id, booking_id, realty_id, apartment_title, scheduled_date, paid_amount')
      .eq('payout_id', id)
      .order('scheduled_date', { ascending: true });
    if (error) { box.innerHTML = `<span class="small mw-err">${esc(error.message)}</span>`; return; }
    const extra = await fetchStays((data || []).map(c => c.booking_id));
    extra.forEach((v, k) => W.stays.set(k, v));
    W.payoutItems.set(id, data || []);
  }
  const items = W.payoutItems.get(id);
  box.innerHTML = items.length
    ? items.map(c => `<div class="mw-item"><span class="mw-when">${ddmm(c.scheduled_date)}</span><span class="mw-what">${esc(aptName(c))}${stayOf(c) ? ` <span class="small muted">проживание <span class="mw-nowrap">${esc(stayOf(c))}</span></span>` : ''}</span><span class="mw-sum">${rub(c.paid_amount)}</span></div>`).join('')
    : '<span class="small muted">Уборок нет</span>';
}

async function cancelPayout(id) {
  const p = W.payouts.find(x => x.id === id);
  if (!p) return;
  if (!confirm(`Отменить выплату ${rub(p.amount)} от ${ddmmyy(p.paid_on)}? Уборки снова станут неоплаченными.`)) return;
  const { error } = await sb().rpc('maid_payout_cancel', { p_payout_id: id });
  if (error) { alert('Не удалось отменить: ' + error.message); return; }
  setStatus('Выплата отменена');
  await reloadWork(false);
  changed();
}

// ─── События ───

let _bound = false;
export function bindMaidPayEvents() {
  if (_bound) return;
  _bound = true;
  document.body.addEventListener('click', async (e) => {
    if (!e.target.closest?.('#maidWorkModal')) return;
    if (e.target.closest('#closeMaidWorkModal')) { closeModal('maidWorkModal'); return; }
    const tab = e.target.closest('[data-mw-tab]');
    if (tab) { W.tab = tab.dataset.mwTab; render(); return; }
    const reset = e.target.closest('[data-mw-reset]');
    if (reset) { await saveCleaningAmount(reset.dataset.mwReset, null); return; }
    const done = e.target.closest('[data-mw-done]');
    if (done) { await markDone(done.dataset.mwDone); return; }
    if (e.target.closest('#mwPayBtn')) { await payNow(); return; }
    const cancel = e.target.closest('[data-mw-cancel]');
    if (cancel) { await cancelPayout(cancel.dataset.mwCancel); return; }
  });
  document.body.addEventListener('change', async (e) => {
    const t = e.target;
    if (!t.closest?.('#maidWorkModal')) return;
    if (t.matches('[data-mw-all]')) {
      W.selected = t.checked ? new Set(W.rows.map(r => r.id)) : new Set();
      renderDue();
      return;
    }
    if (t.matches('[data-mw-sel]')) {
      if (t.checked) W.selected.add(t.dataset.mwSel); else W.selected.delete(t.dataset.mwSel);
      const all = document.querySelector('#maidWorkModal [data-mw-all]');
      if (all) all.checked = W.rows.every(r => W.selected.has(r.id));
      renderDueFoot();
      return;
    }
    if (t.matches('[data-mw-amount]')) { await saveCleaningAmount(t.dataset.mwAmount, t.value.trim()); return; }
    if (t.matches('[data-mw-rate]')) { await saveRate(t.dataset.mwRate, t.value.trim()); return; }
    if (t.id === 'mwMonth') { W.month = t.value; renderHistory(); return; }
  });
  document.body.addEventListener('toggle', async (e) => {
    const d = e.target;
    if (d?.matches?.('#maidWorkModal details[data-mw-payout]') && d.open) await loadPayoutItems(d.dataset.mwPayout);
  }, true);
}
