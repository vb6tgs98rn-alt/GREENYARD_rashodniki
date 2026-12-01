/*!
 * Green Yard / Расходники — проприетарное ПО.
 * Copyright (c) 2026 Гусейнов Давид. Все права защищены.
 *
 * Копирование, распространение, переработка и обратная разработка
 * (reverse engineering) запрещены без письменного разрешения правообладателя.
 * Условия: см. файл LICENSE. Нарушение влечёт ответственность по ст. 1252,
 * 1301 ГК РФ.
 */
import dom, { byId } from './dom.js';
import { fetchRealtyCalendarBookings, fetchRealtyCalendarRawPayloads, fetchRealtyCalendarLog, fetchRealtyCalendarIntegration, saveRealtyCalendarIntegration, disconnectRealtyCalendar, buildFinanceWebhookExample, getWebhookUrl } from './api.js';
import { addFinanceEntry, addRecurringRule, deleteFinanceEntry, deleteRecurringRule, deleteRecurringGroup, setRecurringGroupActive, updateRecurringRules, updateFinanceEntryStatus, updateFinanceEntry, toggleRecurringRule, ensureFinanceGeneratedForCurrentMonth, applyRealtyCalendarBookings, monthKey, createFinanceEntryDraft, setUnitEcoActiveReport, updateUnitEcoActiveReport, advanceUnitEcoReportIfNeeded, deleteUnitEcoHistoryReport, dedupeFinanceEntriesByExternalId, regenerateAutoRentEntriesForAllApartments, cleanupManualRentEntries, STATUS_LABELS, FINANCE_TYPES } from './finance.js';
import { closeDrawer, closeModal, openDrawer, openModal, render, renderAuthStatus, setStatus, setAuthMsg } from './render.js';
import { currentApartment, getDisplayApartmentName, getState, roundSmart, setState, updateState } from './state.js';
import { persistState, exportJson, importJson, fetchCloudState } from './storage.js';
import { signInWithEmail, signUpWithEmail, signOutUser, changePassword, getCurrentUser } from './supabase-client.js';
import { addApartment, addCustomItem, applyWriteoff, applyLinenDamage, createPurchaseRequest, deleteApartment, deleteItem, newCheckin, renameCurrentApartment, resetAll, restockDefaults, toggleAutoRequest, toggleRequestDone, updateItemField, updateRequestItemCost } from './actions.js';
import { bindGuestBotEvents } from './guestBot.js';
import { bindMaidsEvents } from './maidsUI.js';
import { stayRange } from './stay.js';
import { openOkidokiSettings } from './okidoki.js';
import { openTochkaSettings } from './tochka.js';
import { checkConsentAfterAuth, showPolicyModal } from './consentUI.js';
import { loadActivePolicy, getStatus as getConsentStatus, submitConsent } from './consent.js';

async function rerender(statusText = 'Сохранено') {
  ensureFinanceGeneratedForCurrentMonth();
  render();
  // persistState сам выберёт: облако (если вошёл) или localStorage (если не вошёл).
  // Вызываем с silent=true — своё собственное сообщение покажем ниже.
  persistState(setStatus, true).catch((e) => console.warn('[events] persistState bg error:', e));
  setStatus(statusText);
}

// ─── Drawer ────────────────────────────────────────────────────────────────
function bindDrawers() {
  dom.openDrawerSidebar?.addEventListener('click', openDrawer);
  dom.closeDrawer?.addEventListener('click', closeDrawer);
  dom.drawerBackdrop?.addEventListener('click', closeDrawer);
}

// ─── Тема ─────────────────────────────────────────────────────────────────
function bindTheme() {
  dom.drawerThemeToggle?.addEventListener('click', async () => {
    updateState((state) => { state.ui.theme = state.ui.theme === 'dark' ? 'light' : 'dark'; });
    await rerender('Тема обновлена');
  });
}

// ─── Навигация секций (только кнопки sidebar) ──────────────────────────────
function bindSectionNav() {
  dom.sidebarNavButtons.forEach((button) => {
    button.addEventListener('click', async () => {
      updateState((state) => { state.ui.activeSection = button.dataset.section; });
      await rerender();
      closeDrawer();
    });
  });
  // Кнопка финансов в drawer — открываем модальное окно.
  // Сводка «Итоги по квартирам» сама читает rc_bookings напрямую —
  // автосинк с записью в state.finance.entries больше не нужен.
  dom.financeDrawerButton?.addEventListener('click', async () => {
    ensureFinanceGeneratedForCurrentMonth();
    // При открытии раздела «Финансы» бесплатно перегенерируем автосписания по всем квартирам
    // (идемпотентно: если авто-запись есть — перезапишется, если нет — создастся).
    try {
      cleanupManualRentEntries();
      regenerateAutoRentEntriesForAllApartments();
      dedupeFinanceEntriesByExternalId();
      persistState(setStatus, true).catch(() => {});
    } catch (e) { console.warn('[auto-rent] bootstrap regen:', e?.message || e); }
    render();
    openModal('financeModal');
    closeDrawer();
  });
}

// ─── Модальные окна из drawer ──────────────────────────────────────────────
function bindDrawerModals() {
  byId('openHistoryModal')?.addEventListener('click', () => { renderHistoryModal(); openModal('historyModal'); closeDrawer(); });
  byId('closeHistoryModal')?.addEventListener('click', () => closeModal('historyModal'));

  byId('openPurchaseRequestsModal')?.addEventListener('click', () => { renderPurchaseModal(); openModal('purchaseRequestsModal'); closeDrawer(); });
  byId('closePurchaseRequestsModal')?.addEventListener('click', () => closeModal('purchaseRequestsModal'));

  byId('closeFinanceModal')?.addEventListener('click', () => closeModal('financeModal'));
  byId('financeModal')?.addEventListener('click', (e) => { if (e.target === byId('financeModal')) closeModal('financeModal'); });
  byId('openFinanceSettings')?.addEventListener('click', () => openModal('financeSettingsModal'));
  byId('closeFinanceSettings')?.addEventListener('click', () => closeModal('financeSettingsModal'));
  byId('financeSettingsModal')?.addEventListener('click', (e) => { if (e.target === byId('financeSettingsModal')) closeModal('financeSettingsModal'); });
  // Табы внутри финансового модала
  byId('financeTabsNav')?.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-finance-tab]');
    if (!chip) return;
    const tab = chip.dataset.financeTab;
    ['entries','recurring','summary','unit'].forEach(t => {
      const el = byId(`financeTab${t.charAt(0).toUpperCase() + t.slice(1)}`);
      if (el) el.hidden = t !== tab;
    });
    document.querySelectorAll('#financeTabsNav [data-finance-tab]').forEach(b => b.classList.toggle('active', b === chip));
  });

  byId('openKnowledgeBase')?.addEventListener('click', () => { openModal('kbModal'); closeDrawer(); });
  byId('kbClose')?.addEventListener('click', () => closeModal('kbModal'));

  // Старый openGuestBotChats заменяется в bindGuestBotEvents() — там полноценный чат.

  // Okidoki — электронные договоры
  byId('openOkidokiSettings')?.addEventListener('click', () => {
    closeDrawer();
    openOkidokiSettings().catch((err) => setStatus('Ошибка Okidoki: ' + (err?.message || err)));
  });

  // Точка Банк — приём оплаты проживания
  byId('openTochkaSettings')?.addEventListener('click', () => {
    closeDrawer();
    openTochkaSettings().catch((err) => setStatus('Ошибка Точки: ' + (err?.message || err)));
  });

  // Уведомления Авито — отдельный бот, читающий письма Авито с почты
  byId('openAvitoNotify')?.addEventListener('click', async () => {
    closeDrawer();
    try {
      const { openAvitoNotifyModal } = await import('./avitoNotify.js?v=20261201-2');
      await openAvitoNotifyModal();
    } catch (err) {
      setStatus('Ошибка открытия: ' + (err?.message || err));
    }
  });

  // Отчёты по квартирам в Telegram — отдельный бот, PDF в день выплаты
  byId('openOwnerReport')?.addEventListener('click', async () => {
    closeDrawer();
    try {
      const { openOwnerReportModal } = await import('./ownerReport.js?v=20261201-2');
      await openOwnerReportModal();
    } catch (err) {
      setStatus('Ошибка открытия: ' + (err?.message || err));
    }
  });

  // RealtyCalendar — открываем финансовый модал сразу на настройках интеграции
  byId('openRealtyIntegration')?.addEventListener('click', () => {
    ensureFinanceGeneratedForCurrentMonth();
    render();
    openModal('financeModal');
    openModal('financeSettingsModal');
    closeDrawer();
  });

  // ─── Настройки аккаунта: смена пароля, политика ПДн, выход ────────────
  byId('openAccountSettings')?.addEventListener('click', async () => {
    closeDrawer();
    resetPasswordForm();
    // Показываем email текущего пользователя
    const box = byId('accountEmailBox');
    if (box) {
      box.textContent = 'Загрузка…';
      try {
        const user = await getCurrentUser();
        box.textContent = user?.email ? `Вы вошли как ${user.email}` : 'Сеанс не найден. Войдите заново.';
      } catch {
        box.textContent = 'Не удалось получить данные аккаунта';
      }
    }
    openModal('accountSettingsModal');
  });
  byId('closeAccountSettings')?.addEventListener('click', () => closeModal('accountSettingsModal'));
  byId('accountSettingsModal')?.addEventListener('click', (e) => {
    if (e.target === byId('accountSettingsModal')) closeModal('accountSettingsModal');
  });

  // Показать/скрыть вводимые пароли
  byId('pwdShow')?.addEventListener('change', (e) => {
    const type = e.target.checked ? 'text' : 'password';
    ['pwdCurrent', 'pwdNew1', 'pwdNew2'].forEach((id) => { const el = byId(id); if (el) el.type = type; });
  });

  byId('pwdSubmit')?.addEventListener('click', doChangePassword);
  // Enter в любом из полей — отправка формы
  ['pwdCurrent', 'pwdNew1', 'pwdNew2'].forEach((id) => {
    byId(id)?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doChangePassword(); } });
  });

  byId('accountOpenPolicy')?.addEventListener('click', () => {
    showPolicyModal().catch((err) => setPwdMsg(`Не удалось открыть политику: ${err?.message || err}`, 'error'));
  });

  byId('accountOpenConsent')?.addEventListener('click', async () => {
    try {
      const { showConsentSettings } = await import('./consentUI.js');
      await showConsentSettings();
    } catch (err) {
      setPwdMsg(`Не удалось открыть согласия: ${err?.message || err}`, 'error');
    }
  });

  byId('accountSignOut')?.addEventListener('click', () => {
    closeModal('accountSettingsModal');
    resetPasswordForm();
    doSignOut();
  });

  // Настройки конфиденциальности (152-ФЗ)
  byId('openConsentSettings')?.addEventListener('click', async () => {
    closeDrawer();
    try {
      const { showConsentSettings } = await import('./consentUI.js');
      await showConsentSettings();
    } catch (err) {
      setStatus('Ошибка открытия настроек: ' + (err?.message || err));
    }
  });
}

// ─── История ───────────────────────────────────────────────────────────────
function renderHistoryModal() {
  const state = getState();
  const filter = state.ui.historyFilterApartmentId || 'all';
  if (!dom.historyApartmentFilter || !dom.historyModalList) return;
  dom.historyApartmentFilter.innerHTML = [
    `<button class="history-chip ${filter === 'all' ? 'active' : ''}" data-history-filter="all">Все</button>`,
    ...state.apartments.map(a => `<button class="history-chip ${filter === a.id ? 'active' : ''}" data-history-filter="${a.id}">${getDisplayApartmentName(a.name)}</button>`)
  ].join('');
  const entries = filter === 'all' ? state.history : state.history.filter(e => e.apartmentId === filter);
  dom.historyModalList.innerHTML = entries.length
    ? entries.map(e => `<div class="history-row"><div><strong>${e.action}</strong>${e.details ? `<div class="small">${e.details}</div>` : ''}</div><div class="small">${e.apartmentName ? `<span>${e.apartmentName}</span> · ` : ''}${new Date(e.createdAt).toLocaleString('ru-RU')}</div></div>`).join('')
    : '<div class="empty">Нет записей.</div>';
}
function bindHistory() {
  dom.historyApartmentFilter?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-history-filter]');
    if (!btn) return;
    updateState((s) => { s.ui.historyFilterApartmentId = btn.dataset.historyFilter; });
    renderHistoryModal();
  });
}

// ─── Поиск квартир и переключение ─────────────────────────────────────────
function bindApartmentSearch() {
  dom.apartmentSearch?.addEventListener('input', () => {
    updateState((s) => { s.ui.apartmentSearch = dom.apartmentSearch.value; });
    render();
  });
  dom.apartmentsList?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-apartment-id]');
    if (!btn) return;
    updateState((s) => { s.activeApartmentId = btn.dataset.apartmentId; });
    await rerender('Квартира переключена');
  });
}

// ─── Параметры квартиры ────────────────────────────────────────────────────
function bindApartmentParams() {
  byId('addApartment')?.addEventListener('click', async () => {
    addApartment();
    await rerender('Квартира добавлена');
  });

  dom.apartmentName?.addEventListener('input', () => {
    renameCurrentApartment(dom.apartmentName.value);
    render();
  });
  dom.apartmentName?.addEventListener('change', async () => {
    await rerender('Название сохранено');
  });

  byId('addCustomItem')?.addEventListener('click', async () => {
    const ok = addCustomItem({
      name: byId('newItemName')?.value || '',
      unit: byId('newItemUnit')?.value || 'шт',
      category: byId('newItemCategory')?.value || 'guest',
      stock: byId('newItemStock')?.value || 0,
      par: byId('newItemPar')?.value || 0
    });
    if (ok) {
      ['newItemName','newItemStock','newItemPar'].forEach(id => { const el = byId(id); if (el) el.value = id === 'newItemName' ? '' : '0'; });
      await rerender('Позиция добавлена');
    }
  });
}

// ─── Быстрые действия ─────────────────────────────────────────────────────
function bindQuickActions() {
  byId('newCheckin')?.addEventListener('click', async () => { newCheckin(); await rerender('Новый заезд зафиксирован'); });
  byId('restockDefaults')?.addEventListener('click', async () => { restockDefaults(); await rerender('Пополнено до нормы'); });
  byId('resetAll')?.addEventListener('click', async () => {
    if (confirm('Сбросить все остатки к норме? Это действие нельзя отменить.')) { resetAll(); await rerender('Остатки сброшены'); }
  });
  byId('openSettings')?.addEventListener('click', () => { renderSettingsModal(); openModal('settingsModal'); });
  byId('closeSettings')?.addEventListener('click', () => closeModal('settingsModal'));
}

// ─── Настройки списания ────────────────────────────────────────────────────
function renderSettingsModal() {
  const apartment = currentApartment();
  if (!apartment || !dom.deductionSettings || !dom.setSettings) return;
  const guestItems = apartment.items.filter(i => i.category === 'guest');
  const linenItems = apartment.items.filter(i => i.category === 'linen');
  dom.deductionSettings.innerHTML = guestItems.length
    ? guestItems.map(item => `<label><span class="small">${item.name}</span><input type="number" min="0" step="0.1" value="${item.perCheckin}" data-setting-item="${item.id}" data-setting-field="perCheckin" /></label>`).join('')
    : '<div class="empty">Нет одноразовых позиций.</div>';
  dom.setSettings.innerHTML = linenItems.length
    ? linenItems.map(item => `<label><span class="small">${item.name}</span><input type="number" min="0" step="0.1" value="${item.setAmount}" data-setting-item="${item.id}" data-setting-field="setAmount" /></label>`).join('')
    : '<div class="empty">Нет позиций.</div>';
}
function bindSettings() {
  [dom.deductionSettings, dom.setSettings].forEach(container => {
    container?.addEventListener('input', async (e) => {
      const input = e.target.closest('[data-setting-item]');
      if (!input) return;
      updateItemField(input.dataset.settingItem, input.dataset.settingField, input.value);
      await rerender('Настройки обновлены');
    });
  });
}

// ─── Карточки расходников (делегирование) ──────────────────────────────────
let writeoffContext = null;
let linenDamageContext = null;

