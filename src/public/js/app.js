'use strict';

(function initHomeDecorClient() {
  function getCsrfToken() {
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute('content') || '' : '';
  }

  function showToast(message, type) {
    let region = document.getElementById('toast-region');
    if (!region) {
      region = document.createElement('div');
      region.id = 'toast-region';
      region.className = 'toast-region';
      region.setAttribute('aria-live', 'polite');
      document.body.appendChild(region);
    }
    const toast = document.createElement('div');
    toast.className = 'toast' + (type === 'error' ? ' toast-error' : type === 'success' ? ' toast-success' : '');
    toast.textContent = message;
    region.appendChild(toast);
    window.setTimeout(function removeToast() {
      toast.remove();
    }, 3600);
  }

  async function apiRequest(url, options) {
    const opts = options || {};
    const headers = Object.assign(
      {
        Accept: 'application/json',
        'X-CSRF-Token': getCsrfToken(),
      },
      opts.headers || {}
    );
    if (opts.body && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await window.fetch(url, {
      method: opts.method || 'GET',
      headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      credentials: 'same-origin',
    });
    const data = await res.json().catch(function fallbackJson() {
      return {};
    });
    if (!res.ok) {
      const err = new Error(data.message || 'Yêu cầu thất bại (' + res.status + ')');
      err.status = res.status;
      err.code = data.code || 'REQUEST_FAILED';
      throw err;
    }
    return data;
  }

  function persistFlashToast(message, type) {
    try {
      window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message, type: type || 'success' }));
    } catch (_) {}
  }

  function updateCartBadge(totalUnits) {
    if (typeof totalUnits !== 'number') return;
    const badge = document.getElementById('nav-cart-count');
    if (badge) badge.textContent = String(totalUnits);
    const mobileBadge = document.getElementById('nav-cart-count-mobile');
    if (mobileBadge) mobileBadge.textContent = String(totalUnits);
    document.querySelectorAll('.cart-pill').forEach(function pulsePill(pill) {
      pill.classList.remove('is-pulsing');
      void pill.offsetWidth;
      pill.classList.add('is-pulsing');
      window.setTimeout(function clearPulse() { pill.classList.remove('is-pulsing'); }, 450);
    });
  }

  function broadcastCartSync() {
    try {
      window.localStorage.setItem('hds_cart_sync', String(Date.now()));
    } catch (_) {}
  }

  function syncCartBadgeFromServer() {
    if (document.body.getAttribute('data-authenticated') !== 'true') return;
    if (!document.getElementById('nav-cart-count') && !document.getElementById('nav-cart-count-mobile')) return;
    window.fetch('/api/v1/cart', {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    })
      .then(function onRes(r) { return r.ok ? r.json() : null; })
      .then(function onData(data) {
        if (data && data.cart && typeof data.cart.totalUnits === 'number') {
          const cur = document.getElementById('nav-cart-count');
          const curVal = cur ? Number.parseInt(cur.textContent, 10) : -1;
          if (curVal !== data.cart.totalUnits) {
            const b1 = document.getElementById('nav-cart-count');
            const b2 = document.getElementById('nav-cart-count-mobile');
            if (b1) b1.textContent = String(data.cart.totalUnits);
            if (b2) b2.textContent = String(data.cart.totalUnits);
          }
        }
      })
      .catch(function ignoreSyncErr() {});
  }

  // BFCache guard: never show frozen pre-checkout / pre-payment / stale operational pages on Back button
  const TRANSACTIONAL_PATH_RE = /^\/(cart|gio-hang|checkout|thanh-toan|orders|don-hang|tai-khoan|account|admin|shipper|driver|auth)(\/|$)/i;
  window.addEventListener('pageshow', function onPageShow(ev) {
    if (ev.persisted) {
      if (TRANSACTIONAL_PATH_RE.test(window.location.pathname)) {
        window.location.reload();
        return;
      }
      syncCartBadgeFromServer();
    } else if (/^\/(orders|don-hang)\/[^/]+$/i.test(window.location.pathname) && /\/(checkout|thanh-toan)/i.test(document.referrer || '')) {
      broadcastCartSync();
      syncCartBadgeFromServer();
    }
    const chkBtn = document.getElementById('checkout-submit-btn');
    if (chkBtn && chkBtn.getAttribute('data-submitting') === '1') {
      chkBtn.disabled = false;
      chkBtn.removeAttribute('data-submitting');
      const origLabel = chkBtn.getAttribute('data-original-label');
      if (origLabel) chkBtn.textContent = origLabel;
    }
  });
  document.addEventListener('visibilitychange', function onVisChange() {
    if (!document.hidden) syncCartBadgeFromServer();
  });
  window.addEventListener('storage', function onCrossTabStorage(ev) {
    if (ev.key === 'hds_cart_sync') syncCartBadgeFromServer();
  });

  // Double-submit lock for Checkout, Login, and Register SSR forms
  document.querySelectorAll('form[data-checkout-form], form[action="/auth/login"], form[action="/auth/register"]').forEach(function lockSsrForm(f) {
    f.addEventListener('submit', function onSsrSubmit(ev) {
      const btn = f.querySelector('button[type="submit"]');
      if (!btn) return;
      if (btn.getAttribute('data-submitting') === '1') {
        ev.preventDefault();
        return;
      }
      btn.setAttribute('data-submitting', '1');
      if (!btn.getAttribute('data-original-label')) btn.setAttribute('data-original-label', btn.textContent || '');
      btn.disabled = true;
      btn.textContent = f.hasAttribute('data-checkout-form') ? 'Đang tạo đơn hàng...' : 'Đang xử lý...';
    });
  });

  // Clear cross-account UI state on logout
  document.querySelectorAll('form[action="/auth/logout"]').forEach(function bindLogoutCleanup(f) {
    f.addEventListener('submit', function clearUiState() {
      try {
        window.sessionStorage.removeItem('hds_admin_active_tab');
        window.sessionStorage.removeItem('hds_shipper_active_tab');
        window.sessionStorage.removeItem('hds_driver_active_tab');
        window.sessionStorage.removeItem('hds_account_active_tab');
        window.sessionStorage.removeItem('hds_admin_scroll_top');
        window.localStorage.setItem('hds_cart_sync', String(Date.now()));
      } catch (_) {}
    });
  });

  function redirectUnauthenticatedToLogin() {
    showToast('Vui lòng đăng nhập để thêm sản phẩm vào giỏ hàng.', 'error');
    const nextPath = window.location.pathname + (window.location.search || '');
    const target =
      nextPath && nextPath.startsWith('/') && !nextPath.startsWith('/auth/')
        ? '/auth/login?next=' + encodeURIComponent(nextPath)
        : '/auth/login';
    window.setTimeout(function redirectLogin() {
      window.location.href = target;
    }, 650);
  }

  // Global delegated click actions (strict CSP: zero inline onclick)
  document.addEventListener('click', async function onGlobalClick(ev) {
    const btn = ev.target.closest('[data-action]');
    if (!btn) return;

    const action = btn.getAttribute('data-action');
    try {
      if (action === 'add-to-cart') {
        if (document.body.getAttribute('data-authenticated') === 'false') {
          redirectUnauthenticatedToLogin();
          return;
        }
        const productId = btn.getAttribute('data-product-id');
        const qtyInputId = btn.getAttribute('data-qty-input');
        let quantity = 1;
        if (qtyInputId) {
          const inp = document.getElementById(qtyInputId);
          if (inp) quantity = Number.parseInt(inp.value, 10) || 1;
        }
        btn.disabled = true;
        const data = await apiRequest('/api/v1/cart/items', {
          method: 'POST',
          body: { productId, quantity },
        });
        updateCartBadge(data.cart ? data.cart.totalUnits : 0);
        broadcastCartSync();
        showToast('Đã thêm sản phẩm vào giỏ hàng.', 'success');
      } else if (action === 'add-combo-to-cart') {
        if (document.body.getAttribute('data-authenticated') === 'false') {
          redirectUnauthenticatedToLogin();
          return;
        }
        const comboId = btn.getAttribute('data-combo-id');
        btn.disabled = true;
        const data = await apiRequest('/api/v1/cart/combos', {
          method: 'POST',
          body: { comboId },
        });
        updateCartBadge(data.cart ? data.cart.totalUnits : 0);
        broadcastCartSync();
        showToast('Đã thêm trọn bộ Combo vào giỏ hàng.', 'success');
      } else if (action === 'cart-qty') {
        const itemId = btn.getAttribute('data-item-id');
        const mode = btn.getAttribute('data-mode');
        btn.disabled = true;
        await apiRequest('/api/v1/cart/items/' + encodeURIComponent(itemId), {
          method: 'PATCH',
          body: { mode },
        });
        broadcastCartSync();
        window.location.reload();
      } else if (action === 'cart-qty-set') {
        const itemId = btn.getAttribute('data-item-id');
        const qtyInput = document.querySelector('input[data-qty-item-id="' + itemId + '"]');
        const rawQty = qtyInput ? qtyInput.value.trim() : '';
        const quantity = /^\d+$/.test(rawQty) ? Number.parseInt(rawQty, 10) : Number.NaN;
        if (!Number.isInteger(quantity) || quantity < 0) {
          showToast('Vui lòng nhập số lượng là số nguyên không âm.', 'error');
          if (qtyInput) qtyInput.focus();
          return;
        }
        btn.disabled = true;
        await apiRequest('/api/v1/cart/items/' + encodeURIComponent(itemId), {
          method: 'PATCH',
          body: { mode: 'update', quantity },
        });
        broadcastCartSync();
        window.location.reload();
      } else if (action === 'admin-toggle-product-delete') {
        const productId = btn.getAttribute('data-product-id');
        const nextDeleted = btn.getAttribute('data-next-deleted') === 'true';
        btn.disabled = true;
        await apiRequest('/api/v1/admin/products/' + encodeURIComponent(productId) + '/soft-delete', {
          method: 'POST',
          body: { isDeleted: nextDeleted },
        });
        showToast(nextDeleted ? 'Đã ẩn mềm SKU khỏi danh mục.' : 'Đã khôi phục SKU.', 'success');
        window.location.reload();
      } else if (action === 'cart-remove-item') {
        const itemId = btn.getAttribute('data-item-id');
        btn.disabled = true;
        await apiRequest('/api/v1/cart/items/' + encodeURIComponent(itemId), {
          method: 'DELETE',
        });
        broadcastCartSync();
        window.location.reload();
      } else if (action === 'cart-remove-combo') {
        const instanceId = btn.getAttribute('data-combo-instance-id');
        btn.disabled = true;
        await apiRequest('/api/v1/cart/combos/' + encodeURIComponent(instanceId), {
          method: 'DELETE',
        });
        broadcastCartSync();
        window.location.reload();
      } else if (action === 'cancel-order') {
        const orderId = btn.getAttribute('data-order-id');
        btn.disabled = true;
        await apiRequest('/api/v1/orders/' + encodeURIComponent(orderId) + '/cancel', {
          method: 'POST',
          body: {},
        });
        showToast('Đã hủy đơn hàng và hoàn tồn kho.', 'success');
        window.location.reload();
      } else if (action === 'print-order') {
        window.print();
      } else if (action === 'reorder-items') {
        const rawItems = btn.getAttribute('data-reorder-items') || '[]';
        const parsed = JSON.parse(rawItems);
        if (!Array.isArray(parsed) || parsed.length === 0) {
          showToast('Không có sản phẩm hợp lệ để đặt lại.', 'error');
          return;
        }
        btn.disabled = true;
        let addedCount = 0;
        let lastCart = null;
        for (const it of parsed) {
          if (!it || !it.productId) continue;
          const res = await apiRequest('/api/v1/cart/items', {
            method: 'POST',
            body: { productId: it.productId, quantity: Math.max(1, Number(it.quantity) || 1) },
          });
          addedCount += 1;
          if (res && res.cart) lastCart = res.cart;
        }
        if (lastCart) updateCartBadge(lastCart.totalUnits);
        broadcastCartSync();
        showToast('Đã thêm lại ' + addedCount + ' sản phẩm vào giỏ hàng.', 'success');
        window.setTimeout(function goCart() { window.location.href = '/gio-hang'; }, 700);
      } else if (action === 'sim-shipper-next' || action === 'sim-shipper-reset') {
        const tracker = btn.closest('[data-shipper-tracker]');
        if (!tracker) return;
        const baseStep = Number(tracker.getAttribute('data-base-step')) || 1;
        const curStep = Number(tracker.getAttribute('data-current-step')) || baseStep;
        const nextStep = action === 'sim-shipper-reset' ? baseStep : Math.min(4, curStep + 1);
        tracker.setAttribute('data-current-step', String(nextStep));
        const stageTexts = [
          '',
          'Đã tiếp nhận tại Kho TP.HCM (mô phỏng)',
          'Đang phân loại tại Trung tâm Tân Bình (mô phỏng)',
          'Shipper demo đang trên tuyến giao đến bạn (mô phỏng)',
          'Đã giao hàng thành công — biên nhận Demo (mô phỏng)',
        ];
        const statusEl = tracker.querySelector('[data-shipper-status-text]');
        if (statusEl) statusEl.textContent = stageTexts[nextStep] || stageTexts[1];
        tracker.querySelectorAll('[data-shipper-step]').forEach(function markStep(el) {
          const idx = Number(el.getAttribute('data-shipper-step')) || 0;
          el.classList.toggle('is-done', idx < nextStep || nextStep === 4);
          el.classList.toggle('is-active', idx === nextStep && nextStep < 4);
        });
        tracker.querySelectorAll('[data-shipper-node]').forEach(function markNode(el) {
          const idx = Number(el.getAttribute('data-shipper-node')) || 0;
          el.classList.toggle('is-reached', idx <= nextStep);
        });
        const pin = tracker.querySelector('[data-shipper-pin]');
        if (pin) {
          const positions = { 1: '60', 2: '220', 3: '380', 4: '540' };
          pin.setAttribute('cx', positions[nextStep] || '60');
        }
        const bar = tracker.querySelector('[data-shipper-progress-line]');
        if (bar) {
          const x2s = { 1: '60', 2: '220', 3: '380', 4: '540' };
          bar.setAttribute('x2', x2s[nextStep] || '60');
        }
        showToast(
          action === 'sim-shipper-reset'
            ? 'Đã đặt lại tiến trình mô phỏng về trạng thái đơn.'
            : 'Đã mô phỏng chuyển sang chặng ' + nextStep + '/4 (Demo).',
          'success'
        );
      } else if (action === 'admin-drain-outbox') {
        btn.disabled = true;
        const data = await apiRequest('/api/v1/admin/outbox/drain', { method: 'POST', body: {} });
        showToast('Đã xử lý ' + (data.processed ? data.processed.length : 0) + ' sự kiện Outbox.', 'success');
        window.location.reload();
      } else if (action === 'admin-expire-payos') {
        btn.disabled = true;
        const data = await apiRequest('/api/v1/admin/orders/expire-payos', { method: 'POST', body: {} });
        showToast('Đã quét hết hạn ' + (data.expiredCount || 0) + ' đơn PayOS.', 'success');
        window.location.reload();
      } else if (action === 'admin-replay-dlq') {
        const outboxId = btn.getAttribute('data-outbox-id');
        btn.disabled = true;
        await apiRequest('/api/v1/admin/outbox/' + encodeURIComponent(outboxId) + '/replay', {
          method: 'POST',
          body: {},
        });
        showToast('Đã đưa sự kiện DEAD_LETTER về hàng chờ PENDING.', 'success');
        window.location.reload();
      } else if (action === 'admin-purge-uploads') {
        btn.disabled = true;
        const data = await apiRequest('/api/v1/admin/studio/purge-expired-uploads', {
          method: 'POST',
          body: {},
        });
        showToast('Đã dọn ' + (data.purgedCount || 0) + ' ảnh phòng hết hạn TTL.', 'success');
      } else if (action === 'admin-load-reconciliation') {
        btn.disabled = true;
        const fromEl = document.getElementById('recon-filter-from');
        const toEl = document.getElementById('recon-filter-to');
        const qs = new URLSearchParams();
        if (fromEl && fromEl.value) qs.set('from', fromEl.value + 'T00:00:00.000+07:00');
        if (toEl && toEl.value) qs.set('to', toEl.value + 'T23:59:59.999+07:00');
        const csvLink = document.getElementById('recon-csv-link');
        if (csvLink) {
          const csvQs = new URLSearchParams(qs);
          csvQs.set('format', 'csv');
          csvLink.setAttribute('href', '/api/v1/admin/reconciliation/report?' + csvQs.toString());
        }
        const reportUrl = '/api/v1/admin/reconciliation/report' + (qs.toString() ? '?' + qs.toString() : '');
        const report = await apiRequest(reportUrl);
        const panel = document.getElementById('admin-reconciliation-panel');
        if (panel) {
          panel.textContent = '';
          const summary = document.createElement('p');
          summary.textContent =
            'Tổng đơn: ' +
            report.totals.orderCount +
            ' | Gross: ' +
            report.totals.grossOrderVolumeVnd +
            ' VND | Net Settled: ' +
            report.totals.netSettledRevenueVnd +
            ' VND | Ngoại lệ chưa xử lý: ' +
            report.totals.unresolvedExceptionCount +
            ' | Trạng thái Live: ' +
            report.financeLiveQualificationStatus;
          panel.appendChild(summary);

          if (Array.isArray(report.exceptions) && report.exceptions.length > 0) {
            report.exceptions.forEach(function renderExc(ex) {
              const row = document.createElement('div');
              row.className = 'card';
              const meta = document.createElement('p');
              meta.className = 'mono';
              meta.textContent =
                ex.orderCode +
                ' · ' +
                ex.reconciliationStatus +
                ' · ' +
                ex.finalAmountVnd +
                ' VND';
              row.appendChild(meta);
              if (ex.reconciliationStatus !== 'RESOLVED') {
                const form = document.createElement('form');
                form.className = 'form-grid admin-resolve-recon-form';
                form.setAttribute('data-order-id', ex.orderId);
                const inp = document.createElement('input');
                inp.type = 'text';
                inp.name = 'resolutionNote';
                inp.className = 'input';
                inp.value = 'Finance E2E verified manual reconciliation';
                inp.required = true;
                const submit = document.createElement('button');
                submit.type = 'submit';
                submit.className = 'btn btn-primary btn-sm';
                submit.textContent = 'Xác nhận RESOLVED';
                form.appendChild(inp);
                form.appendChild(submit);
                form.addEventListener('submit', async function onResolveSubmit(subEv) {
                  subEv.preventDefault();
                  try {
                    await apiRequest('/api/v1/admin/reconciliation/' + encodeURIComponent(ex.orderId) + '/resolve', {
                      method: 'POST',
                      body: { resolutionNote: inp.value.trim() },
                    });
                    showToast('Đã đóng ngoại lệ đối soát ' + ex.orderCode + ' -> RESOLVED.', 'success');
                    btn.click();
                  } catch (resErr) {
                    showToast(resErr.message, 'error');
                  }
                });
                row.appendChild(form);
              }
              panel.appendChild(row);
            });
          } else {
            const okMsg = document.createElement('p');
            okMsg.className = 'muted';
            okMsg.textContent = 'Không có ngoại lệ đối soát cần xử lý thủ công.';
            panel.appendChild(okMsg);
          }
        }
        showToast('Đã tải báo cáo đối soát tài chính.', 'success');
      } else if (action === 'admin-edit-category') {
        const raw = btn.getAttribute('data-category-json');
        const cat = raw ? JSON.parse(raw) : null;
        const form = document.getElementById('admin-category-form');
        if (cat && form) {
          document.getElementById('cat-edit-mode').value = 'update';
          document.getElementById('admin-category-form-title').textContent = 'Cập nhật danh mục: ' + cat.id;
          const idEl = document.getElementById('cat-id');
          idEl.value = cat.id;
          idEl.readOnly = true;
          document.getElementById('cat-slug').value = cat.slug || '';
          document.getElementById('cat-name').value = cat.name || '';
          document.getElementById('cat-desc').value = cat.description || '';
          document.getElementById('cat-submit-btn').textContent = 'Lưu cập nhật danh mục';
          document.getElementById('cat-cancel-edit').classList.remove('hidden');
          form.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      } else if (action === 'admin-edit-product') {
        const raw = btn.getAttribute('data-product-json');
        const prod = raw ? JSON.parse(raw) : null;
        const form = document.getElementById('admin-product-form');
        if (prod && form) {
          document.getElementById('prod-edit-mode').value = 'update';
          document.getElementById('admin-product-form-title').textContent = 'Cập nhật sản phẩm SKU: ' + prod.id;
          const idEl = document.getElementById('prod-id');
          idEl.value = prod.id;
          idEl.readOnly = true;
          document.getElementById('prod-sku').value = prod.sku || '';
          document.getElementById('prod-name').value = prod.name || '';
          document.getElementById('prod-slug').value = prod.slug || '';
          document.getElementById('prod-cat').value = prod.categoryId || '';
          document.getElementById('prod-type').value = prod.productType || '';
          document.getElementById('prod-style').value = prod.style || '';
          document.getElementById('prod-price').value = prod.priceVnd || '';
          document.getElementById('prod-len').value = prod.lengthCm || '';
          document.getElementById('prod-depth').value = prod.depthCm || '';
          document.getElementById('prod-height').value = prod.heightCm || '';
          document.getElementById('prod-color').value = prod.colorHex || '#7C5128';
          document.getElementById('prod-material').value = prod.material || '';
          document.getElementById('prod-desc').value = prod.description || '';
          const stockWrap = document.getElementById('prod-stock-field');
          if (stockWrap) stockWrap.classList.remove('hidden');
          const stockEl = document.getElementById('prod-stock');
          if (stockEl) {
            stockEl.value = String(prod.stockQuantity !== undefined && prod.stockQuantity !== null ? prod.stockQuantity : 0);
            stockEl.disabled = true;
          }
          const stockLabel = document.getElementById('prod-stock-label');
          if (stockLabel) stockLabel.textContent = 'Tồn hiện tại (chỉ đọc — chỉnh +/- bên dưới)';
          document.getElementById('prod-submit-btn').textContent = 'Lưu cập nhật SKU';
          document.getElementById('prod-cancel-edit').classList.remove('hidden');
          form.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      } else if (action === 'privacy-export') {
        btn.disabled = true;
        const doc = await apiRequest('/api/v1/auth/privacy-export');
        const out = document.getElementById('privacy-export-output');
        if (out) {
          out.classList.remove('hidden');
          out.textContent = JSON.stringify(
            {
              exportedAt: doc.exportedAt,
              legalFrameworkRef: doc.legalFrameworkRef,
              role: doc.profile ? doc.profile.role : null,
              consentCount: Array.isArray(doc.consentHistory) ? doc.consentHistory.length : 0,
              ordersCount: Array.isArray(doc.ordersSummary) ? doc.ordersSummary.length : 0,
              roomDraftsCount: Array.isArray(doc.roomDrafts) ? doc.roomDrafts.length : 0,
              uploadedRoomsCount: Array.isArray(doc.uploadedRooms) ? doc.uploadedRooms.length : 0,
            },
            null,
            2
          );
        }
        showToast('Đã xuất bản sao dữ liệu cá nhân (DSAR).', 'success');
      } else if (action === 'privacy-export-download') {
        btn.disabled = true;
        const doc = await apiRequest('/api/v1/auth/privacy-export');
        const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json;charset=utf-8' });
        const blobUrl = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = 'homedecor-dsar-export.json';
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.URL.revokeObjectURL(blobUrl);
        showToast('Đã tải tệp DSAR JSON đầy đủ.', 'success');
      }
    } catch (err) {
      if (err.status === 401) {
        redirectUnauthenticatedToLogin();
      } else {
        showToast(err.message || 'Có lỗi xảy ra.', 'error');
      }
    } finally {
      btn.disabled = false;
    }
  });

  // Wall Fit Check interactive form on Product Detail
  const wallFitForm = document.getElementById('wall-fit-form');
  if (wallFitForm) {
    const modeSelect = document.getElementById('fit-room-mode');
    const customFields = document.getElementById('fit-custom-fields');
    if (modeSelect && customFields) {
      modeSelect.addEventListener('change', function toggleCustomRoom() {
        if (modeSelect.value === 'CUSTOM') {
          customFields.classList.remove('hidden');
        } else {
          customFields.classList.add('hidden');
        }
      });
    }

    wallFitForm.addEventListener('submit', async function onWallFitSubmit(ev) {
      ev.preventDefault();
      const output = document.getElementById('wall-fit-result');
      const productLengthCm = Number(wallFitForm.getAttribute('data-length-cm'));
      const productDepthCm = Number(wallFitForm.getAttribute('data-depth-cm'));
      const mode = modeSelect ? modeSelect.value : 'STANDARD_2BR';

      let roomPayload;
      if (mode === 'CUSTOM') {
        roomPayload = {
          wallLengthCm: Number(document.getElementById('fit-wall-cm').value),
          roomDepthCm: Number(document.getElementById('fit-depth-cm').value),
        };
      } else {
        roomPayload = { preset: mode };
      }

      try {
        const data = await apiRequest('/api/v1/studio/fit-check', {
          method: 'POST',
          body: {
            productLengthCm,
            productDepthCm,
            room: roomPayload,
          },
        });
        const FIT_LABELS_VI = {
          IDEAL: 'Lý tưởng',
          COMPACT: 'Gọn gàng',
          TIGHT: 'Hơi chật',
          OVERSIZED: 'Quá khổ',
          SPACIOUS: 'Rộng rãi',
          COMFORTABLE: 'Thoải mái',
          BLOCKED: 'Cản lối đi',
          FIT: 'Vừa vặn',
        };
        if (output) {
          output.textContent = '';
          const p1 = document.createElement('p');
          p1.textContent =
            'Tỷ lệ chiếm tường: ' +
            data.wallRatio.percent.toFixed(1) +
            '% (' +
            (FIT_LABELS_VI[data.wallRatio.status] || data.wallRatio.status) +
            ') · Lối đi còn lại: ' +
            data.walkway.clearanceCm +
            ' cm (' +
            (FIT_LABELS_VI[data.walkway.status] || data.walkway.status) +
            ')';
          const p2 = document.createElement('p');
          p2.className = 'muted';
          p2.textContent = data.disclaimer;
          output.appendChild(p1);
          output.appendChild(p2);
          if (Array.isArray(data.warnings) && data.warnings.length > 0) {
            const p3 = document.createElement('p');
            p3.className = 'badge badge-amber';
            p3.textContent = 'Cảnh báo: ' + data.warnings.map((w) => w.code).join(', ');
            output.appendChild(p3);
          }
        }
        showToast('Đã tính toán độ phù hợp không gian.', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }

  // Admin inventory adjustment forms
  document.querySelectorAll('.admin-stock-form').forEach(function bindStockForm(form) {
    form.addEventListener('submit', async function onStockSubmit(ev) {
      ev.preventDefault();
      const productId = form.getAttribute('data-product-id');
      const deltaInput = form.querySelector('input[name="deltaQuantity"]');
      const noteInput = form.querySelector('input[name="note"]');
      try {
        await apiRequest('/api/v1/admin/products/' + encodeURIComponent(productId) + '/stock', {
          method: 'POST',
          body: {
            deltaQuantity: Number.parseInt(deltaInput.value, 10),
            note: noteInput ? noteInput.value : 'Admin UI adjustment',
          },
        });
        persistFlashToast('Đã cập nhật tồn kho thành công.', 'success');
        window.location.reload();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  // Admin order state transition forms (smart allowed fields, auto tracking code, T7 physicalReturnVerified)
  function buildAutoTrackingCode(orderCode) {
    const suffix = String(orderCode || '').replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(-6) || 'ORDER';
    const rand = Math.floor(0x1000 + Math.random() * 0xefff).toString(16).toUpperCase();
    return 'HDS-VN-' + suffix + '-' + rand;
  }

  document.querySelectorAll('.admin-transition-form').forEach(function bindTransitionForm(form) {
    const selectEl = form.querySelector('select[name="toStatus"]');
    const trackWrap = form.querySelector('[data-field-tracking]');
    const physWrap = form.querySelector('[data-field-phys-return]');
    const genBtn = form.querySelector('[data-action="admin-gen-tracking"]');
    const trackingCodeEl = form.querySelector('input[name="trackingCode"]');
    const orderCode = form.getAttribute('data-order-code') || '';

    function syncTransitionFields() {
      const val = selectEl ? selectEl.value : '';
      if (trackWrap) trackWrap.classList.toggle('hidden', val !== 'SHIPPING');
      if (physWrap) physWrap.classList.toggle('hidden', val !== 'REFUNDED');
    }

    if (selectEl) {
      selectEl.addEventListener('change', syncTransitionFields);
      syncTransitionFields();
    }
    if (genBtn && trackingCodeEl) {
      genBtn.addEventListener('click', function onGenTracking() {
        trackingCodeEl.value = buildAutoTrackingCode(orderCode);
      });
    }

    form.addEventListener('submit', async function onTransitionSubmit(ev) {
      ev.preventDefault();
      const orderId = form.getAttribute('data-order-id');
      const toStatus = selectEl ? selectEl.value : '';
      const physReturnEl = form.querySelector('input[name="physicalReturnVerified"]');
      let trackingVal = trackingCodeEl ? trackingCodeEl.value.trim() : '';
      if (toStatus === 'SHIPPING' && !trackingVal) {
        trackingVal = buildAutoTrackingCode(orderCode);
        if (trackingCodeEl) trackingCodeEl.value = trackingVal;
      }
      try {
        await apiRequest('/api/v1/admin/orders/' + encodeURIComponent(orderId) + '/transition', {
          method: 'POST',
          body: {
            toStatus,
            trackingCode: trackingVal,
            physicalReturnVerified: Boolean(physReturnEl && physReturnEl.checked),
          },
        });
        persistFlashToast(
          'Đã chuyển đơn sang ' + toStatus + (trackingVal && toStatus === 'SHIPPING' ? ' · Mã vận đơn: ' + trackingVal : '') + '.',
          'success'
        );
        window.location.reload();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  // Safe auto-refresh on /admin Orders tab ONLY (never interrupts other tabs or active filters/edits)
  const adminPollToggle = document.getElementById('admin-orders-autopoll-toggle');
  const adminPollBadge = document.getElementById('admin-orders-autopoll-badge');
  const adminContentPane = document.querySelector('.admin-content');
  if (adminContentPane) {
    try {
      const savedScroll = Number(window.sessionStorage.getItem('hds_admin_scroll_top') || '0');
      if (savedScroll > 0) {
        window.sessionStorage.removeItem('hds_admin_scroll_top');
        window.requestAnimationFrame(function restoreScroll() {
          adminContentPane.scrollTop = savedScroll;
        });
      }
    } catch (_) {}
  }
  if (adminPollToggle) {
    let autoRefreshOn = true;
    adminPollToggle.addEventListener('click', function onToggleAdminPoll() {
      autoRefreshOn = !autoRefreshOn;
      adminPollToggle.setAttribute('data-autopoll', autoRefreshOn ? 'on' : 'off');
      adminPollToggle.textContent = autoRefreshOn ? 'Tạm dừng' : 'Bật lại';
      if (adminPollBadge) adminPollBadge.textContent = autoRefreshOn ? 'Tự làm mới: 15s' : 'Tự làm mới: Tắt';
    });
    window.setInterval(function maybeReloadAdmin() {
      if (!autoRefreshOn || document.hidden) return;
      const ordersTab = document.getElementById('admin-tab-orders');
      if (!ordersTab || ordersTab.classList.contains('hidden')) return;
      const searchEl = document.getElementById('admin-orders-search');
      const statusEl = document.getElementById('admin-orders-status-filter');
      if ((searchEl && searchEl.value.trim()) || (statusEl && statusEl.value)) return;
      const active = document.activeElement;
      if (active && /^(INPUT|TEXTAREA|SELECT)$/i.test(active.tagName)) return;
      if (document.querySelector('details[open], .admin-modal-card:not(.hidden)')) return;
      try {
        if (adminContentPane) window.sessionStorage.setItem('hds_admin_scroll_top', String(adminContentPane.scrollTop || 0));
      } catch (_) {}
      window.location.reload();
    }, 15000);
  }

  // DEF-08: Keep CSV export link synchronized whenever reconciliation date filters change
  function syncReconciliationCsvHref() {
    const csvLink = document.getElementById('recon-csv-link');
    if (!csvLink) return;
    const fromEl = document.getElementById('recon-filter-from');
    const toEl = document.getElementById('recon-filter-to');
    const qs = new URLSearchParams();
    if (fromEl && fromEl.value) qs.set('from', fromEl.value + 'T00:00:00.000+07:00');
    if (toEl && toEl.value) qs.set('to', toEl.value + 'T23:59:59.999+07:00');
    qs.set('format', 'csv');
    csvLink.setAttribute('href', '/api/v1/admin/reconciliation/report?' + qs.toString());
  }
  const reconFromInput = document.getElementById('recon-filter-from');
  const reconToInput = document.getElementById('recon-filter-to');
  if (reconFromInput) reconFromInput.addEventListener('change', syncReconciliationCsvHref);
  if (reconToInput) reconToInput.addEventListener('change', syncReconciliationCsvHref);

  // ADR-06: Admin manual PayOS payment reconciliation forms (with double-submit lock)
  document.querySelectorAll('.admin-manual-reconcile-form').forEach(function bindManualRecon(form) {
    form.addEventListener('submit', async function onManualReconSubmit(ev) {
      ev.preventDefault();
      const submitBtn = form.querySelector('button[type="submit"]');
      if (submitBtn && submitBtn.disabled) return;
      const orderId = form.getAttribute('data-order-id');
      const expectedOrderCode = form.getAttribute('data-order-code');
      const expectedAmountVnd = form.getAttribute('data-amount-vnd');
      const refEl = form.querySelector('input[name="providerEvidenceRef"]');
      const reasonEl = form.querySelector('input[name="reason"]');
      if (submitBtn) submitBtn.disabled = true;
      try {
        await apiRequest('/api/v1/admin/orders/' + encodeURIComponent(orderId) + '/manual-payment-reconcile', {
          method: 'POST',
          body: {
            expectedOrderCode,
            expectedAmountVnd,
            providerEvidenceRef: refEl ? refEl.value.trim() : '',
            reason: reasonEl ? reasonEl.value.trim() : '',
          },
        });
        showToast('Đã đối soát thanh toán thủ công thành công.', 'success');
        window.location.reload();
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  });

  // Customer account profile & password change forms (/account)
  const accProfileForm = document.getElementById('account-profile-form');
  if (accProfileForm) {
    accProfileForm.addEventListener('submit', async function onProfileSubmit(ev) {
      ev.preventDefault();
      const fullName = accProfileForm.querySelector('input[name="fullName"]').value.trim();
      const phone = accProfileForm.querySelector('input[name="phone"]').value.trim();
      const statusEl = document.getElementById('account-profile-status');
      try {
        const res = await apiRequest('/api/v1/auth/profile', {
          method: 'PATCH',
          body: { fullName, phone },
        });
        if (statusEl) statusEl.textContent = 'Đã cập nhật hồ sơ cho ' + (res.user ? res.user.fullName : fullName) + '.';
        showToast('Đã lưu thông tin tài khoản.', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }

  const accAddressForm = document.getElementById('account-address-form');
  if (accAddressForm) {
    accAddressForm.addEventListener('submit', async function onAddressSubmit(ev) {
      ev.preventDefault();
      const statusEl = document.getElementById('account-address-status');
      const payload = {
        province: accAddressForm.querySelector('input[name="province"]').value.trim(),
        district: accAddressForm.querySelector('input[name="district"]').value.trim(),
        ward: accAddressForm.querySelector('input[name="ward"]').value.trim(),
        street: accAddressForm.querySelector('input[name="street"]').value.trim(),
        note: accAddressForm.querySelector('input[name="note"]').value.trim(),
      };
      try {
        const res = await apiRequest('/api/v1/auth/address', {
          method: 'PUT',
          body: payload,
        });
        if (statusEl && res && res.defaultAddress) {
          statusEl.textContent = 'Đã lưu địa chỉ mặc định: ' + res.defaultAddress.fullAddress;
        }
        showToast('Đã lưu địa chỉ giao hàng mặc định.', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }

  const accPasswordForm = document.getElementById('account-password-form');
  if (accPasswordForm) {
    const newPassInput = accPasswordForm.querySelector('input[name="newPassword"]');
    const confirmInput = accPasswordForm.querySelector('input[name="confirmPassword"]');
    const matchHint = document.getElementById('pwd-match-hint');
    const otpBtn = document.getElementById('btn-send-pwd-otp');
    const otpStatus = document.getElementById('pwd-otp-status');
    let otpCountdownTimer = null;

    function updateMatchHint() {
      if (!matchHint || !newPassInput || !confirmInput) return;
      if (!confirmInput.value) {
        matchHint.textContent = '';
        matchHint.className = 'pwd-match-hint';
        return;
      }
      if (newPassInput.value === confirmInput.value) {
        matchHint.textContent = 'Mật khẩu nhập lại khớp.';
        matchHint.className = 'pwd-match-hint is-ok';
      } else {
        matchHint.textContent = 'Mật khẩu nhập lại chưa khớp.';
        matchHint.className = 'pwd-match-hint is-err';
      }
    }
    if (newPassInput) newPassInput.addEventListener('input', updateMatchHint);
    if (confirmInput) confirmInput.addEventListener('input', updateMatchHint);

    if (otpBtn) {
      otpBtn.addEventListener('click', async function onSendOtp() {
        otpBtn.disabled = true;
        if (otpStatus) otpStatus.textContent = 'Đang gửi mã OTP...';
        try {
          const res = await apiRequest('/api/v1/auth/password/send-otp', {
            method: 'POST',
            body: {},
          });
          const secStart = Number((res && res.cooldownSeconds) || 60);
          let remaining = secStart;
          if (otpStatus) {
            const routeNote = res && res.routedToFallback ? ' (chuyển tiếp tài khoản nội bộ)' : '';
            otpStatus.textContent = 'Đã gửi OTP' + routeNote + ' tới ' + ((res && res.maskedEmail) || 'email của bạn') + ' (hiệu lực ' + ((res && res.expiresMinutes) || 5) + ' phút).';
          }
          showToast('Đã gửi mã OTP xác nhận về email.', 'success');
          if (otpCountdownTimer) window.clearInterval(otpCountdownTimer);
          otpBtn.textContent = 'Gửi lại (' + remaining + 's)';
          otpCountdownTimer = window.setInterval(function tickOtp() {
            remaining -= 1;
            if (remaining <= 0) {
              window.clearInterval(otpCountdownTimer);
              otpCountdownTimer = null;
              otpBtn.disabled = false;
              otpBtn.textContent = 'Gửi mã OTP';
            } else {
              otpBtn.textContent = 'Gửi lại (' + remaining + 's)';
            }
          }, 1000);
        } catch (err) {
          otpBtn.disabled = false;
          otpBtn.textContent = 'Gửi mã OTP';
          if (otpStatus) otpStatus.textContent = err.message || 'Không thể gửi mã OTP.';
          showToast(err.message || 'Không thể gửi mã OTP.', 'error');
        }
      });
    }

    accPasswordForm.addEventListener('submit', async function onPasswordSubmit(ev) {
      ev.preventDefault();
      const curInput = accPasswordForm.querySelector('input[name="currentPassword"]');
      const otpInput = accPasswordForm.querySelector('input[name="otpCode"]');
      const newPassword = newPassInput ? newPassInput.value : '';
      const confirmPassword = confirmInput ? confirmInput.value : '';
      const statusEl = document.getElementById('account-password-status');
      if (newPassword !== confirmPassword) {
        updateMatchHint();
        showToast('Mật khẩu nhập lại không khớp với mật khẩu mới.', 'error');
        return;
      }
      const payload = {
        newPassword,
        confirmPassword,
      };
      if (curInput) payload.currentPassword = curInput.value;
      if (otpInput) payload.otpCode = otpInput.value.trim();
      try {
        const res = await apiRequest('/api/v1/auth/password', {
          method: 'POST',
          body: payload,
        });
        if (res && res.csrfToken) {
          const meta = document.querySelector('meta[name="csrf-token"]');
          if (meta) meta.setAttribute('content', res.csrfToken);
        }
        accPasswordForm.reset();
        updateMatchHint();
        if (res && res.mode === 'INITIAL_SET') {
          persistFlashToast('Đã tạo mật khẩu đăng nhập mới thành công.', 'success');
          window.location.reload();
          return;
        }
        if (statusEl) {
          statusEl.textContent = 'Đã đổi mật khẩu thành công' + (res && res.otpVerified ? ' (đã xác thực OTP)' : '') + ' và thu hồi các phiên đăng nhập khác.';
        }
        showToast('Đã cập nhật mật khẩu mới.', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }

  // Admin instant client-side table filters (Orders, Products, Audit Log)
  const ordSearch = document.getElementById('admin-orders-search');
  const ordStatus = document.getElementById('admin-orders-status-filter');
  function filterAdminOrders() {
    const q = ordSearch ? ordSearch.value.trim().toLowerCase() : '';
    const st = ordStatus ? ordStatus.value : '';
    document.querySelectorAll('[data-order-row="1"]').forEach(function (tr) {
      const matchQ = !q || String(tr.getAttribute('data-order-search') || '').includes(q);
      const matchS = !st || tr.getAttribute('data-order-status') === st;
      tr.classList.toggle('hidden', !(matchQ && matchS));
    });
  }
  if (ordSearch) ordSearch.addEventListener('input', filterAdminOrders);
  if (ordStatus) ordStatus.addEventListener('change', filterAdminOrders);

  const prodSearch = document.getElementById('admin-products-search');
  const prodLowOnly = document.getElementById('admin-products-lowstock-only');
  function filterAdminProducts() {
    const q = prodSearch ? prodSearch.value.trim().toLowerCase() : '';
    const lowOnly = Boolean(prodLowOnly && prodLowOnly.checked);
    document.querySelectorAll('[data-product-row="1"]').forEach(function (tr) {
      const matchQ = !q || String(tr.getAttribute('data-product-search') || '').includes(q);
      const matchLow = !lowOnly || tr.getAttribute('data-low-stock') === '1';
      tr.classList.toggle('hidden', !(matchQ && matchLow));
    });
  }
  if (prodSearch) prodSearch.addEventListener('input', filterAdminProducts);
  if (prodLowOnly) prodLowOnly.addEventListener('change', filterAdminProducts);

  document.querySelectorAll('[data-audit-cat]').forEach(function (chip) {
    if (chip.tagName !== 'BUTTON') return;
    chip.addEventListener('click', function () {
      const targetCat = chip.getAttribute('data-audit-cat') || 'all';
      document.querySelectorAll('button[data-audit-cat]').forEach(function (b) {
        b.classList.toggle('is-active', b === chip);
      });
      document.querySelectorAll('tr[data-audit-row="1"]').forEach(function (tr) {
        const show = targetCat === 'all' || tr.getAttribute('data-audit-cat') === targetCat;
        tr.classList.toggle('hidden', !show);
      });
    });
  });

  // Customer Law 91/2025 consent withdrawal form
  const withdrawForm = document.getElementById('privacy-withdraw-form');
  if (withdrawForm) {
    withdrawForm.addEventListener('submit', async function onWithdrawSubmit(ev) {
      ev.preventDefault();
      const reasonInput = withdrawForm.querySelector('input[name="reason"]');
      const statusEl = document.getElementById('privacy-withdraw-status');
      try {
        const res = await apiRequest('/api/v1/auth/consent/withdraw', {
          method: 'POST',
          body: { reason: reasonInput ? reasonInput.value.trim() : '' },
        });
        if (statusEl) {
          statusEl.textContent =
            'Đã ghi nhận trạng thái ' +
            (res.consentLog ? res.consentLog.action : 'WITHDRAWN') +
            ' lúc ' +
            (res.consentLog ? res.consentLog.createdAt : '');
        }
        showToast('Đã ghi nhận rút lại đồng ý vào sổ kiểm toán.', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }

  // HDS-FINAL-03: Admin Category Create/Update form (no physical delete)
  const adminCatForm = document.getElementById('admin-category-form');
  if (adminCatForm) {
    const cancelCatBtn = document.getElementById('cat-cancel-edit');
    function resetCategoryForm() {
      adminCatForm.reset();
      document.getElementById('cat-edit-mode').value = 'create';
      document.getElementById('admin-category-form-title').textContent = 'Thêm danh mục mới';
      const idEl = document.getElementById('cat-id');
      idEl.readOnly = false;
      document.getElementById('cat-submit-btn').textContent = 'Tạo danh mục';
      if (cancelCatBtn) cancelCatBtn.classList.add('hidden');
    }
    if (cancelCatBtn) cancelCatBtn.addEventListener('click', resetCategoryForm);

    adminCatForm.addEventListener('submit', async function onAdminCatSubmit(ev) {
      ev.preventDefault();
      const submitBtn = document.getElementById('cat-submit-btn');
      if (submitBtn && submitBtn.disabled) return;
      const mode = document.getElementById('cat-edit-mode').value;
      const idVal = document.getElementById('cat-id').value.trim();
      const slugVal = document.getElementById('cat-slug').value.trim();
      const payload = {
        name: document.getElementById('cat-name').value.trim(),
        description: document.getElementById('cat-desc').value.trim(),
      };
      if (slugVal) payload.slug = slugVal;
      if (mode !== 'update' && idVal) payload.id = idVal;
      if (submitBtn) submitBtn.disabled = true;
      try {
        if (mode === 'update') {
          await apiRequest('/api/v1/admin/categories/' + encodeURIComponent(idVal), {
            method: 'PUT',
            body: payload,
          });
          showToast('Đã cập nhật danh mục ' + idVal + '.', 'success');
        } else {
          await apiRequest('/api/v1/admin/categories', {
            method: 'POST',
            body: payload,
          });
          showToast('Đã tạo danh mục mới.', 'success');
        }
        window.location.reload();
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  }

  // HDS-FINAL-03: Admin Product SKU Create/Update form (no physical delete; keeps soft-delete/restore)
  const adminProdForm = document.getElementById('admin-product-form');
  if (adminProdForm) {
    const cancelProdBtn = document.getElementById('prod-cancel-edit');
    function resetProductForm() {
      adminProdForm.reset();
      document.getElementById('prod-edit-mode').value = 'create';
      document.getElementById('admin-product-form-title').textContent = 'Thêm sản phẩm SKU mới';
      const idEl = document.getElementById('prod-id');
      idEl.readOnly = false;
      const stockWrap = document.getElementById('prod-stock-field');
      if (stockWrap) stockWrap.classList.remove('hidden');
      const stockEl = document.getElementById('prod-stock');
      if (stockEl) {
        stockEl.disabled = false;
        stockEl.value = '0';
      }
      const stockLabel = document.getElementById('prod-stock-label');
      if (stockLabel) stockLabel.textContent = 'Tồn kho ban đầu';
      document.getElementById('prod-submit-btn').textContent = 'Tạo sản phẩm';
      if (cancelProdBtn) cancelProdBtn.classList.add('hidden');
    }
    if (cancelProdBtn) cancelProdBtn.addEventListener('click', resetProductForm);

    adminProdForm.addEventListener('submit', async function onAdminProdSubmit(ev) {
      ev.preventDefault();
      const submitBtn = document.getElementById('prod-submit-btn');
      if (submitBtn && submitBtn.disabled) return;
      const mode = document.getElementById('prod-edit-mode').value;
      const idVal = document.getElementById('prod-id').value.trim();
      const slugVal = document.getElementById('prod-slug').value.trim();
      const payload = {
        sku: document.getElementById('prod-sku').value.trim(),
        categoryId: document.getElementById('prod-cat').value,
        productType: document.getElementById('prod-type').value,
        style: document.getElementById('prod-style').value,
        name: document.getElementById('prod-name').value.trim(),
        description: document.getElementById('prod-desc').value.trim(),
        priceVnd: document.getElementById('prod-price').value.trim(),
        lengthCm: Number(document.getElementById('prod-len').value),
        depthCm: Number(document.getElementById('prod-depth').value),
        heightCm: Number(document.getElementById('prod-height').value),
        colorHex: document.getElementById('prod-color').value.trim(),
        material: document.getElementById('prod-material').value.trim(),
      };
      if (slugVal) payload.slug = slugVal;
      if (mode !== 'update') {
        if (idVal) payload.id = idVal;
        payload.stockQuantity = Number(document.getElementById('prod-stock').value || 0);
      }
      if (submitBtn) submitBtn.disabled = true;
      try {
        if (mode === 'update') {
          await apiRequest('/api/v1/admin/products/' + encodeURIComponent(idVal), {
            method: 'PUT',
            body: payload,
          });
          showToast('Đã cập nhật sản phẩm SKU ' + idVal + '.', 'success');
        } else {
          await apiRequest('/api/v1/admin/products', {
            method: 'POST',
            body: payload,
          });
          showToast('Đã tạo sản phẩm SKU mới.', 'success');
        }
        window.location.reload();
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  }

  const exportedClient = Object.freeze({
    apiRequest,
    showToast,
    updateCartBadge,
    updateNavCartCount: updateCartBadge,
  });
  window.HDSClient = exportedClient;
  window.HDS = exportedClient;
})();