function bindItemCards() {
  // Списать / Пополнить — открываем модал
  document.addEventListener('click', (e) => {
    const wo = e.target.closest('[data-action="open-writeoff"]');
    if (wo) {
      writeoffContext = { itemId: wo.dataset.id, mode: 'writeoff', isLinen: wo.dataset.category === 'linen', name: wo.dataset.name, unit: wo.dataset.unit };
      byId('writeoffModalTitle').textContent = 'Списать';
      byId('writeoffModalSub').textContent = wo.dataset.name;
      byId('writeoffModalLabel').textContent = `Сколько списать (${wo.dataset.unit})`;
      byId('writeoffModalQty').value = '1';
      openModal('writeoffModal');
      setTimeout(() => byId('writeoffModalQty')?.select(), 80);
      return;
    }
    const rs = e.target.closest('[data-action="open-restock"]');
    if (rs) {
      writeoffContext = { itemId: rs.dataset.id, mode: 'restock', isLinen: false, name: rs.dataset.name, unit: rs.dataset.unit };
      byId('writeoffModalTitle').textContent = 'Пополнить';
      byId('writeoffModalSub').textContent = rs.dataset.name;
      byId('writeoffModalLabel').textContent = `Сколько добавить (${rs.dataset.unit})`;
      byId('writeoffModalQty').value = '1';
      openModal('writeoffModal');
      setTimeout(() => byId('writeoffModalQty')?.select(), 80);
      return;
    }
    // Быстрое списание −1
    const qw = e.target.closest('[data-action="quick-writeoff"]');
    if (qw) {
      applyWriteoff(qw.dataset.id, 1, 'writeoff');
      rerender('Списано 1');
      return;
    }
    // Быстрое пополнение +1
    const qr = e.target.closest('[data-action="quick-restock"]');
    if (qr) {
      applyWriteoff(qr.dataset.id, 1, 'restock');
      rerender('Добавлено 1');
      return;
    }
    // Частичный брак белья — открываем модал
    const dmg = e.target.closest('[data-action="linen-damage"]');
    if (dmg) {
      linenDamageContext = { itemId: dmg.dataset.id, name: dmg.dataset.name };
      byId('linenDamageSub').textContent = dmg.dataset.name;
      byId('linenDamageComponent').value = 'Наволочка';
      byId('linenDamageCustomWrap').hidden = true;
      byId('linenDamageCustom').value = '';
      byId('linenDamageQty').value = '1';
      openModal('linenDamageModal');
      return;
    }
    // Удалить расходник
    const del = e.target.closest('[data-delete-item]');
    if (del && confirm(`Удалить «${del.dataset.deleteItemName || del.dataset.deleteItem}»?`)) {
      deleteItem(del.dataset.deleteItem);
      rerender('Позиция удалена');
      return;
    }
    // Удалить квартиру
    const delApt = e.target.closest('[data-delete-apartment]');
    if (delApt) {
      updateState(s => { s._pendingDeleteId = delApt.dataset.deleteApartment; });
      byId('confirmDeleteText').textContent = `Удалить квартиру «${getDisplayApartmentName(delApt.dataset.deleteApartmentName)}»? Это действие нельзя отменить.`;
      openModal('confirmDeleteModal');
      return;
    }
    // Редактирование заявки: вход в режим
    const prEdit = e.target.closest('[data-pr-edit]');
    if (prEdit) {
      editingRequests.add(prEdit.dataset.prEdit);
      renderPurchaseModal();
      return;
    }
    // Редактирование: удалить позицию (существующую или новую)
    const prRemove = e.target.closest('[data-pr-remove-row]');
    if (prRemove) {
      const card = prRemove.closest('[data-pr-edit-card]');
      prRemove.closest('.pr-edit-row, .pr-new-row')?.remove();
      if (card) updateEditCount(card);
      return;
    }
    // Редактирование: «+ Своя позиция»
    const prAdd = e.target.closest('[data-pr-add-row]');
    if (prAdd) {
      const card = prAdd.closest('[data-pr-edit-card]');
      const list = card?.querySelector('[data-pr-new-list]');
      if (!card || !list) return;
      const done = card.dataset.prDone === '1';
      const row = document.createElement('div');
      row.className = 'purchase-custom-row pr-new-row';
      row.innerHTML = `
        <label style="flex:1;min-width:160px"><span class="small">Название</span><input type="text" class="purchase-custom-name" placeholder="Например, лампочка E27" /></label>
        <label style="width:90px"><span class="small">Кол-во</span><input type="number" class="purchase-custom-qty" inputmode="numeric" min="0.1" step="0.1" value="1" /></label>
        ${done ? '<label style="width:100px"><span class="small">Цена, ₽</span><input type="number" class="pr-new-cost" inputmode="numeric" min="0" step="1" placeholder="0" /></label>' : ''}
        <button type="button" class="btn btn-secondary purchase-custom-remove" data-pr-remove-row aria-label="Удалить позицию">✕</button>
      `;
      list.appendChild(row);
      updateEditCount(card);
      row.querySelector('.purchase-custom-name')?.focus();
      return;
    }
    // Редактирование: отмена
    const prCancel = e.target.closest('[data-pr-edit-cancel]');
    if (prCancel) {
      editingRequests.delete(prCancel.dataset.prEditCancel);
      renderPurchaseModal();
      return;
    }
    // Редактирование: сохранить
    const prSave = e.target.closest('[data-pr-edit-save]');
    if (prSave) {
      const id = prSave.dataset.prEditSave;
      if (savePurchaseRequestEdit(id)) {
        editingRequests.delete(id);
        renderPurchaseModal();
        render(); // обновляем финучёт
        persistState(setStatus, true);
        setStatus('Заявка изменена');
      }
      return;
    }
    // Кнопки «Заказ сделан» в заявках
    const doneBtn = e.target.closest('[data-done-request]');
    if (doneBtn) {
      const req = getState().purchaseRequests.find(r => r.id === doneBtn.dataset.doneRequest);
      if (!req) return;
      if (req.done) {
        // Отмена выполнения: цены стираются — убираем и расходы из финучёта, чтобы не было дублей.
        req.done = false; req.pendingCost = false; req.items.forEach(i => delete i.cost);
        removeRequestFinance(req.id);
        req.financeLinked = false;
      }
      else { req.pendingCost = true; }
      renderPurchaseModal();
      render(); // обновляем финучёт
      persistState(setStatus, true);
      return;
    }
    // Отмена ввода стоимости
    const cancelCost = e.target.closest('[data-cancel-cost]');
    if (cancelCost) {
      const req = getState().purchaseRequests.find(r => r.id === cancelCost.dataset.cancelCost);
      if (req) { req.pendingCost = false; req.items.forEach(i => delete i.cost); renderPurchaseModal(); persistState(setStatus, true); }
      return;
    }
    // Подтвердить стоимость
    const confirmCost = e.target.closest('[data-confirm-cost]');
    if (confirmCost) {
      const req = getState().purchaseRequests.find(r => r.id === confirmCost.dataset.confirmCost);
      if (!req) return;
      const inputs = document.querySelectorAll(`[data-cost-item="${req.id}"]`);
      let allFilled = true;
      inputs.forEach(input => {
        const val = parseFloat(input.value);
        if (isNaN(val) || val < 0) { allFilled = false; input.style.borderColor = 'var(--color-error)'; return; }
        input.style.borderColor = '';
        // Позиция по индексу: у одинаковых названий цены не перезаписывают друг друга.
        const byIdx = req.items[Number(input.dataset.costIdx)];
        const item = byIdx || req.items.find(i => (i.itemId || i.name) === input.dataset.costItemId);
        if (item) item.cost = val;
      });
      if (!allFilled) return;
      req.done = true; req.pendingCost = false;
      // ─── Синхронизация с финучётом — по одному расходу на позицию (без дублей) ───
      syncRequestFinance(req, new Date().toISOString().slice(0, 10));
      // Сохраняем ID финзаписей в заявке для возможного удаления
      req.financeLinked = true;
      renderPurchaseModal();
      render(); // обновляем финучёт
      persistState(setStatus, true);
      return;
    }
    // Удаление заявки
    const deleteReq = e.target.closest('[data-delete-request]');
    if (deleteReq) {
      const reqId = deleteReq.dataset.deleteRequest;
      const state = getState();
      const req = state.purchaseRequests.find(r => r.id === reqId);
      if (!req) return;
      if (req.financeLinked) {
        // Удаляем связанные записи из финучёта
        const linkedIds = state.finance.entries
          .filter(e => e.meta && e.meta.requestId === reqId)
          .map(e => e.id);
        linkedIds.forEach(id => deleteFinanceEntry(id));
      }
      updateState(s => { s.purchaseRequests = s.purchaseRequests.filter(r => r.id !== reqId); });
      renderPurchaseModal();
      render(); // обновляем финучёт при удалении связанной заявки
      persistState(setStatus, true);
      return;
    }
    // Навигация базы знаний
    const kbBtn = e.target.closest('[data-kb-target]');
    if (kbBtn) {
      document.querySelectorAll('.kb-section').forEach(s => s.classList.remove('active'));
      document.querySelectorAll('[data-kb-target]').forEach(b => b.classList.remove('active'));
      const target = byId(kbBtn.dataset.kbTarget);
      if (target) target.classList.add('active');
      kbBtn.classList.add('active');
      return;
    }
  });

  // Inline-правка норм прямо в карточке (норма / расход на заезд / штук в комплекте)
  document.addEventListener('change', (e) => {
    const field = e.target.closest('[data-item-field]');
    if (!field) return;
    const value = Math.max(0, Number(field.value) || 0);
    field.value = roundSmart(value);
    updateItemField(field.dataset.id, field.dataset.itemField, value);
    rerender('Норма обновлена');
  });
}

// ─── Модал частичного брака белья ─────────────────────────
function bindLinenDamageModal() {
  const close = () => closeModal('linenDamageModal');
  byId('linenDamageClose')?.addEventListener('click', close);
  byId('linenDamageCancel')?.addEventListener('click', close);
  byId('linenDamageModal')?.addEventListener('click', (e) => { if (e.target === byId('linenDamageModal')) close(); });
  // Переключение на ручной ввод составляющей
  byId('linenDamageComponent')?.addEventListener('change', (e) => {
    const custom = e.target.value === '__custom';
    byId('linenDamageCustomWrap').hidden = !custom;
    if (custom) setTimeout(() => byId('linenDamageCustom')?.focus(), 60);
  });
  byId('linenDamageConfirm')?.addEventListener('click', async () => {
    if (!linenDamageContext) return;
    const sel = byId('linenDamageComponent').value;
    const component = sel === '__custom' ? byId('linenDamageCustom').value.trim() : sel;
    if (!component) { byId('linenDamageCustom')?.focus(); return; }
    const qty = Math.max(1, Math.round(Number(byId('linenDamageQty')?.value) || 1));
    applyLinenDamage(linenDamageContext.itemId, component, qty);
    linenDamageContext = null;
    close();
    await rerender('Брак учтён, заявка создана');
  });
}

// ─── Модал списания ────────────────────────────────────────────────────────
function bindWriteoffModal() {
  byId('writeoffModalClose')?.addEventListener('click', () => closeModal('writeoffModal'));
  byId('writeoffModalCancel')?.addEventListener('click', () => closeModal('writeoffModal'));
  byId('writeoffModal')?.addEventListener('click', (e) => { if (e.target === byId('writeoffModal')) closeModal('writeoffModal'); });
  byId('writeoffModalConfirm')?.addEventListener('click', async () => {
    if (!writeoffContext) return;
    const qty = Math.max(0.1, Number(byId('writeoffModalQty')?.value) || 1);
    applyWriteoff(writeoffContext.itemId, qty, writeoffContext.mode);
    closeModal('writeoffModal');
    writeoffContext = null;
    await rerender(writeoffContext?.mode === 'restock' ? 'Пополнено' : 'Списано');
  });
  byId('writeoffModalQty')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') byId('writeoffModalConfirm')?.click(); });
}

// ─── Удаление квартиры (подтверждение) ────────────────────────────────────
function bindDeleteApartment() {
  byId('cancelDeleteApartment')?.addEventListener('click', () => closeModal('confirmDeleteModal'));
  byId('confirmDeleteApartment')?.addEventListener('click', async () => {
    const id = getState()._pendingDeleteId;
    if (id) { deleteApartment(id); updateState(s => { delete s._pendingDeleteId; }); }
    closeModal('confirmDeleteModal');
    await rerender('Квартира удалена');
  });
}

// ─── Авто-заявка тумблер ──────────────────────────────────────────────────
function syncAutoToggleUI() {
  const on = getState().autoRequest;
  const btn = byId('autoRequestToggle');
  const lbl = byId('autoRequestLabel');
  if (btn) { btn.classList.toggle('active', on); btn.setAttribute('aria-checked', String(on)); }
  if (lbl) lbl.textContent = on ? 'Включено — авто-заявка при списании' : 'Только не одноразовые расходники';
}

function bindAutoRequest() {
  byId('autoRequestToggle')?.addEventListener('click', () => {
    toggleAutoRequest();
    syncAutoToggleUI();
    persistState(setStatus, true);
  });
}

// ─── Заявки на закупку ────────────────────────────────────────────────────
function renderPurchaseModal() {
  const state = getState();
  if (!dom.purchaseRequestsList) return;
  syncAutoToggleUI();
  dom.purchaseRequestsList.innerHTML = state.purchaseRequests.length
    ? state.purchaseRequests.map(purchaseRequestCard).join('')
    : '<div class="empty">Нет заявок.</div>';
}

// ID заявок, открытых в режиме редактирования (не сохраняется в состояние).
const editingRequests = new Set();

// Экранирование текста для атрибутов и HTML.
function escPr(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Карточка заявки в режиме редактирования: ✕ у позиций, «+ Своя позиция», цены (если заказ сделан).
function purchaseRequestEditCard(request) {
  const done = request.done === true;
  const rows = request.items.map((item, idx) => `
    <div class="purchase-cost-row pr-edit-row" data-pr-edit-row="${idx}">
      <div class="purchase-cost-name">
        <strong>${escPr(item.name)}</strong>
        <span class="small">${roundSmart(item.qty)} ${escPr(item.unit)}</span>
      </div>
      ${done ? `<div class="purchase-cost-input">
        <input type="number" inputmode="numeric" min="0" step="1" placeholder="0" class="cost-input-field pr-edit-cost"
          value="${item.cost != null && item.cost !== '' ? escPr(item.cost) : ''}" />
        <span class="cost-currency">₽</span>
      </div>` : ''}
      <button type="button" class="btn btn-secondary purchase-custom-remove" data-pr-remove-row aria-label="Удалить позицию">✕</button>
    </div>`).join('');

  return `<article class="request-card" data-pr-edit-card="${request.id}" data-pr-done="${done ? '1' : ''}">
    <div class="request-card-header">
      <div><div class="request-kind">Редактирование</div><strong style="display:block;margin-top:.45rem">${getDisplayApartmentName(request.apartmentName)}</strong></div>
      <span class="small">${new Date(request.createdAt).toLocaleString('ru-RU',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})}</span>
    </div>
    <div class="small" style="margin-bottom:.25rem;color:var(--color-text-muted)">Позиций: <span data-pr-count>${request.items.length}</span></div>
    <div>
      <button type="button" class="btn btn-secondary" data-pr-add-row="${request.id}">+ Своя позиция</button>
      <div data-pr-new-list style="margin-top:.5rem"></div>
    </div>
    <div class="list">${rows}</div>
    <div style="display:flex;gap:.6rem;margin-top:.75rem">
      <button class="btn btn-secondary" style="flex:1" data-pr-edit-cancel="${request.id}">Отмена</button>
      <button class="btn btn-primary" style="flex:1" data-pr-edit-save="${request.id}">Сохранить</button>
    </div>
  </article>`;
}

// Пересчёт «Позиций: N» в карточке редактирования.
function updateEditCount(card) {
  const n = card.querySelectorAll('.pr-edit-row').length + card.querySelectorAll('.pr-new-row').length;
  const el = card.querySelector('[data-pr-count]');
  if (el) el.textContent = String(n);
}

// Сохранение изменений заявки. Возвращает true, если сохранено.
function savePurchaseRequestEdit(reqId) {
  const state = getState();
  const req = state.purchaseRequests.find(r => r.id === reqId);
  const card = document.querySelector(`[data-pr-edit-card="${reqId}"]`);
  if (!req || !card) return false;
  const done = req.done === true;
  let ok = true;

  // Оставшиеся позиции (с возможно изменённой ценой).
  const items = [];
  card.querySelectorAll('.pr-edit-row').forEach(row => {
    const src = req.items[Number(row.dataset.prEditRow)];
    if (!src) return;
    const item = { ...src };
    if (done) {
      const input = row.querySelector('.pr-edit-cost');
      const val = parseFloat(input?.value);
      if (isNaN(val) || val < 0) { ok = false; if (input) input.style.borderColor = 'var(--color-error)'; return; }
      if (input) input.style.borderColor = '';
      item.cost = val;
    }
    items.push(item);
  });

  // Новые свои позиции.
  card.querySelectorAll('.pr-new-row').forEach(row => {
    const nameEl = row.querySelector('.purchase-custom-name');
    const qtyEl = row.querySelector('.purchase-custom-qty');
    const costEl = row.querySelector('.pr-new-cost');
    const name = (nameEl?.value || '').trim();
    if (!name) return; // пустая строка игнорируется
    const qty = Number(qtyEl?.value || 0);
    if (!(qty > 0)) { ok = false; if (qtyEl) qtyEl.style.borderColor = 'var(--color-error)'; return; }
    if (qtyEl) qtyEl.style.borderColor = '';
    const item = { itemId: '', name, unit: 'шт', qty };
    if (done) {
      const val = parseFloat(costEl?.value);
      if (isNaN(val) || val < 0) { ok = false; if (costEl) costEl.style.borderColor = 'var(--color-error)'; return; }
      if (costEl) costEl.style.borderColor = '';
      item.cost = val;
    }
    items.push(item);
  });

  if (!ok) { setStatus(done ? 'Укажи количество и цену у всех позиций' : 'У новых позиций количество должно быть больше 0'); return false; }
  if (!items.length) { setStatus('В заявке должна остаться хотя бы одна позиция'); return false; }

  req.items = items;

  // Заказ уже в финучёте — приводим связанные расходы к новому составу и ценам.
  if (done) {
    syncRequestFinance(req);
    req.financeLinked = true;
  }
  return true;
}

// Синхронизация расходов финучёта с позициями заявки (одна запись на позицию с ценой > 0).
// Существующие записи обновляются на месте (сохраняются id, дата, статус, категория),
// новые позиции добавляются, удалённые и с нулевой ценой — убираются. Повторный вызов не создаёт дублей.
function syncRequestFinance(req, defaultDate) {
  const state = getState();
  const linked = (state.finance?.entries || []).filter(e => e.meta && e.meta.requestId === req.id);
  // Дата: как у уже занесённых расходов заявки → переданная → дата создания заявки → сегодня.
  const date = linked.map(e => e.date).filter(Boolean).sort()[0]
    || defaultDate
    || (typeof req.createdAt === 'string' ? req.createdAt.slice(0, 10) : '')
    || new Date().toISOString().slice(0, 10);
  const used = new Set();
  const notesFor = (item) => `Заявка ${req.auto ? '(авто)' : ''}: ${roundSmart(item.qty)} ${item.unit}`;
  req.items.forEach(item => {
    const cost = Number(item.cost);
    if (!(cost > 0)) return;
    // Ищем незанятую запись этой же позиции (по itemId и названию).
    const ex = linked.find(e => !used.has(e.id) && (e.meta.itemId || '') === (item.itemId || '') && e.title === item.name);
    if (ex) {
      used.add(ex.id);
      ex.amount = cost;
      ex.netAmount = cost;
      ex.notes = notesFor(item);
      return;
    }
    const created = addFinanceEntry({
      apartmentId: req.apartmentId,
      type: 'expense',
      category: 'Закупка',
      title: item.name,
      amount: cost,
      date,
      source: 'manual',
      status: 'confirmed',
      notes: notesFor(item),
      meta: { requestId: req.id, itemId: item.itemId || '' },
    });
    used.add(created.id);
  });
  linked.filter(e => !used.has(e.id)).forEach(e => deleteFinanceEntry(e.id));
}

// Удаляет все расходы финучёта, связанные с заявкой.
function removeRequestFinance(reqId) {
  const linked = (getState().finance?.entries || []).filter(e => e.meta && e.meta.requestId === reqId);
  linked.forEach(e => deleteFinanceEntry(e.id));
}

function purchaseRequestCard(request) {
  if (editingRequests.has(request.id) && request.pendingCost !== true) return purchaseRequestEditCard(request);
  const done = request.done === true;
  const pending = request.pendingCost === true;
  const badgeStyle = done
    ? 'background:color-mix(in oklab,var(--color-success) 15%,transparent);color:var(--color-success)'
    : 'background:color-mix(in oklab,var(--color-error) 15%,transparent);color:var(--color-error)';

  const itemsList = request.items.map((item, idx) => {
    if (done) {
      const costStr = item.cost != null && item.cost !== '' ? `${Number(item.cost).toLocaleString('ru-RU')} ₽` : '—';
      return `<div class="line"><div><strong>${item.name}</strong><div class="small">${roundSmart(item.qty)} ${item.unit}</div></div><strong style="color:var(--color-success)">${costStr}</strong></div>`;
    }
    if (pending) {
      return `<div class="purchase-cost-row">
        <div class="purchase-cost-name">
          <strong>${item.name}</strong>
          <span class="small">${roundSmart(item.qty)} ${item.unit}</span>
        </div>
        <div class="purchase-cost-input">
          <input type="number" inputmode="numeric" min="0" step="1" placeholder="0"
            value="${item.cost || ''}"
            class="cost-input-field"
            data-cost-item="${request.id}" data-cost-item-id="${item.itemId || item.name}" data-cost-idx="${idx}" />
          <span class="cost-currency">₽</span>
        </div>
      </div>`;
    }
    return `<div class="line"><div><strong>${item.name}</strong><div class="small">Количество</div></div><strong>${roundSmart(item.qty)} ${item.unit}</strong></div>`;
  }).join('');

  const totalBlock = done
    ? (() => { const total = request.items.reduce((s,i) => s + (Number(i.cost) || 0), 0); return `<div style="display:flex;justify-content:space-between;align-items:center;margin-top:.6rem;padding-top:.6rem;border-top:1px solid color-mix(in oklab,var(--color-text) 8%,transparent)"><span class="small">Итого</span><strong style="color:var(--color-success)">${total} ₽</strong></div>`; })()
    : '';

  // Кнопка «Редактировать» — рядом с основной кнопкой внизу карточки.
  const editBtn = `<button class="btn btn-secondary" style="min-height:40px;font-weight:700" data-pr-edit="${request.id}">Редактировать</button>`;
  let actionBlock;
  if (done) {
    actionBlock = `<div style="display:flex;gap:.6rem">${editBtn}<button class="btn" style="flex:1;min-height:40px;background:color-mix(in oklab,var(--color-success) 12%,var(--color-surface));border:1px solid color-mix(in oklab,var(--color-success) 30%,transparent);color:var(--color-success);font-weight:700" data-done-request="${request.id}">✓ Заказ выполнен</button></div>`;
  } else if (pending) {
    actionBlock = `<div style="display:flex;gap:.6rem;margin-top:.75rem">
      <button class="btn btn-secondary" style="flex:1" data-cancel-cost="${request.id}">Отмена</button>
      <button class="btn btn-primary" style="flex:1;display:flex;align-items:center;justify-content:center;gap:.5rem" data-confirm-cost="${request.id}">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M20 6L9 17l-5-5"/></svg>
        Подтвердить
      </button>
    </div>`;
  } else {
    actionBlock = `<div style="display:flex;gap:.6rem">${editBtn}<button class="btn" style="flex:1;min-height:40px;background:var(--color-surface);border:1px solid color-mix(in oklab,var(--color-text) 10%,transparent);font-weight:700" data-done-request="${request.id}">Заказ сделан</button></div>`;
  }

  const badge2 = done ? '✓ Выполнено' : pending ? 'Ввод стоимости' : request.auto ? 'Авто' : 'Заявка';

  return `<article class="request-card">
    <div class="request-card-header">
      <div><div class="request-kind" style="${badgeStyle}">${badge2}</div><strong style="display:block;margin-top:.45rem">${getDisplayApartmentName(request.apartmentName)}</strong></div>
      <div style="display:flex;align-items:center;gap:.4rem;flex-shrink:0">
        <span class="small">${new Date(request.createdAt).toLocaleString('ru-RU',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})}</span>
        <button data-delete-request="${request.id}" style="background:none;border:none;cursor:pointer;padding:.2rem .35rem;border-radius:var(--radius-md);color:var(--color-text-muted);font-size:1rem;line-height:1" title="Удалить заявку" aria-label="Удалить заявку"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg></button>
      </div>
    </div>
    <div class="small" style="margin-bottom:.5rem;color:var(--color-text-muted)">Позиций: ${request.items.length}${request.financeLinked ? ' · <span style=\'color:var(--color-success)\'>✓ В финучёте</span>' : ''}</div>
    <div class="list">${itemsList}</div>
    ${totalBlock}
    <div style="margin-top:.75rem">${actionBlock}</div>
  </article>`;
}

function bindPurchaseModal() {
  byId('openNewPurchaseRequest')?.addEventListener('click', () => {
    renderNewPurchaseForm();
    openModal('newPurchaseRequestModal');
  });
  byId('closeNewPurchaseRequestModal')?.addEventListener('click', () => closeModal('newPurchaseRequestModal'));
  byId('cancelNewPurchaseRequest')?.addEventListener('click', () => closeModal('newPurchaseRequestModal'));

  dom.purchaseApartmentSelect?.addEventListener('change', () => renderNewPurchaseItems());

  // Кнопка «+ Своя позиция» — добавляет пустую строку (название + кол-во).
  byId('addCustomPurchaseRow')?.addEventListener('click', () => addCustomPurchaseRow());

  // Делегированное удаление строки своей позиции.
  byId('purchaseCustomList')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove-custom-row]');
    if (btn) btn.closest('.purchase-custom-row')?.remove();
  });

  byId('saveNewPurchaseRequest')?.addEventListener('click', async () => {
    const apartmentId = dom.purchaseApartmentSelect?.value;
    const checkboxes = document.querySelectorAll('.purchase-item-check:checked');
    const items = [...checkboxes].map(cb => {
      const qtyInput = document.querySelector(`[data-purchase-qty="${cb.dataset.itemId}"]`);
      return { itemId: cb.dataset.itemId, name: cb.dataset.itemName, unit: cb.dataset.itemUnit, qty: Number(qtyInput?.value || 1) };
    });
    // Произвольные позиции (не из списка расходников) — все строки в #purchaseCustomList с непустым названием.
    const customRows = document.querySelectorAll('#purchaseCustomList .purchase-custom-row');
    for (const row of customRows) {
      const name = (row.querySelector('.purchase-custom-name')?.value || '').trim();
      if (!name) continue;
      const qty = Number(row.querySelector('.purchase-custom-qty')?.value || 0);
      if (!(qty > 0)) {
        setStatus(`У позиции «${name}» количество должно быть больше 0`);
        row.querySelector('.purchase-custom-qty')?.focus();
        return;
      }
      items.push({ itemId: '', name, unit: 'шт', qty });
    }
    if (!items.length) { setStatus('Отметь расходники или добавь свою позицию'); return; }
    if (createPurchaseRequest(apartmentId, items)) {
      closeModal('newPurchaseRequestModal');
      renderPurchaseModal();
      await rerender('Заявка создана');
    }
  });
}

// Добавляет одну строку своей позиции в контейнер #purchaseCustomList.
function addCustomPurchaseRow() {
  const list = byId('purchaseCustomList');
  if (!list) return;
  const row = document.createElement('div');
  row.className = 'purchase-custom-row';
  row.innerHTML = `
    <label style="flex:1;min-width:160px"><span class="small">Название</span><input type="text" class="purchase-custom-name" placeholder="Например, лампочка E27" /></label>
    <label style="width:110px"><span class="small">Кол-во</span><input type="number" class="purchase-custom-qty" inputmode="numeric" min="0.1" step="0.1" value="1" /></label>
    <button type="button" class="btn btn-secondary purchase-custom-remove" data-remove-custom-row aria-label="Удалить позицию">✕</button>
  `;
  list.appendChild(row);
  row.querySelector('.purchase-custom-name')?.focus();
}

function renderNewPurchaseForm() {
  const state = getState();
  if (!dom.purchaseApartmentSelect) return;
  dom.purchaseApartmentSelect.innerHTML = state.apartments.map(a => `<option value="${a.id}">${getDisplayApartmentName(a.name)}</option>`).join('');
  // Сброс списка своих позиций при открытии формы.
  const customList = byId('purchaseCustomList');
  if (customList) customList.innerHTML = '';
  renderNewPurchaseItems();
}

function renderNewPurchaseItems() {
  const apartmentId = dom.purchaseApartmentSelect?.value;
  const state = getState();
  const apartment = state.apartments.find(a => a.id === apartmentId);
  if (!dom.purchaseItemsWrap) return;
  if (!apartment) { dom.purchaseItemsWrap.innerHTML = '<div class="empty">Выбери квартиру.</div>'; return; }
  dom.purchaseItemsWrap.innerHTML = apartment.items.map(item => {
    const needed = Math.max(0, item.par - item.stock);
    return `<div class="purchase-new-row">
      <label class="purchase-new-label">
        <input type="checkbox" class="purchase-item-check purchase-item-checkbox" data-item-id="${item.id}" data-item-name="${item.name}" data-item-unit="${item.unit}" />
        <span class="purchase-new-info">
          <strong class="purchase-new-name">${item.name}</strong>
          <span class="small purchase-new-sub">Остаток: ${roundSmart(item.stock)} / ${roundSmart(item.par)} ${item.unit}</span>
        </span>
      </label>
      <input type="number" inputmode="numeric" min="0.1" step="0.1" value="${needed > 0 ? roundSmart(needed) : 1}" data-purchase-qty="${item.id}" class="purchase-new-qty" />
    </div>`;
  }).join('');
}

// ─── Финансы ──────────────────────────────────────────────────────────────
function bindFinanceFilters() {
  const updateFilters = async () => {
    updateState((state) => {
      state.ui.finance.apartmentFilter = dom.financeApartmentFilter?.value || 'all';
      state.ui.finance.typeFilter = dom.financeTypeFilter?.value || 'all';
      state.ui.finance.dateFrom = dom.financeDateFrom?.value || '';
      state.ui.finance.dateTo = dom.financeDateTo?.value || '';
      // Сброс легаси-фильтра по месяцу, если выбран явный диапазон
      if (state.ui.finance.dateFrom || state.ui.finance.dateTo) state.ui.finance.month = '';
      state.ui.finance.showOnlyPending = dom.financeOnlyPending?.checked || false;
    });
    await rerender('Фильтры обновлены');
  };
  [dom.financeApartmentFilter, dom.financeTypeFilter, dom.financeDateFrom, dom.financeDateTo].forEach(el => el?.addEventListener('input', updateFilters));
  dom.financeOnlyPending?.addEventListener('change', updateFilters);
  dom.financeResetFilters?.addEventListener('click', async () => {
    updateState((state) => {
      state.ui.finance.apartmentFilter = 'all';
      state.ui.finance.typeFilter = 'all';
      state.ui.finance.dateFrom = '';
      state.ui.finance.dateTo = '';
      state.ui.finance.month = '';
      state.ui.finance.showOnlyPending = false;
    });
    await rerender('Фильтры сброшены');
  });

  // ─── Период на вкладке «Итоги по квартирам» (привязан к тем же dateFrom/dateTo) ───
  const summaryFrom = byId('summaryDateFrom');
  const summaryTo = byId('summaryDateTo');
  const summaryReset = byId('summaryResetPeriod');
  const applySummaryPeriod = async (from, to) => {
    updateState((state) => {
      state.ui.finance.dateFrom = from || '';
      state.ui.finance.dateTo = to || '';
      if (from || to) state.ui.finance.month = '';
    });
    // Синк видимых полей на вкладке «Финансы» (если переключится)
    if (dom.financeDateFrom) dom.financeDateFrom.value = from || '';
    if (dom.financeDateTo) dom.financeDateTo.value = to || '';
    await rerender('Период обновлён');
  };
  const onSummaryDatesInput = () => applySummaryPeriod(summaryFrom?.value || '', summaryTo?.value || '');
  summaryFrom?.addEventListener('input', onSummaryDatesInput);
  summaryFrom?.addEventListener('change', onSummaryDatesInput);
  summaryTo?.addEventListener('input', onSummaryDatesInput);
  summaryTo?.addEventListener('change', onSummaryDatesInput);
  summaryReset?.addEventListener('click', () => applySummaryPeriod('', ''));

  // Пресеты
  document.querySelectorAll('[data-summary-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = btn.getAttribute('data-summary-preset');
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const toIso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      let from = '';
      let to = '';
      if (preset === 'month') {
        from = toIso(new Date(now.getFullYear(), now.getMonth(), 1));
        to = toIso(new Date(now.getFullYear(), now.getMonth() + 1, 0));
      } else if (preset === 'prev-month') {
        from = toIso(new Date(now.getFullYear(), now.getMonth() - 1, 1));
        to = toIso(new Date(now.getFullYear(), now.getMonth(), 0));
      } else if (preset === 'ytd') {
        from = toIso(new Date(now.getFullYear(), 0, 1));
        to = toIso(now);
      }
      applySummaryPeriod(from, to);
    });
  });
}

function bindUnitEconomicsTab() {
  // Селектор квартиры: выбор → авто-перенос истёкшего периода + ререндер
  dom.unitApartmentSelect?.addEventListener('change', async (e) => {
    const aptId = e.target.value;
    updateState((state) => { state.ui.finance.unitApartmentId = aptId; });
    advanceUnitEcoReportIfNeeded(aptId);
    await rerender();
  });

  // Создание периода
  dom.unitCreateBtn?.addEventListener('click', async () => {
    const aptId = dom.unitApartmentSelect?.value;
    if (!aptId) { setStatus('Выберите квартиру'); return; }
    const startDate = dom.unitCreateStart?.value || '';
    const endDate = dom.unitCreateEnd?.value || '';
    const cadence = dom.unitCreateCadence?.value || 'monthly';
    if (!startDate || !endDate) { setStatus('Укажите даты периода'); return; }
    try {
      setUnitEcoActiveReport(aptId, { startDate, endDate, cadence });
      await rerender('Период создан');
    } catch (err) {
      setStatus('Не удалось создать: ' + (err?.message || err));
    }
  });

  // Редактирование периода (inline-prompt)
  dom.unitEditBtn?.addEventListener('click', async () => {
    const aptId = dom.unitApartmentSelect?.value;
    if (!aptId) return;
    const state = getState();
    const apt = (state.apartments || []).find(a => a.id === aptId);
    const active = apt?.unitEcoReports?.active;
    if (!active) return;
    const newStart = prompt('Начало периода (YYYY-MM-DD):', active.startDate || '');
    if (newStart === null) return;
    const newEnd = prompt('Конец периода (YYYY-MM-DD):', active.endDate || '');
    if (newEnd === null) return;
    try {
      updateUnitEcoActiveReport(aptId, { startDate: newStart.trim(), endDate: newEnd.trim() });
      await rerender('Период обновлён');
    } catch (err) {
      setStatus('Не удалось обновить: ' + (err?.message || err));
    }
  });

  // Фильтры
  const updateFilter = async (key, value) => {
    updateState((state) => {
      if (!state.ui.finance.unitFilters) state.ui.finance.unitFilters = { type: 'all', category: 'all', source: 'all', status: 'active' };
      state.ui.finance.unitFilters[key] = value;
    });
    await rerender();
  };
  dom.unitFilterType?.addEventListener('change', (e) => updateFilter('type', e.target.value));
  dom.unitFilterCategory?.addEventListener('change', (e) => updateFilter('category', e.target.value));
  dom.unitFilterSource?.addEventListener('change', (e) => updateFilter('source', e.target.value));
  dom.unitFilterStatus?.addEventListener('change', (e) => updateFilter('status', e.target.value));

  // Удаление отчёта из истории
  dom.unitHistoryList?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-unit-history-delete]');
    if (!btn) return;
    const reportId = btn.getAttribute('data-unit-history-delete');
    const aptId = dom.unitApartmentSelect?.value;
    if (!aptId || !reportId) return;
    if (!confirm('Удалить отчёт из истории?')) return;
    deleteUnitEcoHistoryReport(aptId, reportId);
    await rerender('Отчёт удалён');
  });
}

function bindFinanceModals() {
  // Открытие модалки добавления записи
  const financeEntryModalEl = document.getElementById('financeEntryModal');
  const financeEntryTitleEl = financeEntryModalEl?.querySelector('.modal-title');

  // Подсказка под селектом и список галочек: для «Все квартиры» / «Несколько квартир»
  // (только при создании новой записи).
  function updateFinanceEntryApartmentHint() {
    const isEdit = !!(financeEntryModalEl && financeEntryModalEl.dataset.editId);
    const v = dom.financeEntryApartment?.value;
    updateSplitUi('financeEntrySplitHint', 'financeEntryAptMulti', isEdit ? '' : v);
  }
  dom.financeEntryApartment?.addEventListener('change', updateFinanceEntryApartmentHint);

  function resetFinanceEntryForm() {
    if (dom.financeEntryApartment) dom.financeEntryApartment.value = currentApartment()?.id || '__all__';
    if (dom.financeEntryType) dom.financeEntryType.value = 'expense';
    if (dom.financeEntryDate) dom.financeEntryDate.value = new Date().toISOString().slice(0,10);
    if (dom.financeEntryTitle) dom.financeEntryTitle.value = '';
    if (dom.financeEntryCategory) dom.financeEntryCategory.value = '';
    if (dom.financeEntryAmount) dom.financeEntryAmount.value = '';
    if (dom.financeEntryNotes) dom.financeEntryNotes.value = '';
    updateFinanceEntryApartmentHint();
  }

  dom.financeAddEntryBtn?.addEventListener('click', () => {
    resetFinanceEntryForm();
    if (financeEntryModalEl) financeEntryModalEl.dataset.editId = '';
    if (financeEntryTitleEl) financeEntryTitleEl.textContent = 'Новая запись';
    // Групповые опции («Все» / «Несколько квартир»): в режиме создания — показываем.
    dom.financeEntryApartment?.querySelectorAll('option[value^="__"]').forEach((o) => { o.hidden = false; });
    _reopenAptDetails = false;
    updateFinanceEntryApartmentHint();
    openModal('financeEntryModal');
  });
  // Закрытие без сохранения: если пришли из детализации — возвращаемся в неё.
  const cancelFinanceEntryModal = () => {
    closeModal('financeEntryModal');
    if (financeEntryModalEl) financeEntryModalEl.dataset.editId = '';
    reopenAptDetailsIfNeeded();
  };
  dom.cancelFinanceEntry?.addEventListener('click', cancelFinanceEntryModal);
  document.getElementById('cancelFinanceEntry2')?.addEventListener('click', cancelFinanceEntryModal);
  dom.saveFinanceEntry?.addEventListener('click', async () => {
    const amount = Number(dom.financeEntryAmount?.value || 0);
    if (!amount) { setStatus('Укажите сумму'); return; }
    const editId = financeEntryModalEl?.dataset.editId || '';
    if (editId) {
      // Отмечаем ручную правку: автоматика (аренда, выплата собу, уборка, регулярный
      // платёж) такую запись больше не пересчитывает — ручная правка главнее.
      updateFinanceEntry(editId, {
        apartmentId: dom.financeEntryApartment?.value,
        type: dom.financeEntryType?.value,
        title: dom.financeEntryTitle?.value,
        amount,
        date: dom.financeEntryDate?.value,
        notes: dom.financeEntryNotes?.value,
        manualEdit: true,
      });
      if (financeEntryModalEl) financeEntryModalEl.dataset.editId = '';
      closeModal('financeEntryModal');
      await rerender('Запись обновлена');
      reopenAptDetailsIfNeeded();
      return;
    }
    const _selectedApt = dom.financeEntryApartment?.value || '';
    const _type = dom.financeEntryType?.value;
    const _status = _type === 'income' ? 'confirmed' : 'planned';
    const _commonPayload = {
      type: _type,
      category: dom.financeEntryCategory?.value,
      title: dom.financeEntryTitle?.value,
      date: dom.financeEntryDate?.value,
      notes: dom.financeEntryNotes?.value,
      source: 'manual',
      status: _status,
    };
    if (_selectedApt === '__all__' || _selectedApt === '__multi__') {
      // «Все квартиры» / «Несколько квартир»: делим сумму поровну между выбранными квартирами
      // и создаём по записи на каждую (объединены splitGroupId в meta).
      const apts = resolveSplitApartments(_selectedApt, 'financeEntryAptMulti');
      if (!apts) return;
      if (apts.length === 1) {
        addFinanceEntry({ ..._commonPayload, apartmentId: apts[0].id, amount });
        closeModal('financeEntryModal');
        await rerender('Запись добавлена');
        return;
      }
      const per = Math.round((amount / apts.length) * 100) / 100;
      let residue = Math.round((amount - per * apts.length) * 100) / 100; // копеечный остаток от округления
      const groupId = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
      apts.forEach((a, idx) => {
        // Остаток кладём в первую запись, чтобы сумма частей == введённой сумме.
        const share = idx === 0 ? Math.round((per + residue) * 100) / 100 : per;
        addFinanceEntry({
          ..._commonPayload,
          apartmentId: a.id,
          amount: share,
          meta: { splitGroupId: groupId, splitTotal: amount, splitCount: apts.length },
        });
      });
      closeModal('financeEntryModal');
      await rerender(`Запись разделена на ${apts.length} квартир`);
      return;
    }
    addFinanceEntry({
      ..._commonPayload,
      apartmentId: _selectedApt,
      amount,
    });
    closeModal('financeEntryModal');
    await rerender('Запись добавлена');
  });

  // Регулярные расходы
  const updateRecurringTitleVisibility = () => {
    const kind = dom.recurringKind?.value || 'other';
    const titleField = dom.recurringTitle?.closest('label');
    if (titleField) titleField.style.display = (kind === 'other') ? '' : 'none';
  };
  // Подсказка «Сумма будет поровну разделена…» и галочки для «Несколько квартир».
  function updateRecurringApartmentHint() {
    updateSplitUi('recurringSplitHint', 'recurringAptMulti', dom.recurringApartment?.value);
  }
  dom.recurringApartment?.addEventListener('change', updateRecurringApartmentHint);
  // ИИ-анализ финучёта — отдельное окно поверх финучёта.
  byId('financeAiAnalysisBtn')?.addEventListener('click', async () => {
    try {
      const { openAiAnalysisModal } = await import('./aiAnalysis.js?v=20261103-2');
      openAiAnalysisModal();
    } catch (err) {
      setStatus('Ошибка открытия: ' + (err?.message || err));
    }
  });

  dom.financeAddRecurringBtn?.addEventListener('click', () => {
    setRecurringModalMode(null);
    const typeSel = document.getElementById('recurringType');
    if (typeSel) typeSel.value = 'expense';
    if (dom.recurringApartment) dom.recurringApartment.value = currentApartment()?.id || '__all__';
    if (dom.recurringKind) dom.recurringKind.value = 'rent';
    if (dom.recurringTitle) dom.recurringTitle.value = '';
    if (dom.recurringCategory) dom.recurringCategory.value = '';
    if (dom.recurringAmount) dom.recurringAmount.value = '';
    if (dom.recurringDayOfMonth) dom.recurringDayOfMonth.value = '1';
    if (dom.recurringStartDate) dom.recurringStartDate.value = new Date().toISOString().slice(0,10);
    if (dom.recurringEndDate) dom.recurringEndDate.value = '';
    if (dom.recurringNotes) dom.recurringNotes.value = '';
    updateRecurringTitleVisibility();
    updateRecurringApartmentHint();
    openModal('recurringExpenseModal');
  });
  dom.recurringKind?.addEventListener('change', updateRecurringTitleVisibility);
  dom.cancelRecurringExpense?.addEventListener('click', () => closeModal('recurringExpenseModal'));
  document.getElementById('cancelRecurringExpense2')?.addEventListener('click', () => closeModal('recurringExpenseModal'));
  dom.saveRecurringExpense?.addEventListener('click', async () => {
    const amount = Number(dom.recurringAmount?.value || 0);
    if (!amount) { setStatus('Укажите сумму'); return; }
    const kind = dom.recurringKind?.value || 'other';
    if (kind === 'other' && !dom.recurringTitle?.value) { setStatus('Укажите название'); return; }
    const selectedApt = dom.recurringApartment?.value || '';
    const commonPayload = {
      kind,
      title: dom.recurringTitle?.value,
      category: dom.recurringCategory?.value,
      dayOfMonth: Number(dom.recurringDayOfMonth?.value || 1),
      startDate: dom.recurringStartDate?.value,
      endDate: dom.recurringEndDate?.value,
      notes: dom.recurringNotes?.value,
      type: document.getElementById('recurringType')?.value || 'expense',
    };
    // Режим редактирования: меняем правило (группу), прошедшие оплаты не трогаем.
    const editIds = (document.getElementById('recurringExpenseModal')?.dataset.editIds || '')
      .split(',').filter(Boolean);
    if (editIds.length) {
      let apts;
      if (selectedApt === '__all__' || selectedApt === '__multi__') {
        apts = resolveSplitApartments(selectedApt, 'recurringAptMulti');
        if (!apts) return;
      } else {
        const apt = (getState().apartments || []).find((a) => a.id === selectedApt);
        if (!apt) { setStatus('Выберите квартиру'); return; }
        apts = [apt];
      }
      updateRecurringRules({ ruleIds: editIds, apartments: apts, payload: commonPayload, amount });
      setRecurringModalMode(null);
      closeModal('recurringExpenseModal');
      await rerender('Регулярный расход изменён — прошедшие оплаты не тронуты');
      return;
    }
    if (selectedApt === '__all__' || selectedApt === '__multi__') {
      // «Все квартиры» / «Несколько квартир»: делим сумму поровну между выбранными квартирами
      // и создаём по правилу на каждую (объединены splitGroupId в meta).
      const apts = resolveSplitApartments(selectedApt, 'recurringAptMulti');
      if (!apts) return;
      if (apts.length === 1) {
        addRecurringRule({ ...commonPayload, apartmentId: apts[0].id, amount });
        closeModal('recurringExpenseModal');
        await rerender('Регулярное правило создано');
        return;
      }
      const per = Math.round((amount / apts.length) * 100) / 100;
      const residue = Math.round((amount - per * apts.length) * 100) / 100;
      const groupId = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
      apts.forEach((a, idx) => {
        const share = idx === 0 ? Math.round((per + residue) * 100) / 100 : per;
        addRecurringRule({
          ...commonPayload,
          apartmentId: a.id,
          amount: share,
          meta: { splitGroupId: groupId, splitTotal: amount, splitCount: apts.length },
        });
      });
      closeModal('recurringExpenseModal');
      await rerender(`Правило создано для ${apts.length} квартир`);
      return;
    }
    addRecurringRule({
      ...commonPayload,
      apartmentId: selectedApt,
      amount,
    });
    closeModal('recurringExpenseModal');
    await rerender('Регулярное правило создано');
  });

  // Делегированные клики по карточкам проводок и правил
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;

    if (action === 'delete-entry') {
      const id = btn.dataset.id;
      if (!id) return;
      if (!confirm('Удалить запись?')) return;
      deleteFinanceEntry(id);
      await rerender('Запись удалена');
      // Удалили из детализации — обновляем её список.
      if (btn.dataset.fromDetails === '1' && _lastAptDetails) openFinanceAptDetails(_lastAptDetails);
    }

    // Финансы: переключение режима таблицы + стрелки месяца.
    if (action === 'fin-mode-common') {
      updateState((s) => { s.ui = s.ui || {}; s.ui.finance = s.ui.finance || {}; s.ui.finance.cyclesMode = false; });
      persistState(setStatus, true).catch((e) => console.warn('[events] persistState (fin-mode-common):', e));
      await rerender('Режим: общий период');
    }
    if (action === 'fin-mode-cycles') {
      updateState((s) => {
        s.ui = s.ui || {}; s.ui.finance = s.ui.finance || {};
        s.ui.finance.cyclesMode = true;
        if (s.ui.finance.cyclesMonthOffset == null) s.ui.finance.cyclesMonthOffset = 0;
      });
      persistState(setStatus, true).catch((e) => console.warn('[events] persistState (fin-mode-cycles):', e));
      // Регенерация автосписаний на текущий открытый месяц (offset 0) уже была выполнена при открытии Финансов.
      await rerender('Режим: по циклам оплаты');
    }
    // Клик по сумме в таблице «Итоги по квартирам»: открываем модалку с детализацией доходов/расходов.
    if (action === 'fin-apt-details') {
      const aptId = btn.dataset.aptId;
      const kind = btn.dataset.kind; // 'income' | 'expense'
      const from = btn.dataset.from || '';
      const to = btn.dataset.to || '';
      const aptName = btn.dataset.aptName || '';
      if (!aptId || !kind) return;
      openFinanceAptDetails({ aptId, kind, from, to, aptName });
      return;
    }
    // Выплаты площадок: переключение месяца поступления.
    if (action === 'payout-month-prev' || action === 'payout-month-next') {
      const cur = btn.dataset.month;
      if (!/^\d{4}-\d{2}$/.test(cur || '')) return;
      const [y, m] = cur.split('-').map(Number);
      const dt = new Date(Date.UTC(y, m - 1 + (action === 'payout-month-prev' ? -1 : 1), 1));
      const next = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
      updateState((s) => {
        s.ui = s.ui || {}; s.ui.finance = s.ui.finance || {};
        s.ui.finance.payoutsMonth = next;
      });
      await rerender('Месяц выплат изменён');
      return;
    }
    // Ожидаемые выплаты площадок: отметка «Пришло» и её снятие.
    if (action === 'payout-mark' || action === 'payout-unmark') {
      const key = btn.dataset.key;
      if (!key) return;
      if (action === 'payout-mark') {
        const expected = Number(btn.dataset.net || 0);
        const input = prompt('Сколько фактически пришло, ₽?', expected.toFixed(2));
        if (input === null) return;
        const amount = Number(String(input).replace(/\s/g, '').replace(',', '.'));
        if (!Number.isFinite(amount) || amount < 0) { alert('Некорректная сумма'); return; }
        updateState((s) => {
          s.finance = s.finance || {};
          s.finance.platformPayouts = s.finance.platformPayouts || {};
          s.finance.platformPayouts[key] = { at: new Date().toISOString(), amount, expected };
        });
      } else {
        if (!confirm('Снять отметку «Пришло»?')) return;
        updateState((s) => {
          if (s.finance?.platformPayouts) delete s.finance.platformPayouts[key];
        });
      }
      persistState(setStatus, true).catch((e) => console.warn('[events] persistState (payout):', e));
      await rerender(action === 'payout-mark' ? 'Выплата отмечена' : 'Отметка снята');
      return;
    }
    // PDF-отчёт по квартире за показанный период (собирается на сервере).
    if (action === 'fin-apt-report-pdf') {
      const { aptId, from, to } = btn.dataset;
      if (!aptId || !from || !to) return;
      if (btn.disabled) return;
      btn.disabled = true;
      const prevText = btn.textContent;
      btn.textContent = '…';
      try {
        const { downloadOwnerReport } = await import('./ownerReport.js?v=20261201-2');
        await downloadOwnerReport(aptId, from, to);
        setStatus('Отчёт сформирован');
      } catch (err) {
        setStatus('Ошибка отчёта: ' + (err?.message || err));
      } finally {
        btn.disabled = false;
        btn.textContent = prevText;
      }
      return;
    }
    // Стрелки per-квартира в режиме циклов.
    if (action === 'fin-apt-cycle-prev' || action === 'fin-apt-cycle-next') {
      const aptId = btn.dataset.aptId;
      if (!aptId) return;
      const delta = action === 'fin-apt-cycle-prev' ? -1 : 1;
      updateState((s) => {
        s.ui = s.ui || {}; s.ui.finance = s.ui.finance || {};
        s.ui.finance.cyclesOffsetByApt = s.ui.finance.cyclesOffsetByApt || {};
        const cur = Number(s.ui.finance.cyclesOffsetByApt[aptId] || 0);
        s.ui.finance.cyclesOffsetByApt[aptId] = cur + delta;
      });
      persistState(setStatus, true).catch((e) => console.warn('[events] persistState (fin-apt-cycle):', e));
      await rerender('Цикл смещён');
    }

    if (action === 'edit-entry') {
      const id = btn.dataset.id;
      if (!id) return;
      const state = getState();
      const entry = state.finance?.entries?.find((e) => e.id === id);
      if (!entry) { setStatus('Запись не найдена'); return; }
      if (dom.financeEntryApartment) dom.financeEntryApartment.value = entry.apartmentId || '';
      if (dom.financeEntryType) dom.financeEntryType.value = entry.type || 'expense';
      if (dom.financeEntryTitle) dom.financeEntryTitle.value = entry.title || '';
      if (dom.financeEntryCategory) dom.financeEntryCategory.value = entry.category || '';
      if (dom.financeEntryAmount) dom.financeEntryAmount.value = String(entry.amount || '');
      if (dom.financeEntryDate) dom.financeEntryDate.value = entry.date || new Date().toISOString().slice(0,10);
      if (dom.financeEntryNotes) dom.financeEntryNotes.value = entry.notes || '';
      if (financeEntryModalEl) financeEntryModalEl.dataset.editId = id;
      if (financeEntryTitleEl) financeEntryTitleEl.textContent = 'Редактирование записи';
      // При редактировании скрываем групповые опции — они только для создания новой записи.
      dom.financeEntryApartment?.querySelectorAll('option[value^="__"]').forEach((o) => { o.hidden = true; });
      updateSplitUi('financeEntrySplitHint', 'financeEntryAptMulti', '');
      // Открыто из детализации «Итоги по квартирам»: прячем её и вернём после сохранения/отмены.
      _reopenAptDetails = btn.dataset.fromDetails === '1';
      if (_reopenAptDetails) closeModal('financeAptDetailsModal');
      openModal('financeEntryModal');
    }

    if (action === 'confirm-entry') {
      const id = btn.dataset.id;
      if (!id) return;
      updateFinanceEntryStatus(id, 'confirmed');
      await rerender('Статус обновлён');
    }

    if (action === 'delete-recurring') {
      // Общий расход на несколько квартир удаляется целиком.
      if (btn.dataset.groupId) {
        if (!confirm('Удалить регулярный расход по всем его квартирам?')) return;
        deleteRecurringGroup(btn.dataset.groupId);
        await rerender('Правило удалено');
        return;
      }
      const id = btn.dataset.id;
      if (!id) return;
      deleteRecurringRule(id);
      await rerender('Правило удалено');
    }

    if (action === 'edit-recurring') {
      // Открываем модалку регулярного расхода, заполненную текущими значениями.
      const rulesAll = getState().finance?.recurringRules || [];
      const rules = btn.dataset.groupId
        ? rulesAll.filter((r) => r.meta?.splitGroupId === btn.dataset.groupId)
        : rulesAll.filter((r) => r.id === btn.dataset.id);
      if (!rules.length) return;
      openRecurringEdit(rules);
      return;
    }

    if (action === 'toggle-recurring') {
      if (btn.dataset.groupId) {
        setRecurringGroupActive(btn.dataset.groupId, btn.dataset.active !== '1');
        await rerender('Правило обновлено');
        return;
      }
      const id = btn.dataset.id;
      if (!id) return;
      toggleRecurringRule(id);
      await rerender('Правило обновлено');
    }

    if (action === 'create-contract') {
      const bookingId = btn.dataset.bookingId;
      if (!bookingId) return;
      const orig = btn.textContent;
      btn.disabled = true; btn.textContent = 'Создаём…';
      try {
        const mod = await import('./okidoki.js');
        const r = await mod.createContract(Number(bookingId));
        setStatus('Договор создан');
        // Перетянем брони чтобы в UI обновилась ссылка
        const bookings = await fetchRealtyCalendarBookings();
        applyRealtyCalendarBookings(bookings);
        await rerender('Договор отправлен');
        if (r?.link) {
          try { await navigator.clipboard.writeText(r.link); } catch {}
        }
      } catch (err) {
        setStatus('Ошибка создания договора: ' + (err?.message || err));
        alert('Не удалось создать договор: ' + (err?.message || err) + '\n\nПроверьте: • API-ключ введён, • шаблон выбран, • сопоставлены ключевые поля. Откройте «Договоры (Okidoki)» в меню.');
      } finally {
        btn.disabled = false; btn.textContent = orig;
      }
    }

    if (action === 'copy-contract-link') {
      const link = btn.dataset.link;
      if (!link) return;
      try {
        await navigator.clipboard.writeText(link);
        setStatus('Ссылка скопирована');
      } catch (err) {
        prompt('Скопируйте ссылку:', link);
      }
    }
  });

  // Модалка детализации: кнопки «Назад» / «Закрыть» / клик по подложке.
  const _detailsModal = document.getElementById('financeAptDetailsModal');
  document.getElementById('financeAptDetailsBack')?.addEventListener('click', () => closeModal('financeAptDetailsModal'));
  document.getElementById('financeAptDetailsClose')?.addEventListener('click', () => closeModal('financeAptDetailsModal'));
  _detailsModal?.addEventListener('click', (e) => { if (e.target === _detailsModal) closeModal('financeAptDetailsModal'); });
}

// ─── Модалка детализации доходов/расходов по квартире за период ─────────────
// Выбираем записи из state.finance.entries по apartmentId + типу + дате, исключаем отменённые
// и те же источники, что в таблице (auto-owner-payout в расходах не учитывается).
// Последняя открытая детализация «Итоги по квартирам» — чтобы вернуться в неё после редактирования расхода.
let _lastAptDetails = null;
let _reopenAptDetails = false;

function reopenAptDetailsIfNeeded() {
  if (!_reopenAptDetails) return;
  _reopenAptDetails = false;
  if (_lastAptDetails) openFinanceAptDetails(_lastAptDetails);
}

// Режим модалки регулярного расхода: null — создание, массив id правил — редактирование.
function setRecurringModalMode(editIds) {
  const modal = document.getElementById('recurringExpenseModal');
  if (!modal) return;
  const editing = Array.isArray(editIds) && editIds.length > 0;
  modal.dataset.editIds = editing ? editIds.join(',') : '';
  const titleEl = modal.querySelector('.modal-title');
  const subEl = modal.querySelector('.section-head .muted');
  const saveBtn = document.getElementById('saveRecurringExpense');
  if (titleEl) titleEl.textContent = editing ? 'Редактирование регулярного расхода' : 'Регулярный расход';
  if (subEl) subEl.textContent = editing
    ? 'Изменения коснутся только предстоящих оплат — прошедшие останутся без изменений'
    : 'Автоматически появится в нужную дату каждого месяца';
  if (saveBtn) saveBtn.textContent = editing ? 'Сохранить изменения' : 'Сохранить правило';
}

// Заполнение модалки данными редактируемого правила (или группы правил на несколько квартир).
function openRecurringEdit(rules) {
  const first = rules[0];
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v ?? ''; };
  const total = rules.length > 1
    ? (Number(first.meta?.splitTotal) || rules.reduce((s, r) => s + (Number(r.amount) || 0), 0))
    : Number(first.amount) || 0;
  set('recurringType', first.type || 'expense');
  set('recurringKind', first.kind || 'other');
  set('recurringTitle', first.title || '');
  set('recurringCategory', first.category || '');
  set('recurringAmount', String(Math.round(total * 100) / 100));
  set('recurringDayOfMonth', String(first.dayOfMonth || 1));
  set('recurringStartDate', first.startDate || '');
  set('recurringEndDate', first.endDate || '');
  set('recurringNotes', first.notes || '');

  // Квартиры: одна — выбираем её; несколько — «Несколько квартир…» с галочками.
  const sel = document.getElementById('recurringApartment');
  const aptIds = new Set(rules.map((r) => r.apartmentId));
  let value = rules.length > 1 ? '__multi__' : first.apartmentId;
  if (sel && !Array.from(sel.options).some((o) => o.value === value)) value = '__multi__';
  if (sel) sel.value = value;
  const host = document.getElementById('recurringAptMulti');
  host?.querySelectorAll('input[type=checkbox]').forEach((cb) => { cb.checked = aptIds.has(cb.value); });
  updateSplitUi('recurringSplitHint', 'recurringAptMulti', value);

  const titleField = document.getElementById('recurringTitle')?.closest('label');
  if (titleField) titleField.style.display = ((first.kind || 'other') === 'other') ? '' : 'none';

  setRecurringModalMode(rules.map((r) => r.id));
  openModal('recurringExpenseModal');
}

// Подсказка под селектом квартиры и список галочек «Несколько квартир».
function updateSplitUi(hintId, multiId, value) {
  const hint = document.getElementById(hintId);
  const multi = document.getElementById(multiId);
  if (hint) {
    hint.style.display = (value === '__all__' || value === '__multi__') ? '' : 'none';
    hint.textContent = value === '__multi__'
      ? 'Отметьте квартиры — сумма будет поровну разделена между ними.'
      : 'Сумма будет поровну разделена на все квартиры.';
  }
  if (multi) multi.hidden = value !== '__multi__';
}

// Квартиры для деления суммы: все неархивные или отмеченные галочками. null — если нечего делить.
function resolveSplitApartments(value, multiId) {
  const all = (getState().apartments || []).filter((a) => !a.archived);
  let apts = all;
  if (value === '__multi__') {
    const host = document.getElementById(multiId);
    const ids = new Set([...(host?.querySelectorAll('input[type=checkbox]:checked') || [])].map((i) => i.value));
    apts = all.filter((a) => ids.has(a.id));
    if (!apts.length) { setStatus('Отметьте хотя бы одну квартиру'); return null; }
  }
  if (!apts.length) { setStatus('Нет квартир для распределения'); return null; }
  return apts;
}

function openFinanceAptDetails({ aptId, kind, from, to, aptName }) {
  _lastAptDetails = { aptId, kind, from, to, aptName };
  const body = document.getElementById('financeAptDetailsBody');
  const titleEl = document.getElementById('financeAptDetailsTitle');
  const subEl = document.getElementById('financeAptDetailsSubtitle');
  if (!body || !titleEl || !subEl) return;

  const state = getState();
  const wantType = kind === 'income' ? FINANCE_TYPES.income : FINANCE_TYPES.expense;
  const inPeriod = (d) => (!from || (d && d >= from)) && (!to || (d && d <= to));

  const entries = (state.finance?.entries || []).filter((e) => {
    if (!e || e.apartmentId !== aptId) return false;
    if (e.type !== wantType) return false;
    if (e.status === 'cancelled') return false;
    if (wantType === FINANCE_TYPES.expense && e.source === 'auto-owner-payout') return false;
    // Для RC-броней период считаем по дате заезда/выезда пересечение с [from,to]; для остальных — по entry.date.
    if (wantType === FINANCE_TYPES.income) {
      const bd = e.meta?.begin_date; const ed = e.meta?.end_date;
      if (bd && ed) {
        // Пересечение [bd, ed) с [from, to]
        if (from && ed <= from) return false;
        if (to && bd > to) return false;
        return true;
      }
    }
    return inPeriod(e.date);
  }).sort((a, b) => String(b.date).localeCompare(String(a.date)));

  const fmt = (n) => Number(n || 0).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const _MONTHS_RU = ['янв','фев','мар','апр','мая','июн','июл','авг','сен','окт','ноя','дек'];
  const fmtDate = (iso) => {
    if (!iso) return '—';
    const [y, m, d] = iso.split('-').map(Number);
    if (!y || !m || !d) return iso;
    return `${d} ${_MONTHS_RU[m - 1]} ${y}`;
  };
  const srcLabel = (s) => s === 'realtycalendar' ? 'RealtyCalendar' : s === 'recurring' ? 'Регулярный' : s === 'auto-rent' ? 'Авто-аренда' : s === 'cleaning' ? 'Уборка' : 'Вручную';

  titleEl.textContent = kind === 'expense' ? 'Расходы' : 'Доходы';
  const periodLabel = (from && to) ? `${fmtDate(from)} — ${fmtDate(to)}` : 'без периода';
  subEl.textContent = `${aptName || ''} · ${periodLabel}`;

  if (!entries.length) {
    body.innerHTML = `<div class="empty" style="padding:1.25rem;text-align:center;color:var(--color-text-muted)">Нет записей в этом периоде.</div>`;
  } else {
    // Для доходов считаем чистый итог (без комиссий) — как в сводке по квартирам.
    // Для броней с частью ночей вне периода — берём только пропорцию ночей, попавших в [from, to].
    const _nightsBetween0 = (a, b) => {
      if (!a || !b) return 0;
      const ms = new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z');
      return ms > 0 ? Math.round(ms / 86400000) : 0;
    };
    // Прибавить день к ISO-дате (YYYY-MM-DD).
    const _addDayISO = (iso) => {
      const d = new Date(iso + 'T00:00:00Z');
      d.setUTCDate(d.getUTCDate() + 1);
      return d.toISOString().slice(0, 10);
    };
    const _shareForEntry = (e) => {
      if (kind !== 'income') return 1;
      const bd = e.meta?.begin_date; const ed = e.meta?.end_date;
      if (!bd || !ed) return 1;
      const totalN = _nightsBetween0(bd, ed);
      if (totalN <= 0) return 1;
      const clipStart = from && bd < from ? from : bd;
      const clipEnd = to && ed > to ? _addDayISO(to) : ed;
      const inN = _nightsBetween0(clipStart, clipEnd);
      if (inN <= 0 || inN >= totalN) return inN >= totalN ? 1 : 0;
      return inN / totalN;
    };
    const total = entries.reduce((s, e) => {
      const base = Number((kind === 'income' && e.netAmount != null) ? e.netAmount : e.amount || 0);
      return s + base * _shareForEntry(e);
    }, 0);
    const sign = kind === 'expense' ? '−' : '+';
    const color = kind === 'expense' ? 'var(--color-error)' : 'var(--color-success)';
    // Кол-во ночей между begin_date и end_date (выездные сутки не считаем).
    const nightsBetween = (from, to) => {
      if (!from || !to) return 0;
      const a = new Date(from + 'T00:00:00Z');
      const b = new Date(to + 'T00:00:00Z');
      const ms = b - a;
      return ms > 0 ? Math.round(ms / 86400000) : 0;
    };
    // Ночи брони, попавшие внутрь расчётного периода [from, to].
    // Ночь с даты D в дату D+1 относится к D — её включаем, если from ≤ D ≤ to.
    const nightsInPeriod = (bd, ed) => {
      if (!bd || !ed) return 0;
      const clipStart = from && bd < from ? from : bd;
      const clipEnd = to && ed > to ? _addDayISO(to) : ed;
      return nightsBetween(clipStart, clipEnd);
    };
    const rows = entries.map((e) => {
      const st = STATUS_LABELS[e.status] || { label: e.status || '', cls: 'planned' };
      const title = e.title || e.category || '—';
      const cat = e.category && e.category !== e.title ? `<span class="sep">·</span><span>${e.category}</span>` : '';
      const notes = e.notes ? `<div class="finance-card-notes" style="margin-top:.25rem;color:var(--color-text-muted);font-size:var(--text-sm)">${e.notes}</div>` : '';

      // Для доходов отображаем чистую сумму (без комиссии) и цены за сутки.
      let amountBlock;
      if (kind === 'income') {
        const grossFull = Number(e.amount || 0);
        const netFull = Number(e.netAmount != null ? e.netAmount : grossFull);
        const nightsTotal = nightsBetween(e.meta?.begin_date, e.meta?.end_date);
        const nightsIn = nightsInPeriod(e.meta?.begin_date, e.meta?.end_date);
        // Если бронь целиком в периоде (либо нет дат) — показываем полную сумму.
        // Если часть ночей вне периода — карточка показывает часть, вошедшую в период.
        const isPartial = nightsTotal > 0 && nightsIn > 0 && nightsIn < nightsTotal;
        const share = isPartial ? (nightsIn / nightsTotal) : 1;
        const gross = grossFull * share;
        const net = netFull * share;
        const nights = nightsIn > 0 ? nightsIn : nightsTotal;
        const perNightNet = nightsTotal > 0 ? netFull / nightsTotal : 0;
        const perNightGross = nightsTotal > 0 ? grossFull / nightsTotal : 0;
        const showPerNight = nights > 0;
        const commissionRow = gross > net
          ? `<div class="small muted" style="margin-top:.1rem;text-align:right">Полная: ${fmt(gross)} ₽ · комиссия −${fmt(gross - net)} ₽</div>`
          : '';
        const perNightBlock = showPerNight
          ? `<div class="small muted" style="margin-top:.15rem;text-align:right">За сутки: <b style="color:var(--color-text)">${fmt(perNightNet)} ₽</b>${grossFull > netFull ? ` · полная ${fmt(perNightGross)} ₽` : ''} × ${nights}${isPartial ? ` в периоде (всего ${nightsTotal})` : ''}</div>`
          : '';
        amountBlock = `
          <div class="finance-amount ${e.type}">${sign}${fmt(net)} ₽</div>
          ${commissionRow}
          ${perNightBlock}
          <span class="finance-status ${st.cls}" style="margin-top:.2rem">${st.label}</span>
        `;
      } else {
        // Расход можно изменить или удалить прямо из детализации.
        amountBlock = `
          <div class="finance-amount ${e.type}">${sign}${fmt(e.amount)} ₽</div>
          <span class="finance-status ${st.cls}">${st.label}</span>
          <div class="finance-card-actions" style="margin-top:.3rem">
            <button class="btn-chip" type="button" data-action="edit-entry" data-id="${e.id}" data-from-details="1">Изменить</button>
            <button class="btn-chip btn-del" type="button" data-action="delete-entry" data-id="${e.id}" data-from-details="1">✕</button>
          </div>
        `;
      }

      return `<article class="finance-card ${e.type}" style="padding:.6rem .75rem;">
        <div class="finance-card-top">
          <div class="finance-card-left">
            <div class="finance-card-title">${title}</div>
            <div class="finance-card-meta">
              <span>${fmtDate(e.date)}</span>
              <span class="sep">·</span>
              <span>${srcLabel(e.source)}</span>
              ${cat}
            </div>
            ${notes}
          </div>
          <div class="finance-card-right" style="display:flex;flex-direction:column;align-items:flex-end;gap:.15rem">
            ${amountBlock}
          </div>
        </div>
      </article>`;
    }).join('');
    body.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;padding:.5rem .75rem;margin-bottom:.6rem;border-radius:var(--radius-lg);background:var(--color-surface-2);">
        <span class="small muted">Записей: ${entries.length}</span>
        <span style="font-weight:700;color:${color}">Итого: ${sign}${fmt(total)} ₽</span>
      </div>
      ${rows}
    `;
  }

  openModal('financeAptDetailsModal');
}

// ─── RealtyCalendar интеграция ──────────────────────────────────────────────
function showRcMsg(text, kind = 'info') {
  if (!dom.rcMsg) return;
  dom.rcMsg.textContent = text || '';
  dom.rcMsg.hidden = !text;
  dom.rcMsg.dataset.kind = kind;
}

async function refreshRcStatusAndLog() {
  // Подтягиваем интеграцию (agency_id, last_event_at)
  try {
    const integ = await fetchRealtyCalendarIntegration();
    updateState((s) => {
      s.integrations = s.integrations || {};
      s.integrations.realtycalendar = {
        ...(s.integrations.realtycalendar || {}),
        connected: !!integ?.agency_id,
        agencyId: integ?.agency_id ? String(integ.agency_id) : '',
        lastEventAt: integ?.last_event_at || s.integrations?.realtycalendar?.lastEventAt || null,
      };
    });
  } catch (err) {
    console.warn('[rc] fetch integration error:', err);
    showRcMsg(`Не удалось получить статус: ${err.message}`, 'error');
  }
  if (dom.rcWebhookUrl) dom.rcWebhookUrl.value = getWebhookUrl();

  // Журнал и применение свежих броней
  try {
    const [log, bookings] = await Promise.all([
      fetchRealtyCalendarLog(20),
      fetchRealtyCalendarBookings(500),
    ]);
    updateState((s) => {
      s.integrations = s.integrations || {};
      s.integrations.realtycalendar = s.integrations.realtycalendar || { connected: false, agencyId: '', lastEventAt: null };
      // Номер брони не показываем: к записи журнала добавляем даты проживания.
      const stayById = new Map((Array.isArray(bookings) ? bookings : []).map(b => [String(b.booking_id), stayRange(b.begin_date, b.end_date)]));
      s.integrations.realtycalendar.recentLog = (Array.isArray(log) ? log : []).map(r => ({ ...r, stay: r.booking_id != null ? (stayById.get(String(r.booking_id)) || '') : '' }));
    });
    const result = applyRealtyCalendarBookings(bookings) || { added: 0, updated: 0, removed: 0, skipped: 0 };
    const changed = (result.added || 0) + (result.updated || 0) + (result.removed || 0);
    if (changed > 0) {
      await rerender(`RealtyCalendar: +${result.added || 0} / ±${result.updated || 0} / -${result.removed || 0}`);
    } else {
      render();
    }
  } catch (err) {
    console.warn('[rc] refresh log/bookings error:', err);
    render();
  }
}

function bindRealtyCalendarIntegration() {
  // Открытие модалки настроек
  dom.openFinanceSettings?.addEventListener('click', () => {
    openModal('financeSettingsModal');
    if (dom.rcWebhookUrl) dom.rcWebhookUrl.value = getWebhookUrl();
    const exampleEl = byId('financeWebhookExample');
    if (exampleEl) exampleEl.textContent = buildFinanceWebhookExample();
    showRcMsg('');
    refreshRcStatusAndLog();
  });
  dom.closeFinanceSettings?.addEventListener('click', () => closeModal('financeSettingsModal'));

  // Подключение: сохранить agency_id
  dom.rcSaveBtn?.addEventListener('click', async () => {
    const raw = (dom.rcAgencyIdInput?.value || '').trim();
    const agencyId = Number(raw);
    if (!agencyId || !Number.isFinite(agencyId)) {
      showRcMsg('Укажите корректный agency_id (число).', 'error');
      return;
    }
    try {
      setStatus('Подключение RealtyCalendar...');
      showRcMsg('Подключаем...', 'info');
      await saveRealtyCalendarIntegration(agencyId);
      showRcMsg('Подключено. Теперь скопируйте URL и вставьте его в RealtyCalendar.', 'success');
      await refreshRcStatusAndLog();
      setStatus('RealtyCalendar подключён');
    } catch (err) {
      showRcMsg(`Ошибка: ${err.message}`, 'error');
      setStatus(`Ошибка: ${err.message}`);
    }
  });

  // Отключение
  dom.rcDisconnectBtn?.addEventListener('click', async () => {
    if (!confirm('Отключить RealtyCalendar? Новые брони перестанут поступать.')) return;
    try {
      setStatus('Отключение...');
      await disconnectRealtyCalendar();
      showRcMsg('Интеграция отключена.', 'info');
      await refreshRcStatusAndLog();
      setStatus('RealtyCalendar отключён');
    } catch (err) {
      showRcMsg(`Ошибка: ${err.message}`, 'error');
      setStatus(`Ошибка: ${err.message}`);
    }
  });

  // Копирование webhook URL
  dom.rcCopyWebhookBtn?.addEventListener('click', async () => {
    const url = getWebhookUrl();
    try {
      await navigator.clipboard.writeText(url);
      showRcMsg('URL скопирован в буфер обмена.', 'success');
    } catch {
      dom.rcWebhookUrl?.select?.();
      showRcMsg('Скопируйте URL вручную (Ctrl+C).', 'info');
    }
  });

  // Обновить журнал вручную
  dom.rcRefreshBtn?.addEventListener('click', async () => {
    setStatus('Обновляем журнал...');
    await refreshRcStatusAndLog();
    setStatus('Журнал обновлён');
  });

  // Кнопка «Пересинхронизировать» — выводит подробный отчёт по броням и привязке квартир
  byId('rcDiagBtn')?.addEventListener('click', async () => {
    const box = byId('rcDiagBox');
    if (!box) return;
    box.innerHTML = '<div class="empty">Загружаем…</div>';
    setStatus('Пересинхронизация…');
    try {
      const bookings = await fetchRealtyCalendarBookings(500);
      const result = applyRealtyCalendarBookings(bookings) || { added: 0, updated: 0, removed: 0, skipped: 0 };
      await rerender('Синхронизация завершена');
      // Строим отчёт
      const state = getState();
      const apartments = state.apartments || [];
      const linkedIds = new Set();
      apartments.forEach((a) => {
        const rid = a.externalIds?.realtyCalendarUnitId;
        if (rid) linkedIds.add(String(rid));
      });
      const bookingRealtyIds = new Set();
      (bookings || []).forEach((b) => { if (b.realty_id != null) bookingRealtyIds.add(String(b.realty_id)); });
      const unmatched = [...bookingRealtyIds].filter((id) => !linkedIds.has(id));
      const matched = [...bookingRealtyIds].filter((id) => linkedIds.has(id));

      const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
      const aptRows = apartments.map((a) => {
        const rid = a.externalIds?.realtyCalendarUnitId || '';
        const ok = rid && bookingRealtyIds.has(String(rid));
        const color = rid ? (ok ? 'var(--color-success)' : 'var(--color-text-muted)') : 'var(--color-error)';
        const status = rid ? (ok ? 'есть брони' : 'броней пока нет') : '— ID не указан';
        return `<div class="rc-log-row" style="padding:.4rem 0;"><span>${esc(a.name || a.id)}</span> → <code>${esc(rid || '—')}</code> <span style="color:${color};margin-left:.4rem;">${status}</span></div>`;
      }).join('') || '<div class="empty">Нет квартир.</div>';

      const unmatchedRow = unmatched.length
        ? `<div class="rc-log-row" style="padding:.4rem 0;color:var(--color-error);">Брони с realty_id, к которым не привязана ни одна квартира: <code>${unmatched.map(esc).join(', ')}</code></div>`
        : '';

      // Сырой payload последних 2 броней — чтобы увидеть какие поля передаёт RealtyCalendar (комиссия, скидки и т.д.)
      // Список броней грузится облегчённым (без полного raw_payload), поэтому полный payload
      // этих двух броней дочитываем отдельным маленьким запросом.
      const recent = (bookings || []).slice(0, 2);
      let fullRaw = new Map();
      try { fullRaw = await fetchRealtyCalendarRawPayloads(recent.map((b) => b.booking_id)); } catch (_e) { /* покажем то, что есть */ }
      const payloadBlocks = recent.map((b, i) => {
        const raw = fullRaw.get(String(b.booking_id)) ?? b.raw_payload;
        let pretty = '';
        try {
          pretty = JSON.stringify(raw ?? b, null, 2);
        } catch (_e) {
          pretty = String(raw || '');
        }
        const head = `№${i + 1} · realty_id=${esc(b.realty_id)} · amount=${esc(b.amount)} · prepayment=${esc(b.prepayment)} · status=${esc(b.status)}`;
        return `<details style="margin:.4rem 0;"><summary style="cursor:pointer;color:var(--color-text-muted);">Сырой payload брони ${head}</summary><pre style="max-height:340px;overflow:auto;background:rgba(0,0,0,.04);padding:.6rem;border-radius:8px;font-size:11px;line-height:1.4;white-space:pre-wrap;word-break:break-word;">${esc(pretty)}</pre></details>`;
      }).join('');
      const payloadSection = recent.length
        ? `<div class="rc-log-row" style="padding:.6rem 0 .25rem;color:var(--color-text-muted);"><strong>Сырые данные от RealtyCalendar (для поиска полей комиссии):</strong></div>${payloadBlocks}`
        : '';

      box.innerHTML = `
        <div class="rc-log-row" style="padding:.4rem 0;"><strong>Броней в Supabase:</strong> ${bookings.length} · уникальных realty_id: ${bookingRealtyIds.size}</div>
        <div class="rc-log-row" style="padding:.4rem 0;"><strong>Совпало по ID:</strong> ${matched.length} · <strong>Не совпало:</strong> ${unmatched.length}</div>
        <div class="rc-log-row" style="padding:.4rem 0;"><strong>Применено к финансам:</strong> +${result.added} / ±${result.updated} / -${result.removed} · <strong>Пропущено (нет привязки):</strong> ${result.skipped}</div>
        ${unmatchedRow}
        <div class="rc-log-row" style="padding:.5rem 0 .25rem;color:var(--color-text-muted);"><strong>Привязки квартир:</strong></div>
        ${aptRows}
        ${payloadSection}
      `;
      setStatus('Готово');
    } catch (err) {
      console.warn('[rc] diag error:', err);
      box.innerHTML = `<div class="empty" style="color:var(--color-error)">Ошибка: ${String(err.message || err)}</div>`;
      setStatus('Ошибка диагностики');
    }
  });
}

// ─── Синхронизация квартиры с RealtyCalendar ──────────────────────────────
let syncTargetApartmentId = null;

function setSyncMsg(text, kind = 'info') {
  const el = byId('apartmentSyncMsg');
  if (!el) return;
  el.textContent = text || '';
  el.hidden = !text;
  el.dataset.kind = kind;
}

async function openApartmentSyncModal(apartmentId) {
  syncTargetApartmentId = apartmentId;
  const state = getState();
  const apt = (state.apartments || []).find((a) => a.id === apartmentId);
  if (!apt) return;
  const input = byId('apartmentSyncInput');
  const title = byId('apartmentSyncTitle');
  if (title) title.textContent = `Синхронизация: ${getDisplayApartmentName(apt.name)}`;
  if (input) {
    input.value = apt?.externalIds?.realtyCalendarUnitId || '';
    setTimeout(() => input.focus(), 30);
  }
  setSyncMsg('');
  openModal('apartmentSyncModal');
}

function closeApartmentSyncModal() {
  syncTargetApartmentId = null;
  closeModal('apartmentSyncModal');
}

// Сохранение realty_id из модалки и из легаси-блока (если остался)
function bindApartmentRealtyId() {
  // Старый блок «Параметры квартиры» — сохраняем в правильное место externalIds
  const legacySave = async () => {
    const apt = currentApartment();
    if (!apt) return;
    const raw = (dom.apartmentRealtyId?.value || '').trim();
    const next = raw === '' ? '' : String(Number(raw) || raw);
    updateState((state) => {
      const a = (state.apartments || []).find((x) => x.id === apt.id);
      if (!a) return;
      if (!a.externalIds) a.externalIds = {};
      a.externalIds.realtyCalendarUnitId = next;
    });
    try {
      const bookings = await fetchRealtyCalendarBookings(500);
      applyRealtyCalendarBookings(bookings);
    } catch (err) {
      console.warn('[rc] apply on realtyId save error:', err);
    }
    await rerender(next ? 'ID объекта сохранён' : 'ID объекта очищен');
  };
  dom.saveApartmentRealtyId?.addEventListener('click', legacySave);
  dom.apartmentRealtyId?.addEventListener('change', legacySave);

  // Цена уборки квартиры — read-only паттерн: сохранить → readonly + кнопка «Редактировать»
  const saveCleaningPrice = async () => {
    const apt = currentApartment();
    if (!apt) return;
    const val = Number(dom.apartmentCleaningPrice.value || 0);
    updateState((state) => {
      const a = (state.apartments || []).find((x) => x.id === apt.id);
      if (!a) return;
      a.cleaningPrice = val > 0 ? val : 0;
    });
    try {
      const bookings = await fetchRealtyCalendarBookings(500);
      applyRealtyCalendarBookings(bookings);
    } catch (err) {
      console.warn('[cleaning] apply on cleaningPrice save error:', err);
    }
    await rerender(val > 0 ? 'Цена уборки сохранена' : 'Цена уборки очищена');
  };
  dom.apartmentCleaningPriceSaveBtn?.addEventListener('click', saveCleaningPrice);

  // Спальные места — база для дефолтной нормы белья (sleepingCapacity × 3).
  const saveSleepingCapacity = async () => {
    const apt = currentApartment();
    if (!apt) return;
    const val = Math.max(0, Math.trunc(Number(dom.apartmentSleepingCapacity?.value || 0)));
    updateState((state) => {
      const a = (state.apartments || []).find((x) => x.id === apt.id);
      if (!a) return;
      a.sleepingCapacity = val;
    });
    await rerender(val > 0 ? 'Спальные места сохранены' : 'Спальные места очищены');
  };
  dom.apartmentSleepingCapacitySaveBtn?.addEventListener('click', saveSleepingCapacity);
  dom.apartmentSleepingCapacity?.addEventListener('change', saveSleepingCapacity);

  // ─── Спальные места и резерв (новый блок) ───
  const addBed = (type) => {
    const apt = currentApartment();
    if (!apt) return;
    updateState((state) => {
      const a = (state.apartments || []).find((x) => x.id === apt.id);
      if (!a) return;
      if (!Array.isArray(a.beds)) a.beds = [];
      a.beds.push({ type: type === 'single' ? 'single' : 'double' });
    });
    rerender('Спальное место добавлено');
  };
  dom.apartmentBedsAddSingle?.addEventListener('click', () => addBed('single'));
  dom.apartmentBedsAddDouble?.addEventListener('click', () => addBed('double'));

  // Автосписание позиций, которые стали неактуальными после изменения спальных мест.
  async function autoRetireIrrelevant(aptId) {
    try {
      const { retireIrrelevantForApt } = await import('./linen.js');
      const { findApartmentById } = await import('./state.js');
      const fresh = findApartmentById(aptId);
      if (!fresh) return 0;
      return await retireIrrelevantForApt(aptId, fresh);
    } catch (err) {
      console.warn('[events] autoRetireIrrelevant error:', err);
      return 0;
    }
  }

  // Делегированный click/change на список: удаление и смена типа конкретной кровати.
  dom.apartmentBedsList?.addEventListener('click', async (e) => {
    const btn = e.target?.closest?.('[data-bed-remove-idx]');
    if (!btn) return;
    const idx = Number(btn.getAttribute('data-bed-remove-idx'));
    const apt = currentApartment();
    if (!apt || !Number.isFinite(idx)) return;
    updateState((state) => {
      const a = (state.apartments || []).find((x) => x.id === apt.id);
      if (!a || !Array.isArray(a.beds)) return;
      a.beds.splice(idx, 1);
    });
    const retired = await autoRetireIrrelevant(apt.id);
    rerender(retired > 0 ? `Спальное место удалено. Автосписано позиций: ${retired}` : 'Спальное место удалено');
  });
  dom.apartmentBedsList?.addEventListener('change', async (e) => {
    const sel = e.target?.closest?.('[data-bed-type-idx]');
    if (!sel) return;
    const idx = Number(sel.getAttribute('data-bed-type-idx'));
    const val = sel.value === 'single' ? 'single' : 'double';
    const apt = currentApartment();
    if (!apt || !Number.isFinite(idx)) return;
    updateState((state) => {
      const a = (state.apartments || []).find((x) => x.id === apt.id);
      if (!a || !Array.isArray(a.beds) || !a.beds[idx]) return;
      a.beds[idx].type = val;
    });
    const retired = await autoRetireIrrelevant(apt.id);
    rerender(retired > 0 ? `Тип сменён. Автосписано позиций: ${retired}` : 'Тип спального места изменён');
  });

  // Кнопка «Сохранить» в блоке спальных мест — просто перерисовка с подтверждением (состояние уже сохраняется при каждом действии).
  dom.apartmentBedsSaveBtn?.addEventListener('click', () => rerender('Параметры спальных мест сохранены'));

  // Модалка резерва.
  const openReserveModal = () => {
    const apt = currentApartment();
    if (!apt) return;
    const r = apt.linenReserve || {};
    if (dom.apartmentReservePillow)  dom.apartmentReservePillow.value  = Number(r.pillow   || 0) > 0 ? String(r.pillow)   : '';
    if (dom.apartmentReserveBedS)    dom.apartmentReserveBedS.value    = Number(r.bed_s    || 0) > 0 ? String(r.bed_s)    : '';
    if (dom.apartmentReserveBedFull) dom.apartmentReserveBedFull.value = Number(r.bed_full || 0) > 0 ? String(r.bed_full) : '';
    if (dom.apartmentReserveTowel)   dom.apartmentReserveTowel.value   = Number(r.towel    || 0) > 0 ? String(r.towel)    : '';
    openModal('apartmentReserveModal');
  };
  const closeReserveModal = () => closeModal('apartmentReserveModal');
  dom.apartmentBedsReserveBtn?.addEventListener('click', openReserveModal);
  dom.apartmentReserveClose?.addEventListener('click', closeReserveModal);
  dom.apartmentReserveCancel?.addEventListener('click', closeReserveModal);
  dom.apartmentReserveSave?.addEventListener('click', async () => {
    const apt = currentApartment();
    if (!apt) return;
    const pillow   = Math.max(0, Math.trunc(Number(dom.apartmentReservePillow?.value   || 0)));
    const bed_s    = Math.max(0, Math.trunc(Number(dom.apartmentReserveBedS?.value     || 0)));
    const bed_full = Math.max(0, Math.trunc(Number(dom.apartmentReserveBedFull?.value  || 0)));
    const towel    = Math.max(0, Math.trunc(Number(dom.apartmentReserveTowel?.value    || 0)));
    updateState((state) => {
      const a = (state.apartments || []).find((x) => x.id === apt.id);
      if (!a) return;
      a.linenReserve = { pillow, bed_s, bed_full, towel };
    });
    closeReserveModal();
    await rerender('Резерв сохранён');
  });
  dom.apartmentCleaningPriceEditBtn?.addEventListener('click', () => {
    // Переводим в режим редактирования
    if (dom.apartmentCleaningPrice) {
      dom.apartmentCleaningPrice.removeAttribute('readonly');
      dom.apartmentCleaningPrice.focus();
    }
    if (dom.apartmentCleaningPriceEditBtn) dom.apartmentCleaningPriceEditBtn.hidden = true;
    if (dom.apartmentCleaningPriceSaveBtn) dom.apartmentCleaningPriceSaveBtn.hidden = false;
  });

  // Система учёта: переключение — сразу показываем/прячем нужные поля.
  dom.apartmentBusinessModel?.addEventListener('change', () => {
    const model = dom.apartmentBusinessModel.value === 'trust' ? 'trust' : 'sublease';
    if (dom.apartmentTrustShareRow) dom.apartmentTrustShareRow.hidden = (model !== 'trust');
    if (dom.apartmentRentScheduleRow) dom.apartmentRentScheduleRow.hidden = (model !== 'sublease');
    if (dom.apartmentRentAmountRow) dom.apartmentRentAmountRow.hidden = (model !== 'sublease');
  });

  // Кнопка «Сохранить» в блоке «Система» — сохраняет все поля разом.
  const saveBusinessModel = async () => {
    const apt = currentApartment();
    if (!apt) return;
    const model = dom.apartmentBusinessModel?.value === 'trust' ? 'trust' : 'sublease';
    const share = Math.min(100, Math.max(0, Number(dom.apartmentTrustShare?.value || 0)));
    const paymentDayRaw = Math.trunc(Number(dom.apartmentPaymentDay?.value || 0));
    const paymentDay = Math.min(31, Math.max(0, paymentDayRaw));
    const rentSchedule = dom.apartmentRentSchedule?.value === 'prepay' ? 'prepay' : 'postpay';
    const rentAmount = Math.max(0, Number(dom.apartmentRentAmount?.value || 0));
    updateState((state) => {
      const a = (state.apartments || []).find((x) => x.id === apt.id);
      if (!a) return;
      a.businessModel = model;
      a.trustShare = model === 'trust' ? share : 0;
      a.paymentDay = paymentDay;
      // Тип оплаты и стоимость аренды — только для субаренды.
      if (model === 'sublease') {
        a.rentSchedule = rentSchedule;
        a.rentAmount = rentAmount;
      } else {
        // Для ДУ чистим, чтобы не сбивало логику.
        a.rentAmount = 0;
        a.rentSchedule = 'postpay';
      }
    });
    // Перегенерировать автосписания аренды/выплаты собственнику.
    try {
      const { regenerateAutoRentEntries } = await import('./finance.js');
      regenerateAutoRentEntries(apt.id);
    } catch (e) { console.warn('[auto-rent] regen:', e?.message || e); }
    await rerender('Настройки сохранены');
  };
  dom.apartmentBusinessModelSaveBtn?.addEventListener('click', saveBusinessModel);

  // Открытие модалки синхронизации по клику на кнопку в карточке квартиры
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-sync-apartment]');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    openApartmentSyncModal(btn.dataset.syncApartment);
  });

  // Открытие модалки «Параметры объекта» по клику «Настроить» на карточке квартиры.
  // Делаем эту квартиру активной (чтобы поля в модалке показывали её данные), затем открываем модалку.
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-configure-apartment]');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    const targetId = btn.dataset.configureApartment;
    // Переключаем активную квартиру, если нужно, и перерисовываем — это подтянет в модалку данные этой квартиры.
    if (getState().activeApartmentId !== targetId) {
      updateState((s) => { s.activeApartmentId = targetId; });
      await rerender('Квартира переключена');
    }
    // Имя квартиры в подзаголовке модалки
    const apt = currentApartment();
    const sub = byId('apartmentParamsSub');
    if (sub) sub.textContent = apt ? getDisplayApartmentName(apt.name) : 'Параметры квартиры';
    openModal('apartmentParamsModal');
  });

  // Закрытие модалки «Параметры объекта».
  byId('apartmentParamsClose')?.addEventListener('click', () => closeModal('apartmentParamsModal'));
  byId('apartmentParamsModal')?.addEventListener('click', (e) => {
    if (e.target === byId('apartmentParamsModal')) closeModal('apartmentParamsModal');
  });

  // Закрытие
  byId('apartmentSyncClose')?.addEventListener('click', closeApartmentSyncModal);
  byId('apartmentSyncCancelBtn')?.addEventListener('click', closeApartmentSyncModal);

  // Сохранение ID из модалки
  byId('apartmentSyncSaveBtn')?.addEventListener('click', async () => {
    if (!syncTargetApartmentId) return;
    const input = byId('apartmentSyncInput');
    const raw = (input?.value || '').trim();
    if (!raw) {
      setSyncMsg('Введите ID объекта.', 'error');
      return;
    }
    const idNum = Number(raw);
    if (!Number.isFinite(idNum) || idNum <= 0 || !/^\d+$/.test(raw)) {
      setSyncMsg('ID неверный. Должно быть целое положительное число.', 'error');
      return;
    }
    const targetId = syncTargetApartmentId;
    setSyncMsg('Сохраняем и проверяем брони…', 'info');
    try {
      // 1. Сохраняем ID в правильное место в state
      updateState((state) => {
        const a = (state.apartments || []).find((x) => x.id === targetId);
        if (!a) return;
        if (!a.externalIds) a.externalIds = {};
        a.externalIds.realtyCalendarUnitId = String(idNum);
      });

      // 2. Подтягиваем все брони пользователя из Supabase
      let bookings = [];
      try {
        bookings = await fetchRealtyCalendarBookings(500);
      } catch (err) {
        console.warn('[rc] fetch after sync save:', err);
      }

      // 3. Считаем, сколько броней совпадает с введённым realty_id
      const idStr = String(idNum);
      const matching = (bookings || []).filter((b) => String(b.realty_id) === idStr);
      const activeMatching = matching.filter((b) => b.status !== 'canceled' && b.status !== 'deleted');

      // 4. Применяем брони к финансам (создаём/обновляем записи)
      let applyResult = { added: 0, updated: 0, removed: 0, skipped: 0 };
      try {
        applyResult = applyRealtyCalendarBookings(bookings) || applyResult;
      } catch (err) {
        console.warn('[rc] apply after sync save:', err);
      }

      // 5. Сохраняем state + ререндер
      await rerender('ID объекта сохранён');

      // 6. Показываем точную диагностику в модалке
      if (matching.length === 0) {
        setSyncMsg(
          `ID сохранён. Но для realty_id=${idStr} в RealtyCalendar пока нет броней. ` +
          `Создайте новую бронь в RC — она автоматически появится в финансах.`,
          'info'
        );
      } else {
        const parts = [];
        if (applyResult.added) parts.push(`добавлено ${applyResult.added}`);
        if (applyResult.updated) parts.push(`обновлено ${applyResult.updated}`);
        if (applyResult.removed) parts.push(`удалено ${applyResult.removed}`);
        const detail = parts.length ? ` (${parts.join(', ')})` : '';
        setSyncMsg(
          `Готово. Найдено броней по этому ID: ${matching.length}, активных: ${activeMatching.length}${detail}. ` +
          `Откройте «Финансовый учёт» — должны появиться доходы.`,
          'success'
        );
        // Закрываем модалку через 2.5 сек, чтобы пользователь успел прочитать
        setTimeout(() => closeApartmentSyncModal(), 2500);
      }
    } catch (err) {
      console.warn('[sync] save error:', err);
      setSyncMsg('Ошибка сохранения. Попробуйте ещё раз.', 'error');
    }
  });

  // Enter в поле — срабатывает как Сохранить
  byId('apartmentSyncInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') byId('apartmentSyncSaveBtn')?.click();
  });
}

// ─── Аккордеоны (универсальные) ────────────────────────────────────────────
function bindAccordions() {
  document.addEventListener('click', (e) => {
    const trigger = e.target.closest('[data-toggle-target]');
    if (!trigger) return;
    const targetId = trigger.dataset.toggleTarget;
    const body = byId(targetId);
    if (!body) return;
    const isOpen = body.classList.contains('open');
    body.classList.toggle('open', !isOpen);
    trigger.setAttribute('aria-expanded', String(!isOpen));
    const chevron = trigger.querySelector('.accordion-chevron');
    chevron?.classList.toggle('open', !isOpen);
  });
}

// ─── Публичный init ───────────────────────────────────────────────────────
let __eventsBound = false;
export function bindEvents() {
  if (__eventsBound) {
    console.warn('[events] bindEvents() called twice — ignored to prevent duplicate listeners');
    return;
  }
  __eventsBound = true;
  bindDrawers();
  bindTheme();
  bindSectionNav();
  bindDrawerModals();
  bindHistory();
  bindApartmentSearch();
  bindApartmentParams();
  bindQuickActions();
  bindSettings();
  bindItemCards();
  bindWriteoffModal();
  bindLinenDamageModal();
  bindDeleteApartment();
  bindAutoRequest();
  bindPurchaseModal();
  // Самолечение: чистим возможные дубли realtycalendar-записей при старте.
  try {
    const removed = dedupeFinanceEntriesByExternalId();
    if (removed > 0) { persistState(setStatus, true); }
  } catch (e) { console.warn('[events] dedupe on init:', e?.message || e); }
  bindFinanceFilters();
  bindUnitEconomicsTab();
  bindFinanceModals();
  bindRealtyCalendarIntegration();
  bindApartmentRealtyId();
  bindAccordions();
  updateState((state) => { if (!state.ui.finance.month) state.ui.finance.month = monthKey(new Date()); });
  bindAuth();
  // — Новые разделы: брони, инструкции для гостей, чаты, настройки бота.
  //   передаём всегда актуальный state через getState() (обёртка).
  try {
    bindGuestBotEvents({ get apartments() { return getState().apartments || []; } });
  } catch (e) { console.warn('[events] bindGuestBotEvents:', e?.message || e); }
  try {
    bindMaidsEvents({
      get apartments() { return getState().apartments || []; },
      get managerSettings() { return getState().managerSettings || {}; },
    });
  } catch (e) { console.warn('[events] bindMaidsEvents:', e?.message || e); }
}

// ─── Auth UI ──────────────────────────────────────────────────────────────
// Все обработчики работают на ОДНОМ наборе элементов внутри auth-dropdown.
// Никаких дублирующих блоков в drawer больше нет.

function authReadFields() {
  return {
    email: dom.authBarEmail?.value?.trim() ?? '',
    password: dom.authBarPassword?.value ?? '',
  };
}

function authValidate(email, password) {
  if (!email) return 'Введите email.';
  if (!/^[^@]+@[^@]+\.[^@]+$/.test(email)) return 'Неверный формат email.';
  if (!password) return 'Введите пароль.';
  if (password.length < 6) return 'Пароль минимум 6 символов.';
  return null;
}

function authSetLoading(on) {
  [dom.authBarSignIn, dom.authBarSignUp].forEach((btn) => {
    if (btn) btn.disabled = on;
  });
}

function clearPasswordInputs() {
  if (dom.authBarPassword) dom.authBarPassword.value = '';
}

function closeAuthDropdown() {
  if (dom.authDropdown) dom.authDropdown.hidden = true;
  if (dom.authCornerBtn) dom.authCornerBtn.setAttribute('aria-expanded', 'false');
}

function openAuthDropdown() {
  if (dom.authDropdown) dom.authDropdown.hidden = false;
  if (dom.authCornerBtn) dom.authCornerBtn.setAttribute('aria-expanded', 'true');
  // Авто-фокус на email
  setTimeout(() => dom.authBarEmail?.focus(), 60);
}

async function doSignIn() {
  const { email, password } = authReadFields();
  const err = authValidate(email, password);
  if (err) { setAuthMsg(err, 'error'); return; }
  authSetLoading(true);
  setAuthMsg('Выполняется вход...');
  try {
    const { error } = await signInWithEmail(email, password);
    if (error) {
      const msg = error.message && (error.message.includes('Invalid login') || error.message.includes('invalid_credentials'))
        ? 'Неверный email или пароль.'
        : `Ошибка: ${error.message || error}`;
      setAuthMsg(msg, 'error');
    } else {
      setAuthMsg('Вход выполнен', 'success');
      clearPasswordInputs();
      // Закрываем dropdown — дальше всё подхватит onAuthStateChange в app.js
      closeAuthDropdown();
    }
  } catch (e) {
    setAuthMsg(`Сетевая ошибка: ${e?.message || e}`, 'error');
  } finally {
    authSetLoading(false);
  }
}

async function doSignUp() {
  const { email, password } = authReadFields();
  const consentCheckbox = document.getElementById('authBarConsentPersonal');
  const err = authValidate(email, password);
  if (err) { setAuthMsg(err, 'error'); return; }

  // ─── Consent gate: обязательное согласие на ПДн для регистрации ─────────────
  if (!consentCheckbox?.checked) {
    setAuthMsg('Для регистрации отметьте согласие с политикой конфиденциальности.', 'error');
    return;
  }

  authSetLoading(true);
  setAuthMsg('Создаём аккаунт...');
  try {
    // Предварительно загружаем версию политики
    await loadActivePolicy();
    const activePolicy = getConsentStatus().activePolicy;
    if (!activePolicy) {
      setAuthMsg('Не удалось загрузить политику. Попробуйте ещё раз.', 'error');
      return;
    }

    const { user, session, error } = await signUpWithEmail(email, password);
    if (error) {
      const msg = error.message && (error.message.includes('already registered') || error.message.includes('already exists'))
        ? 'Этот email уже зарегистрирован. Попробуйте войти.'
        : `Ошибка: ${error.message || error}`;
      setAuthMsg(msg, 'error');
      return;
    }
    if (session) {
      setAuthMsg('Аккаунт создан, выполняется вход...', 'success');
      clearPasswordInputs();
      closeAuthDropdown();
      // Записываем consent в БД сразу после signup
      try {
        await submitConsent({
          categories:    { analytics: false, marketing: false, functional: false },
          personalData:  true,
          policyVersion: activePolicy.version,
        });
      } catch (ce) {
        console.warn('[authBar] submitConsent after signup failed:', ce);
      }
    } else if (user && !user.confirmed_at) {
      setAuthMsg(`Аккаунт создан. Проверьте почту ${email} для подтверждения. Согласие будет записано при первом входе.`, 'success');
    } else {
      setAuthMsg('Аккаунт создан', 'success');
      clearPasswordInputs();
    }
  } catch (e) {
    setAuthMsg(`Сетевая ошибка: ${e?.message || e}`, 'error');
  } finally {
    authSetLoading(false);
  }
}

// ─── Смена пароля (модалка «Настройки») ────────────────────────────────────

/** Сообщение под формой смены пароля. kind: 'error' | 'success' | 'info' */
function setPwdMsg(text, kind = 'info') {
  const el = byId('pwdMsg');
  if (!el) return;
  if (!text) { el.hidden = true; el.textContent = ''; el.removeAttribute('data-kind'); return; }
  el.textContent = text;
  el.dataset.kind = kind;
  el.hidden = false;
}

/** Очищает поля пароля, снимает «показать пароли» и убирает сообщение. */
function resetPasswordForm() {
  ['pwdCurrent', 'pwdNew1', 'pwdNew2'].forEach((id) => {
    const el = byId(id);
    if (el) { el.value = ''; el.type = 'password'; }
  });
  const show = byId('pwdShow');
  if (show) show.checked = false;
  setPwdMsg('');
}

/**
 * Валидирует форму и меняет пароль.
 * Порядок проверок: заполненность → длина ≥8 → совпадение повторов → отличие от текущего.
 * Проверка самого текущего пароля выполняется на сервере (changePassword).
 */
async function doChangePassword() {
  const btn = byId('pwdSubmit');
  const current = byId('pwdCurrent')?.value || '';
  const next1 = byId('pwdNew1')?.value || '';
  const next2 = byId('pwdNew2')?.value || '';

  if (!current) { setPwdMsg('Введите текущий пароль.', 'error'); byId('pwdCurrent')?.focus(); return; }
  if (!next1 || !next2) { setPwdMsg('Заполните оба поля нового пароля.', 'error'); byId(next1 ? 'pwdNew2' : 'pwdNew1')?.focus(); return; }
  if (next1.length < 8) { setPwdMsg('Новый пароль должен быть не короче 8 символов.', 'error'); byId('pwdNew1')?.focus(); return; }
  if (next1 !== next2) { setPwdMsg('Новые пароли не совпадают.', 'error'); byId('pwdNew2')?.focus(); return; }
  if (next1 === current) { setPwdMsg('Новый пароль совпадает с текущим. Придумайте другой.', 'error'); byId('pwdNew1')?.focus(); return; }

  const prevLabel = btn?.textContent;
  if (btn) { btn.disabled = true; btn.textContent = 'Меняем…'; }
  setPwdMsg('Проверяем текущий пароль…', 'info');

  try {
    const { ok, error } = await changePassword(current, next1);
    if (!ok) { setPwdMsg(error || 'Не удалось сменить пароль.', 'error'); return; }
    resetPasswordForm();
    setPwdMsg('Пароль изменён. Сеанс сохранён — выходить не нужно.', 'success');
    setStatus('Пароль изменён');
  } catch (e) {
    setPwdMsg(`Ошибка: ${e?.message || e}`, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = prevLabel || 'Сменить пароль'; }
  }
}

async function doSignOut() {
  // 1) Запускаем signOut() в фоне (не await'им) — supabase.auth.signOut() может виснуть
  //    если есть кеш connection cloudflare. Нам важно очистить UI сразу.
  signOutUser().catch((e) => console.warn('[auth] signOut bg error:', e));

  // 2) Очищаем UI немедленно (не ждём эмиссии SIGNED_OUT).
  try {
    if (typeof window.__gy_handleSignOut === 'function') {
      await window.__gy_handleSignOut();
    }
  } catch (e) {
    setAuthMsg(`Ошибка выхода: ${e?.message || e}`, 'error');
  }
}

function bindAuth() {
  // ─── Главная кнопка-слово ────────────────────────────────────────────────
  // Поведение зависит от текущего состояния (signed-in / signed-out).
  // Состояние определяется по наличию класса .signed-in на кнопке (выставляется в render.js).
  dom.authCornerBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    const signedIn = dom.authCornerBtn.classList.contains('signed-in');
    if (signedIn) {
      // Вошёл → клик по "Выход" сразу разлогинивает
      doSignOut();
    } else {
      // Гость → клик по "Меню" открывает/закрывает dropdown
      const isOpen = dom.authDropdown && !dom.authDropdown.hidden;
      if (isOpen) closeAuthDropdown();
      else openAuthDropdown();
    }
  });

  // Закрытие dropdown по клику вне его
  document.addEventListener('click', (e) => {
    if (!dom.authDropdown || dom.authDropdown.hidden) return;
    if (dom.authCorner && !dom.authCorner.contains(e.target)) {
      closeAuthDropdown();
    }
  });

  // Esc → закрыть dropdown
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && dom.authDropdown && !dom.authDropdown.hidden) {
      closeAuthDropdown();
    }
  });

  // Кнопки внутри dropdown
  dom.authBarSignIn?.addEventListener('click', () => doSignIn());
  dom.authBarSignUp?.addEventListener('click', () => doSignUp());

  // Показать/скрыть пароль
  dom.authBarToggle?.addEventListener('click', () => {
    const inp = dom.authBarPassword;
    if (!inp) return;
    inp.type = inp.type === 'password' ? 'text' : 'password';
  });

  // Enter в полях → войти
  [dom.authBarEmail, dom.authBarPassword].forEach((inp) => {
    inp?.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSignIn(); });
  });

  // ─── Гостевой экран входа ───
  const gateEmail = document.getElementById('gateEmail');
  const gatePwd = document.getElementById('gatePassword');
  const gateMsg = document.getElementById('gateMsg');
  const gateSignIn = document.getElementById('gateSignIn');
  const gateSignUp = document.getElementById('gateSignUp');
  const gateToggle = document.getElementById('gateTogglePwd');

  function setGateMsg(text, kind = '') {
    if (!gateMsg) return;
    gateMsg.textContent = text || '';
    gateMsg.classList.remove('error', 'success');
    if (kind) gateMsg.classList.add(kind);
  }
  function gateBusy(on) {
    [gateSignIn, gateSignUp].forEach((b) => { if (b) b.disabled = on; });
  }
  function gateValidate(email, password) {
    if (!email || !/.+@.+\..+/.test(email)) return 'Укажите корректный email.';
    if (!password || password.length < 6) return 'Пароль минимум 6 символов.';
    return null;
  }
  // Сетевая ошибка (нет связи с сервером), а не отказ сервера.
  const GATE_NET_MSG = 'Нет связи с сервером. Возможно, мобильный интернет работает по «белым спискам» — подключитесь к Wi‑Fi.';
  function isNetworkError(e) {
    if (!e) return false;
    if (e.name === 'AuthRetryableFetchError' || e.status === 0) return true;
    return /failed to fetch|load failed|networkerror|network request failed|timeout/i.test(String(e.message || e));
  }
  // Ограничение ожидания: если сервер не отвечает, не висим бесконечно.
  function withTimeout(promise, ms) {
    return Promise.race([
      promise,
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms)),
    ]);
  }
  async function gateDoSignIn() {
    const email = (gateEmail?.value || '').trim();
    const password = gatePwd?.value || '';
    const err = gateValidate(email, password);
    if (err) { setGateMsg(err, 'error'); return; }
    gateBusy(true);
    setGateMsg('Выполняется вход...');
    try {
      const { user, session, error } = await withTimeout(signInWithEmail(email, password), 20000);
      if (error) {
        const msg = isNetworkError(error)
          ? GATE_NET_MSG
          : error.message && (error.message.includes('Invalid login') || error.message.includes('invalid_credentials'))
            ? 'Неверный email или пароль.'
            : `Ошибка: ${error.message || error}`;
        setGateMsg(msg, 'error');
      } else {
        setGateMsg('Вход выполнен', 'success');
        if (gatePwd) gatePwd.value = '';
        try {
          const authed = user || session?.user;
          if (authed) {
            document.body.classList.remove('is-guest');
            if (typeof window.__gy_bootstrapForSignedInUser === 'function') {
              await window.__gy_bootstrapForSignedInUser(authed);
            }
            // Consent запускаем ФОНОМ после bootstrap — не блокирует вход
            Promise.resolve().then(() => checkConsentAfterAuth()).catch((ce) => {
              console.warn('[gate] consent check failed:', ce);
            });
          }
        } catch (bootErr) {
          console.warn('[gate] manual bootstrap failed:', bootErr);
        }
      }
    } catch (e) {
      setGateMsg(isNetworkError(e) ? GATE_NET_MSG : `Сетевая ошибка: ${e?.message || e}`, 'error');
    } finally { gateBusy(false); }
  }
  async function gateDoSignUp() {
    const email = (gateEmail?.value || '').trim();
    const password = gatePwd?.value || '';
    const consentCheckbox = document.getElementById('gateConsentPersonal');
    const err = gateValidate(email, password);
    if (err) { setGateMsg(err, 'error'); return; }

    // ─── Consent gate: для регистрации — обязательное согласие на ПДн ────────
    if (!consentCheckbox?.checked) {
      setGateMsg('Для регистрации отметьте согласие с политикой конфиденциальности.', 'error');
      return;
    }

    gateBusy(true);
    setGateMsg('Создаём аккаунт...');
    try {
      // Загружаем актуальную версию политики ЗАРАНЕЕ (до signup),
      // чтобы зафиксировать версию, которую юзер видел в момент регистрации.
      await loadActivePolicy();
      const activePolicy = getConsentStatus().activePolicy;
      if (!activePolicy) {
        setGateMsg('Не удалось загрузить политику. Попробуйте ещё раз.', 'error');
        return;
      }

      const { user, session, error } = await signUpWithEmail(email, password);
      if (error) {
        const msg = error.message && (error.message.includes('already registered') || error.message.includes('already exists'))
          ? 'Этот email уже зарегистрирован. Попробуйте войти.'
          : `Ошибка: ${error.message || error}`;
        setGateMsg(msg, 'error');
        return;
      }

      // Если есть активная сессия — сразу записываем consent в БД на текущего user_id.
      if (session) {
        setGateMsg('Аккаунт создан, выполняется вход...', 'success');
        if (gatePwd) gatePwd.value = '';
        try {
          await submitConsent({
            categories:    { analytics: false, marketing: false, functional: false },
            personalData:  true,
            policyVersion: activePolicy.version,
          });
        } catch (ce) {
          console.warn('[gate] submitConsent after signup failed:', ce);
          // Не блокируем вход — опекун checkConsentAfterAuth повторит попытку модалкой
        }
      } else if (user && !user.confirmed_at) {
        setGateMsg(`Аккаунт создан. Проверьте почту ${email} для подтверждения. Согласие будет записано при первом входе.`, 'success');
      } else {
        setGateMsg('Аккаунт создан', 'success');
      }
    } catch (e) {
      setGateMsg(`Сетевая ошибка: ${e?.message || e}`, 'error');
    } finally { gateBusy(false); }
  }

  // Ссылка «Политика конфиденциальности» в gate
  document.getElementById('gateOpenPolicy')?.addEventListener('click', (e) => {
    e.preventDefault();
    showPolicyModal();
  });
  // Аналогично в authBar dropdown (компактном вводе)
  document.getElementById('authBarOpenPolicy')?.addEventListener('click', (e) => {
    e.preventDefault();
    showPolicyModal();
  });
  gateSignIn?.addEventListener('click', gateDoSignIn);
  gateSignUp?.addEventListener('click', gateDoSignUp);
  gateToggle?.addEventListener('click', () => {
    if (!gatePwd) return;
    gatePwd.type = gatePwd.type === 'password' ? 'text' : 'password';
  });
  [gateEmail, gatePwd].forEach((inp) => {
    inp?.addEventListener('keydown', (e) => { if (e.key === 'Enter') gateDoSignIn(); });
  });
}
