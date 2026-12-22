(function () {
  'use strict';

  var FAB_CLASSES = ['fab-charcoal', 'fab-stone', 'fab-moss', 'fab-ivory'];
  var MT_CLASSES = ['mt-matte-black', 'mt-aged-brass', 'mt-nickel'];
  var WALL_CLASSES = ['wall-stone', 'wall-cool-gray', 'wall-warm-beige'];

  var FAB_NAMES = {
    'fab-charcoal': 'Xám than',
    'fab-stone': 'Be đá',
    'fab-moss': 'Rêu đậm',
    'fab-ivory': 'Ngà',
  };
  var MT_NAMES = {
    'mt-matte-black': 'Đen mờ',
    'mt-aged-brass': 'Đồng cổ',
    'mt-nickel': 'Nickel',
  };
  var WALL_NAMES = {
    'wall-stone': 'Đá',
    'wall-cool-gray': 'Xám lạnh',
    'wall-warm-beige': 'Be sáng',
  };

  function updateMaterialLabels(fabCls, mtCls, wallCls) {
    var fabLbl = document.getElementById('fusion-fab-label');
    if (fabLbl && fabCls) fabLbl.textContent = FAB_NAMES[fabCls] || '';
    var mtLbl = document.getElementById('fusion-mt-label');
    if (mtLbl && mtCls) mtLbl.textContent = MT_NAMES[mtCls] || '';
    var wallLbl = document.getElementById('fusion-wall-label');
    if (wallLbl && wallCls) wallLbl.textContent = WALL_NAMES[wallCls] || '';
  }

  function swapBodyClass(group, nextClass) {
    for (var i = 0; i < group.length; i += 1) {
      document.body.classList.remove(group[i]);
    }
    if (nextClass) document.body.classList.add(nextClass);
  }

  function showToast(message, durationOrType) {
    var region = document.getElementById('toast-region');
    if (!region) return;
    var node = document.createElement('div');
    var isErr = durationOrType === 'error';
    node.className = 'toast ' + (isErr ? 'toast-error' : 'toast-success');
    node.setAttribute('role', 'status');
    node.textContent = message;
    region.appendChild(node);
    var ms = typeof durationOrType === 'number' && durationOrType > 0 ? durationOrType : 3000;
    setTimeout(function () { node.remove(); }, ms);
  }

  // 1. Default Fusion material classes on body
  if (!FAB_CLASSES.some(function (c) { return document.body.classList.contains(c); })) {
    document.body.classList.add('fab-charcoal');
  }
  if (!MT_CLASSES.some(function (c) { return document.body.classList.contains(c); })) {
    document.body.classList.add('mt-matte-black');
  }
  if (!WALL_CLASSES.some(function (c) { return document.body.classList.contains(c); })) {
    document.body.classList.add('wall-stone');
  }

  // 2. Scroll progress bar (gold hairline at top, CSP-safe <progress> value)
  var spBar = document.getElementById('scroll-progress');
  var ticking = false;
  function updateScroll() {
    ticking = false;
    if (!spBar) return;
    var max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    var pct = Math.min(100, Math.max(0, (window.scrollY / max) * 100));
    spBar.value = Math.round(pct * 10) / 10;
  }
  window.addEventListener('scroll', function () {
    if (!ticking) {
      ticking = true;
      window.requestAnimationFrame(updateScroll);
    }
  }, { passive: true });
  updateScroll();

  // 3. Scroll reveal (progressive enhancement with generous margin & safety fallback)
  if ('IntersectionObserver' in window && window.matchMedia('(prefers-reduced-motion: no-preference)').matches) {
    var rvItems = document.querySelectorAll('.f-rv');
    if (rvItems.length > 0) {
      document.documentElement.classList.add('f-rv-init');
      var revealEl = function (el) { el.classList.add('in'); };
      var io = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting || entry.boundingClientRect.top < window.innerHeight + 120) {
            revealEl(entry.target);
            io.unobserve(entry.target);
          }
        });
      }, { threshold: 0.01, rootMargin: '0px 0px 140px 0px' });
      rvItems.forEach(function (el) {
        if (el.getBoundingClientRect().top < window.innerHeight + 140) revealEl(el);
        else io.observe(el);
      });
      // Safety net so fast mobile jumps never leave sections permanently invisible
      window.addEventListener('scroll', function () {
        rvItems.forEach(function (el) {
          if (!el.classList.contains('in') && el.getBoundingClientRect().top < window.innerHeight + 220) {
            revealEl(el);
            io.unobserve(el);
          }
        });
      }, { passive: true });
      window.setTimeout(function () {
        rvItems.forEach(revealEl);
      }, 1500);
    }
  }

  // 4. Live Material Studio chip selectors (homepage)
  var currentFab = 'fab-charcoal';
  function bindChipGroup(selector, classGroup, onSelect) {
    var group = document.querySelector(selector);
    if (!group) return;
    group.addEventListener('click', function (ev) {
      var btn = ev.target.closest('.f-chip');
      if (!btn) return;
      var value = btn.getAttribute('data-material-class');
      if (!value) return;
      group.querySelectorAll('.f-chip').forEach(function (c) {
        c.setAttribute('aria-checked', c === btn ? 'true' : 'false');
      });
      swapBodyClass(classGroup, value);
      if (typeof onSelect === 'function') onSelect(value, btn);
    });
  }

  bindChipGroup('#fusion-fab-chips', FAB_CLASSES, function (val) {
    currentFab = val;
    updateMaterialLabels(val, null, null);
  });
  bindChipGroup('#fusion-mt-chips', MT_CLASSES, function (val) {
    updateMaterialLabels(null, val, null);
  });
  bindChipGroup('#fusion-wall-chips', WALL_CLASSES, function (val) {
    updateMaterialLabels(null, null, val);
  });

  // 5. Floating "✦ Gợi ý phối đồ" quick recommender
  var styToggle = document.getElementById('fusion-stylist-btn');
  var styPanel = document.getElementById('fusion-stylist-panel');
  var styRes = document.getElementById('fusion-stylist-res');
  var styApply = document.getElementById('fusion-stylist-apply');
  var styData = [
    { name: 'Tối giản', fab: 'fab-ivory', mt: 'mt-nickel', wall: 'wall-cool-gray', why: 'vải ngà, kim loại nickel và tường xám lạnh cho cảm giác thoáng, sạch' },
    { name: 'Ấm áp', fab: 'fab-stone', mt: 'mt-aged-brass', wall: 'wall-warm-beige', why: 'vải be đá, đồng cổ và tường be sáng tạo không khí ấm, thân thiện' },
    { name: 'Sang trọng', fab: 'fab-charcoal', mt: 'mt-aged-brass', wall: 'wall-stone', why: 'vải xám than, đồng cổ và tường đá tương phản rõ nét' },
    { name: 'Tự nhiên', fab: 'fab-moss', mt: 'mt-matte-black', wall: 'wall-warm-beige', why: 'vải rêu đậm, đen mờ và tường be sáng gần gũi cây xanh' },
  ];
  var selSty = 0;
  var selSize = 0;
  var activeRec = styData[0];

  function renderStySuggestion() {
    if (!styRes) return;
    var base = styData[selSty] || styData[0];
    var fab = base.fab;
    var why = base.why;
    if (selSize === 0 && (fab === 'fab-charcoal' || fab === 'fab-moss')) {
      fab = 'fab-ivory';
      why += '. Phòng nhỏ nên chuyển sang vải ngà cho sáng và rộng hơn.';
    } else {
      why += '.';
    }
    activeRec = { name: base.name, fab: fab, mt: base.mt, wall: base.wall };
    styRes.classList.remove('hidden');
    var txt = document.getElementById('fusion-stylist-text');
    if (txt) txt.textContent = base.name + ': ' + why;
  }

  if (styToggle && styPanel) {
    styToggle.addEventListener('click', function () {
      var willOpen = styPanel.hasAttribute('hidden');
      if (willOpen) {
        styPanel.removeAttribute('hidden');
        styToggle.setAttribute('aria-expanded', 'true');
        renderStySuggestion();
      } else {
        styPanel.setAttribute('hidden', '');
        styToggle.setAttribute('aria-expanded', 'false');
      }
    });
    ['#fusion-q1', '#fusion-q2'].forEach(function (sel, idx) {
      var el = document.querySelector(sel);
      if (!el) return;
      el.addEventListener('click', function (ev) {
        var btn = ev.target.closest('.f-chip');
        if (!btn) return;
        var pos = Number(btn.getAttribute('data-idx') || 0);
        el.querySelectorAll('.f-chip').forEach(function (c) {
          c.setAttribute('aria-checked', c === btn ? 'true' : 'false');
        });
        if (idx === 0) selSty = pos;
        else selSize = pos;
        renderStySuggestion();
      });
    });
    if (styApply) {
      styApply.addEventListener('click', function () {
        swapBodyClass(FAB_CLASSES, activeRec.fab);
        swapBodyClass(MT_CLASSES, activeRec.mt);
        swapBodyClass(WALL_CLASSES, activeRec.wall);
        currentFab = activeRec.fab;
        updateMaterialLabels(activeRec.fab, activeRec.mt, activeRec.wall);
        document.querySelectorAll('[data-material-class]').forEach(function (btn) {
          var cls = btn.getAttribute('data-material-class');
          if (cls === activeRec.fab || cls === activeRec.mt || cls === activeRec.wall) {
            btn.setAttribute('aria-checked', 'true');
          } else if (
            FAB_CLASSES.indexOf(cls) >= 0 ||
            MT_CLASSES.indexOf(cls) >= 0 ||
            WALL_CLASSES.indexOf(cls) >= 0
          ) {
            btn.setAttribute('aria-checked', 'false');
          }
        });
        styPanel.setAttribute('hidden', '');
        styToggle.setAttribute('aria-expanded', 'false');
        var studioEl = document.getElementById('fusion-material-studio');
        if (studioEl) studioEl.scrollIntoView({ behavior: 'smooth' });
        showToast('Đã áp dụng phối đồ ' + activeRec.name + ' (' + (FAB_NAMES[currentFab] || '') + ')');
      });
    }
  }

  // 6. Product Detail Gallery view switcher (front / angle / detail zoom)
  var pdpGallery = document.getElementById('pdp-gallery-stage');
  if (pdpGallery) {
    document.querySelectorAll('.pdp-thumb').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var view = btn.getAttribute('data-gallery-view') || 'front';
        pdpGallery.classList.remove('view-angle', 'view-detail');
        if (view === 'angle') pdpGallery.classList.add('view-angle');
        else if (view === 'detail') pdpGallery.classList.add('view-detail');
        document.querySelectorAll('.pdp-thumb').forEach(function (b) {
          b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
        });
      });
    });
  }

  // 7. Generic accessible tab switcher (Preview Studio sidebar & Admin dashboard)
  document.querySelectorAll('[data-tab-group]').forEach(function (bar) {
    var groupName = bar.getAttribute('data-tab-group');
    var buttons = bar.querySelectorAll('[data-tab-target]');
    var panels = document.querySelectorAll('[data-tab-panel="' + groupName + '"]');
    if (buttons.length === 0 || panels.length === 0) return;

    function activate(targetId) {
      buttons.forEach(function (b) {
        var match = b.getAttribute('data-tab-target') === targetId;
        b.setAttribute('aria-selected', match ? 'true' : 'false');
        b.classList.toggle('is-active', match);
      });
      panels.forEach(function (p) {
        if (targetId === '__all__' || p.id === targetId) p.classList.remove('hidden');
        else p.classList.add('hidden');
      });
      if ((groupName === 'admin' || groupName === 'shipper' || groupName === 'driver' || groupName === 'account') && targetId && targetId !== '__all__') {
        try { window.sessionStorage.setItem('hds_' + groupName + '_active_tab', targetId); } catch (_) {}
      }
      var shell = bar.closest('.admin-shell');
      var shellContent = shell ? shell.querySelector('.admin-content') : null;
      if (shellContent) {
        shellContent.querySelectorAll('[data-hide-on-tabs]').forEach(function (el) {
          var hideList = (el.getAttribute('data-hide-on-tabs') || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
          el.classList.toggle('hidden', hideList.indexOf(targetId) !== -1);
        });
        shellContent.scrollTop = 0;
      }
    }

    bar.addEventListener('click', function (ev) {
      var btn = ev.target.closest('[data-tab-target]');
      if (!btn) return;
      activate(btn.getAttribute('data-tab-target'));
    });

    // Honor remembered Admin / Shipper / Driver / Account tab across reloads, else default tab
    var initial = bar.getAttribute('data-tab-initial');
    if (groupName === 'admin' || groupName === 'shipper' || groupName === 'driver' || groupName === 'account') {
      try {
        var savedTab = window.sessionStorage.getItem('hds_' + groupName + '_active_tab');
        if (savedTab && document.getElementById(savedTab)) initial = savedTab;
      } catch (_) {}
    }
    if (initial) activate(initial);
  });

  // Jump shortcut buttons inside Admin Overview cards
  document.addEventListener('click', function (ev) {
    var jmp = ev.target.closest('[data-admin-jump-tab]');
    if (!jmp) return;
    var tgt = jmp.getAttribute('data-admin-jump-tab');
    var navBtn = document.querySelector('[data-tab-target="' + tgt + '"]');
    if (navBtn) {
      navBtn.click();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  });

  // 8. Admin collapsible product/category/coupon creation forms jump cleanly when clicking Edit
  document.addEventListener('click', function (ev) {
    var editBtn = ev.target.closest('[data-action="admin-edit-product"], [data-action="admin-edit-category"], [data-action="admin-edit-coupon"]');
    if (!editBtn) return;
    var act = editBtn.getAttribute('data-action');
    var targetTab = act === 'admin-edit-product' ? 'admin-tab-products' : act === 'admin-edit-category' ? 'admin-tab-categories' : 'admin-tab-coupons';
    var navTab = document.querySelector('[data-tab-target="' + targetTab + '"]');
    if (navTab) navTab.click();
    var targetDrawer = document.getElementById(
      act === 'admin-edit-product' ? 'admin-product-drawer' : act === 'admin-edit-category' ? 'admin-category-drawer' : 'admin-coupon-drawer'
    );
    if (targetDrawer) targetDrawer.open = true;
  });

  // 9. Mobile header hamburger drawer toggle (strict CSP)
  var navToggle = document.getElementById('nav-toggle-btn');
  var navCollapse = document.getElementById('header-collapse');
  if (navToggle && navCollapse) {
    navToggle.addEventListener('click', function () {
      var isOpen = navCollapse.classList.toggle('is-open');
      navToggle.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    });
    navCollapse.addEventListener('click', function (ev) {
      if (ev.target.closest('a')) {
        navCollapse.classList.remove('is-open');
        navToggle.setAttribute('aria-expanded', 'false');
      }
    });
  }

  // 10. Copy-to-clipboard helper for VietQR reference & payload buttons
  document.addEventListener('click', function (ev) {
    var copyBtn = ev.target.closest('[data-copy-text]');
    if (!copyBtn) return;
    var value = copyBtn.getAttribute('data-copy-text') || '';
    var label = copyBtn.getAttribute('data-copy-label') || 'nội dung';
    if (!value) return;
    var finish = function () {
      showToast('Đã sao chép ' + label + '.');
    };
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(value).then(finish).catch(function () {
        var ta = document.createElement('textarea');
        ta.value = value;
        ta.setAttribute('readonly', '');
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); } catch (_) {}
        ta.remove();
        finish();
      });
    } else {
      var ta = document.createElement('textarea');
      ta.value = value;
      ta.setAttribute('readonly', '');
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch (_) {}
      ta.remove();
      finish();
    }
  });

  // 11. Clear Studio autosave from localStorage on logout so drafts never leak across accounts
  document.querySelectorAll('form[action="/auth/logout"]').forEach(function (f) {
    f.addEventListener('submit', function () {
      try { window.localStorage.removeItem('hds_studio_autosave_v1'); } catch (_) {}
    });
  });

  // 12. Display flash toast persisted across reload (e.g. Admin stock update)
  try {
    var flashRaw = window.sessionStorage.getItem('hds_flash_toast');
    if (flashRaw) {
      window.sessionStorage.removeItem('hds_flash_toast');
      var flashObj = JSON.parse(flashRaw);
      if (flashObj && flashObj.message) showToast(String(flashObj.message), 4500);
    }
  } catch (_) {}

  // 13. PDP variant swatch switcher (updates preview SVG & swatch dot synchronously)
  var pdpStageEl = document.getElementById('pdp-gallery-stage');
  var pdpDotEl = document.getElementById('pdp-swatch-dot');
  var pdpLabelEl = document.getElementById('pdp-color-label');
  var variantBtns = document.querySelectorAll('[data-pdp-fab-class]');
  if (pdpStageEl && variantBtns.length > 0) {
    variantBtns.forEach(function (vbtn) {
      vbtn.addEventListener('click', function () {
        var fabCls = vbtn.getAttribute('data-pdp-fab-class') || '';
        var dotCls = vbtn.getAttribute('data-pdp-dot-class') || '';
        var lbl = vbtn.getAttribute('data-pdp-label') || '';
        FAB_CLASSES.forEach(function (c) { pdpStageEl.classList.remove(c); });
        if (fabCls && fabCls !== 'pdp-fab-default') pdpStageEl.classList.add(fabCls);
        if (pdpDotEl && dotCls) {
          pdpDotEl.className = 'pdp-color-dot ' + dotCls;
        }
        if (pdpLabelEl && lbl) pdpLabelEl.textContent = lbl;
        variantBtns.forEach(function (b) {
          b.setAttribute('aria-checked', b === vbtn ? 'true' : 'false');
        });
      });
    });
  }

  // 14. Checkout live shipping zone & voucher quote preview
  var couponInput = document.getElementById('couponCode');
  var provinceInput = document.getElementById('province');
  var applyCouponBtn = document.getElementById('checkout-apply-coupon-btn');
  var couponFeedback = document.getElementById('checkout-coupon-feedback');
  var shipZoneNote = document.getElementById('checkout-shipping-zone-note');
  var qCouponEl = document.getElementById('checkout-quote-coupon');
  var qShipEl = document.getElementById('checkout-quote-shipping');
  var qTotalEl = document.getElementById('checkout-quote-total');

  function refreshCheckoutQuote() {
    if (!qTotalEl || !qShipEl) return;
    var pv = provinceInput ? provinceInput.value.trim() : '';
    var cp = couponInput ? couponInput.value.trim().toUpperCase() : '';
    var qs = '/api/v1/checkout/quote?province=' + encodeURIComponent(pv) + '&couponCode=' + encodeURIComponent(cp);
    fetch(qs, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (!data || !data.quote) return;
        var q = data.quote;
        if (qCouponEl) qCouponEl.textContent = q.couponDiscountVnd !== '0' ? '-' + q.couponDiscountFormatted : '0 ₫';
        if (qShipEl) qShipEl.textContent = q.shippingFeeVnd !== '0' ? q.shippingFeeFormatted : 'Miễn phí';
        if (qTotalEl) qTotalEl.textContent = q.finalTotalFormatted;
        var chkSubmitBtn = document.getElementById('checkout-submit-btn');
        if (chkSubmitBtn && chkSubmitBtn.getAttribute('data-submitting') !== '1') {
          chkSubmitBtn.textContent = 'Xác nhận đặt hàng (' + q.finalTotalFormatted + ')';
          chkSubmitBtn.setAttribute('data-original-label', chkSubmitBtn.textContent);
        }
        if (shipZoneNote && q.shippingZoneLabel) {
          shipZoneNote.textContent = q.shippingZoneLabel + (q.shippingCarrierNotice ? ' — ' + q.shippingCarrierNotice : '');
        }
        if (couponFeedback) {
          if (cp && q.couponMessage) {
            couponFeedback.textContent = q.couponMessage;
            couponFeedback.className = q.couponValid ? 'feedback-ok' : 'feedback-err';
          } else {
            couponFeedback.textContent = '';
            couponFeedback.className = 'muted';
          }
        }
      })
      .catch(function () {});
  }
  if (applyCouponBtn) applyCouponBtn.addEventListener('click', refreshCheckoutQuote);
  if (provinceInput && qShipEl) {
    var pvTimer = null;
    provinceInput.addEventListener('input', function () {
      window.clearTimeout(pvTimer);
      pvTimer = window.setTimeout(refreshCheckoutQuote, 300);
    });
  }
  document.querySelectorAll('[data-fill-coupon]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      if (!couponInput) return;
      couponInput.value = btn.getAttribute('data-fill-coupon') || '';
      refreshCheckoutQuote();
    });
  });
  if (couponInput && couponInput.value.trim()) {
    refreshCheckoutQuote();
  }

  // 15. Product Review submission on PDP
  var reviewForm = document.getElementById('pdp-review-form');
  if (reviewForm && window.HDSClient && window.HDSClient.apiRequest) {
    reviewForm.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      var pid = reviewForm.getAttribute('data-product-id');
      var ratingEl = document.getElementById('review-rating');
      var commentEl = document.getElementById('review-comment');
      var btn = reviewForm.querySelector('button[type="submit"]');
      if (btn) btn.disabled = true;
      try {
        await window.HDSClient.apiRequest('/api/v1/products/' + encodeURIComponent(pid) + '/reviews', {
          method: 'POST',
          body: { rating: Number(ratingEl.value), comment: commentEl.value.trim() },
        });
        try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Cảm ơn bạn đã gửi đánh giá sản phẩm!' })); } catch (_) {}
        window.location.reload();
      } catch (err) {
        showToast(err.message || 'Không thể gửi đánh giá.');
      } finally {
        if (btn) btn.disabled = false;
      }
    });
  }

  // 16. Admin Coupon FULL CRUD (Create, Edit, Toggle, Delete) & Category/Review Delete handlers
  var adminCouponForm = document.getElementById('admin-coupon-form');
  if (adminCouponForm && window.HDSClient && window.HDSClient.apiRequest) {
    var cpCancelBtn = document.getElementById('cp-cancel-edit');
    function resetCouponForm() {
      adminCouponForm.reset();
      var modeEl = document.getElementById('cp-edit-mode');
      var codeEl = document.getElementById('cp-code');
      var titleEl = document.getElementById('admin-coupon-form-title');
      var submitEl = document.getElementById('cp-submit-btn');
      if (modeEl) modeEl.value = 'create';
      if (codeEl) codeEl.readOnly = false;
      if (titleEl) titleEl.textContent = 'Tạo mã giảm giá mới';
      if (submitEl) submitEl.textContent = 'Tạo Voucher';
      if (cpCancelBtn) cpCancelBtn.classList.add('hidden');
    }
    if (cpCancelBtn) cpCancelBtn.addEventListener('click', resetCouponForm);

    adminCouponForm.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      var fd = new FormData(adminCouponForm);
      var modeEl = document.getElementById('cp-edit-mode');
      var isUpdate = modeEl && modeEl.value === 'update';
      var code = String(fd.get('code') || '').trim().toUpperCase();
      var payload = {
        title: String(fd.get('title') || '').trim(),
        discountType: String(fd.get('discountType') || 'FIXED_VND'),
        discountValue: String(fd.get('discountValue') || '').trim(),
        maxDiscountVnd: String(fd.get('maxDiscountVnd') || '').trim(),
        minOrderVnd: String(fd.get('minOrderVnd') || '0').trim(),
        usageLimit: Number(fd.get('usageLimit') || 200),
      };
      try {
        if (isUpdate) {
          await window.HDSClient.apiRequest('/api/v1/admin/coupons/' + encodeURIComponent(code), {
            method: 'PUT',
            body: payload,
          });
          try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã cập nhật voucher ' + code + ' và ghi nhật ký kiểm toán.' })); } catch (_) {}
        } else {
          payload.code = code;
          await window.HDSClient.apiRequest('/api/v1/admin/coupons', {
            method: 'POST',
            body: payload,
          });
          try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã tạo mã giảm giá ' + code + ' và ghi nhật ký kiểm toán.' })); } catch (_) {}
        }
        window.location.reload();
      } catch (err) {
        showToast(err.message || 'Không thể lưu mã giảm giá.');
      }
    });
  }

  document.addEventListener('click', async function (ev) {
    var editCp = ev.target.closest('[data-action="admin-edit-coupon"]');
    if (editCp) {
      try {
        var cp = JSON.parse(editCp.getAttribute('data-coupon-json') || '{}');
        var modeEl = document.getElementById('cp-edit-mode');
        var codeEl = document.getElementById('cp-code');
        var titleEl = document.getElementById('admin-coupon-form-title');
        var submitEl = document.getElementById('cp-submit-btn');
        var cancelEl = document.getElementById('cp-cancel-edit');
        if (modeEl) modeEl.value = 'update';
        if (codeEl) { codeEl.value = cp.code || ''; codeEl.readOnly = true; }
        document.getElementById('cp-title').value = cp.title || '';
        document.getElementById('cp-type').value = cp.discountType || 'FIXED_VND';
        document.getElementById('cp-val').value = cp.discountValue || '';
        document.getElementById('cp-max').value = cp.maxDiscountVnd || '';
        document.getElementById('cp-min').value = cp.minOrderVnd || '0';
        document.getElementById('cp-limit').value = cp.usageLimit || 200;
        if (titleEl) titleEl.textContent = 'Cập nhật voucher: ' + cp.code;
        if (submitEl) submitEl.textContent = 'Lưu cập nhật';
        if (cancelEl) cancelEl.classList.remove('hidden');
      } catch (_) {}
      return;
    }

    var delCp = ev.target.closest('[data-action="admin-delete-coupon"]');
    if (delCp && window.HDSClient && window.HDSClient.apiRequest) {
      var delCode = delCp.getAttribute('data-coupon-code');
      if (!window.confirm('Xác nhận xóa vĩnh viễn voucher ' + delCode + '? Thao tác sẽ được ghi vào nhật ký kiểm toán.')) return;
      delCp.disabled = true;
      try {
        await window.HDSClient.apiRequest('/api/v1/admin/coupons/' + encodeURIComponent(delCode), { method: 'DELETE' });
        try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã xóa voucher ' + delCode + ' (đã ghi Audit Log).' })); } catch (_) {}
        window.location.reload();
      } catch (err) {
        showToast(err.message || 'Không thể xóa voucher.');
        delCp.disabled = false;
      }
      return;
    }

    var delCat = ev.target.closest('[data-action="admin-delete-category"]');
    if (delCat && window.HDSClient && window.HDSClient.apiRequest) {
      var catId = delCat.getAttribute('data-category-id');
      var catName = delCat.getAttribute('data-category-name') || catId;
      if (!window.confirm('Xác nhận xóa danh mục "' + catName + '"?')) return;
      delCat.disabled = true;
      try {
        await window.HDSClient.apiRequest('/api/v1/admin/categories/' + encodeURIComponent(catId), { method: 'DELETE' });
        try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã xóa danh mục ' + catName + '.' })); } catch (_) {}
        window.location.reload();
      } catch (err) {
        showToast(err.message || 'Không thể xóa danh mục.');
        delCat.disabled = false;
      }
      return;
    }

    var delRev = ev.target.closest('[data-action="admin-delete-review"]');
    if (delRev && window.HDSClient && window.HDSClient.apiRequest) {
      var revId = delRev.getAttribute('data-review-id');
      if (!window.confirm('Xác nhận xóa đánh giá này? Thao tác sẽ được ghi vào nhật ký kiểm toán.')) return;
      delRev.disabled = true;
      try {
        await window.HDSClient.apiRequest('/api/v1/admin/reviews/' + encodeURIComponent(revId), { method: 'DELETE' });
        try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã xóa đánh giá (đã ghi Audit Log).' })); } catch (_) {}
        window.location.reload();
      } catch (err) {
        showToast(err.message || 'Không thể xóa đánh giá.');
        delRev.disabled = false;
      }
      return;
    }

    var tog = ev.target.closest('[data-action="admin-toggle-coupon"]');
    if (!tog || !window.HDSClient || !window.HDSClient.apiRequest) return;
    var code = tog.getAttribute('data-coupon-code');
    var nextActive = tog.getAttribute('data-next-active') === 'true';
    tog.disabled = true;
    try {
      await window.HDSClient.apiRequest('/api/v1/admin/coupons/' + encodeURIComponent(code), {
        method: 'PATCH',
        body: { isActive: nextActive },
      });
      try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã cập nhật trạng thái mã ' + code + '.' })); } catch (_) {}
      window.location.reload();
    } catch (err) {
      showToast(err.message || 'Không thể cập nhật trạng thái voucher.');
      tog.disabled = false;
    }
  });

  // 17. Admin on-demand Gmail API sync button (Serverless-safe alternative to 24/7 daemon)
  document.addEventListener('click', async function (ev) {
    var syncBtn = ev.target.closest('[data-action="admin-sync-gmail"]');
    if (!syncBtn || !window.HDSClient || !window.HDSClient.apiRequest) return;
    var statusEl = document.getElementById('admin-gmail-sync-status');
    syncBtn.disabled = true;
    if (statusEl) statusEl.textContent = 'Đang kiểm tra email biến động số dư mới...';
    try {
      var res = await window.HDSClient.apiRequest('/api/v1/admin/payments/sync-gmail', {
        method: 'POST',
        body: {},
      });
      var msg = res.bootstrapped
        ? 'Đã khởi tạo mốc Gmail historyId: ' + res.historyId + '. Từ giờ các giao dịch mới sẽ được tự động khớp khi bấm đồng bộ.'
        : res.reset
          ? 'Mốc historyId cũ đã hết hạn — đã đồng bộ lại từ ' + res.historyId + '.'
          : 'Đã kiểm tra ' + (res.processedCount || 0) + ' email đơn hàng, khớp thanh toán thành công: ' + (res.matchedCount || 0) + ' đơn.';
      if (statusEl) statusEl.textContent = msg;
      showToast(msg, 4000);
      if (res.matchedCount > 0) {
        window.setTimeout(function () { window.location.reload(); }, 900);
      }
    } catch (err) {
      if (statusEl) statusEl.textContent = err.message || 'Đồng bộ Gmail thất bại.';
      showToast(err.message || 'Đồng bộ Gmail thất bại.', 4000);
    } finally {
      syncBtn.disabled = false;
    }
  });

  // 18. Automatic order payment-status polling & auto-reload on /don-hang/:id
  var pollBanner = document.querySelector('[data-order-auto-poll]');
  if (pollBanner) {
    var pollOrderId = pollBanner.getAttribute('data-order-auto-poll');
    var initialStatus = pollBanner.getAttribute('data-initial-status') || 'PENDING';
    var pollTextEl = pollBanner.querySelector('[data-order-poll-text]');
    var pollNowBtn = pollBanner.querySelector('[data-action="order-poll-now"]');
    var pollTimer = null;
    var pollInFlight = false;
    var pollStopped = false;

    function checkOrderStatusOnce(manual) {
      if (pollStopped || pollInFlight || !pollOrderId) return;
      if (!manual && document.hidden) return;
      pollInFlight = true;
      if (pollNowBtn) pollNowBtn.disabled = true;
      if (manual && pollTextEl) {
        pollTextEl.textContent = 'Đang kiểm tra biến động thanh toán...';
      }
      fetch('/api/v1/orders/' + encodeURIComponent(pollOrderId) + '/payment-status', {
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (data) {
          if (!data || !data.status) return;
          if (data.status !== initialStatus) {
            pollStopped = true;
            if (pollTimer) window.clearInterval(pollTimer);
            var msg = data.status === 'PAID'
              ? 'Đã xác nhận thanh toán' + (data.trackingCode ? ' · Mã vận đơn: ' + data.trackingCode : '') + '! Đang tải lại đơn hàng...'
              : 'Trạng thái đơn đã cập nhật: ' + data.status + '. Đang tải lại...';
            try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: msg })); } catch (_) {}
            if (pollTextEl) pollTextEl.textContent = msg;
            showToast(msg, 3500);
            window.setTimeout(function () { window.location.reload(); }, 600);
          } else if (pollTextEl) {
            var timeStr = new Date().toLocaleTimeString('vi-VN', { hour12: false });
            pollTextEl.textContent = 'Chưa thấy giao dịch mới (kiểm tra lúc ' + timeStr + '). Tự động kiểm tra lại sau 12 giây...';
          }
        })
        .catch(function () {
          if (pollTextEl && manual) {
            pollTextEl.textContent = 'Tạm thời chưa kết nối được — sẽ tự thử lại sau 12 giây.';
          }
        })
        .finally(function () {
          pollInFlight = false;
          if (pollNowBtn) pollNowBtn.disabled = false;
        });
    }

    if (pollNowBtn) {
      pollNowBtn.addEventListener('click', function () { checkOrderStatusOnce(true); });
    }
    // Check quickly after 5s, then every 12s while tab is visible
    window.setTimeout(function () { checkOrderStatusOnce(false); }, 5000);
    pollTimer = window.setInterval(function () { checkOrderStatusOnce(false); }, 12000);
  }

  // 19. Admin Product Image Management (client-side canvas resize/compress <= 190 KB, path override, reset)
  var imgForm = document.getElementById('admin-product-image-form');
  if (imgForm && window.HDSClient && window.HDSClient.apiRequest) {
    var imgDrawer = document.getElementById('admin-product-image-drawer');
    var imgTitle = document.getElementById('admin-product-image-title');
    var imgProdId = document.getElementById('img-prod-id');
    var imgFile = document.getElementById('img-file-input');
    var imgPath = document.getElementById('img-path-input');
    var imgAlt = document.getElementById('img-alt-input');
    var imgStatus = document.getElementById('img-upload-status');
    var imgResetBtn = document.getElementById('img-reset-btn');
    var imgSubmitBtn = document.getElementById('img-submit-btn');

    function compressImageToDataUrl(file, maxDim, maxBytes) {
      return new Promise(function (resolve, reject) {
        var reader = new FileReader();
        reader.onerror = function () { reject(new Error('Không thể đọc tệp ảnh.')); };
        reader.onload = function () {
          var img = new Image();
          img.onerror = function () { reject(new Error('Tệp không phải ảnh hợp lệ (PNG/JPEG/WebP).')); };
          img.onload = function () {
            var w = img.width;
            var h = img.height;
            var scale = Math.min(1, maxDim / Math.max(w, h));
            var tw = Math.max(1, Math.round(w * scale));
            var th = Math.max(1, Math.round(h * scale));
            var canvas = document.createElement('canvas');
            canvas.width = tw;
            canvas.height = th;
            var ctx = canvas.getContext('2d');
            ctx.fillStyle = '#FFFFFF';
            ctx.fillRect(0, 0, tw, th);
            ctx.drawImage(img, 0, 0, tw, th);
            var quality = 0.85;
            var dataUrl = canvas.toDataURL('image/jpeg', quality);
            while (dataUrl.length * 0.75 > maxBytes && quality > 0.35) {
              quality -= 0.1;
              dataUrl = canvas.toDataURL('image/jpeg', quality);
            }
            if (dataUrl.length * 0.75 > maxBytes) {
              reject(new Error('Ảnh sau nén vẫn lớn hơn 200 KB. Vui lòng chọn ảnh nhỏ hơn.'));
              return;
            }
            resolve(dataUrl);
          };
          img.src = String(reader.result);
        };
        reader.readAsDataURL(file);
      });
    }

    document.addEventListener('click', function (ev) {
      var btn = ev.target.closest('[data-action="admin-edit-product-image"]');
      if (!btn) return;
      var pid = btn.getAttribute('data-product-id') || '';
      var pname = btn.getAttribute('data-product-name') || pid;
      var curImg = btn.getAttribute('data-product-img') || '';
      if (imgProdId) imgProdId.value = pid;
      if (imgTitle) imgTitle.textContent = 'Quản lý ảnh: ' + pname + ' (' + pid + ')';
      if (imgPath) imgPath.value = curImg.indexOf('/images/products/') === 0 ? curImg : '';
      if (imgAlt) imgAlt.value = pname;
      if (imgFile) imgFile.value = '';
      if (imgStatus) imgStatus.textContent = '';
      if (imgDrawer) {
        imgDrawer.open = true;
        imgDrawer.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });

    imgForm.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      var pid = imgProdId ? imgProdId.value.trim() : '';
      if (!pid) {
        showToast('Hãy bấm nút "Ảnh SP" ở sản phẩm cần đổi trước.');
        return;
      }
      if (imgSubmitBtn) imgSubmitBtn.disabled = true;
      try {
        var payload = { alt: imgAlt ? imgAlt.value.trim() : '' };
        var fileObj = imgFile && imgFile.files && imgFile.files[0];
        if (fileObj) {
          if (imgStatus) imgStatus.textContent = 'Đang kiểm tra & tối ưu dung lượng ảnh...';
          payload.imageBase64 = await compressImageToDataUrl(fileObj, 900, 190 * 1024);
        } else if (imgPath && imgPath.value.trim()) {
          payload.imagePath = imgPath.value.trim();
        } else {
          throw new Error('Vui lòng chọn tệp ảnh hoặc nhập đường dẫn /images/products/...');
        }
        await window.HDSClient.apiRequest('/api/v1/admin/products/' + encodeURIComponent(pid) + '/image', {
          method: 'PUT',
          body: payload,
        });
        try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã cập nhật ảnh sản phẩm ' + pid + ' (đã ghi Audit Log).' })); } catch (_) {}
        window.location.reload();
      } catch (err) {
        if (imgStatus) imgStatus.textContent = err.message || 'Không thể lưu ảnh.';
        showToast(err.message || 'Không thể lưu ảnh.');
      } finally {
        if (imgSubmitBtn) imgSubmitBtn.disabled = false;
      }
    });

    if (imgResetBtn) {
      imgResetBtn.addEventListener('click', async function () {
        var pid = imgProdId ? imgProdId.value.trim() : '';
        if (!pid) {
          showToast('Hãy chọn sản phẩm trước.');
          return;
        }
        if (!window.confirm('Khôi phục ảnh gốc cho sản phẩm ' + pid + '?')) return;
        imgResetBtn.disabled = true;
        try {
          await window.HDSClient.apiRequest('/api/v1/admin/products/' + encodeURIComponent(pid) + '/image', {
            method: 'DELETE',
          });
          try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã khôi phục ảnh gốc cho ' + pid + '.' })); } catch (_) {}
          window.location.reload();
        } catch (err) {
          showToast(err.message || 'Không thể khôi phục ảnh.');
          imgResetBtn.disabled = false;
        }
      });
    }
  }

  // 20. Admin Combo FULL CRUD (Create, Edit, Delete with dynamic SKU item rows)
  var comboForm = document.getElementById('admin-combo-form');
  if (comboForm && window.HDSClient && window.HDSClient.apiRequest) {
    var comboContainer = document.getElementById('combo-items-container');
    var comboOptTpl = document.getElementById('combo-product-options-template');
    var comboAddBtn = document.getElementById('combo-add-item-btn');
    var comboCancelBtn = document.getElementById('combo-cancel-edit');
    var comboDrawer = document.getElementById('admin-combo-drawer');
    var comboMode = document.getElementById('combo-edit-mode');
    var comboIdEl = document.getElementById('combo-id');
    var comboTitleEl = document.getElementById('admin-combo-form-title');
    var comboSubmitEl = document.getElementById('combo-submit-btn');

    function appendComboItemRow(productId, quantity) {
      if (!comboContainer || !comboOptTpl) return;
      var row = document.createElement('div');
      row.className = 'admin-combo-item-row';
      var sel = document.createElement('select');
      sel.className = 'select combo-item-product';
      Array.prototype.forEach.call(comboOptTpl.options, function (opt) {
        var o = document.createElement('option');
        o.value = opt.value;
        o.textContent = opt.textContent;
        if (productId && opt.value === productId) o.selected = true;
        sel.appendChild(o);
      });
      var qty = document.createElement('input');
      qty.type = 'number';
      qty.min = '1';
      qty.max = '50';
      qty.value = String(quantity || 1);
      qty.className = 'input combo-item-qty';
      qty.setAttribute('aria-label', 'Số lượng sản phẩm trong combo');
      var rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'btn btn-danger btn-xs';
      rm.textContent = 'Bỏ';
      rm.addEventListener('click', function () {
        if (comboContainer.children.length > 1) row.remove();
        else showToast('Combo phải có ít nhất 1 sản phẩm.');
      });
      row.appendChild(sel);
      row.appendChild(qty);
      row.appendChild(rm);
      comboContainer.appendChild(row);
    }

    function resetComboForm() {
      comboForm.reset();
      if (comboMode) comboMode.value = 'create';
      if (comboIdEl) comboIdEl.readOnly = false;
      if (comboTitleEl) comboTitleEl.textContent = 'Tạo bộ sưu tập Combo mới';
      if (comboSubmitEl) comboSubmitEl.textContent = 'Tạo Combo';
      if (comboCancelBtn) comboCancelBtn.classList.add('hidden');
      if (comboContainer) {
        comboContainer.textContent = '';
        appendComboItemRow('', 1);
      }
    }

    if (comboContainer && comboContainer.children.length === 0) appendComboItemRow('', 1);
    if (comboAddBtn) comboAddBtn.addEventListener('click', function () { appendComboItemRow('', 1); });
    if (comboCancelBtn) comboCancelBtn.addEventListener('click', resetComboForm);

    document.addEventListener('click', async function (ev) {
      var editBtn = ev.target.closest('[data-action="admin-edit-combo"]');
      if (editBtn) {
        try {
          var cb = JSON.parse(editBtn.getAttribute('data-combo-json') || '{}');
          if (comboMode) comboMode.value = 'update';
          if (comboIdEl) { comboIdEl.value = cb.id || ''; comboIdEl.readOnly = true; }
          document.getElementById('combo-name').value = cb.name || '';
          document.getElementById('combo-cat').value = cb.categoryId || '';
          document.getElementById('combo-style').value = cb.style || 'SCANDINAVIAN';
          document.getElementById('combo-discount').value = cb.discountVnd || '0';
          document.getElementById('combo-active').value = cb.isActive === false ? 'false' : 'true';
          document.getElementById('combo-desc').value = cb.description || '';
          if (comboContainer) {
            comboContainer.textContent = '';
            (cb.items && cb.items.length ? cb.items : [{ productId: '', quantity: 1 }]).forEach(function (it) {
              appendComboItemRow(it.productId, it.quantity);
            });
          }
          if (comboTitleEl) comboTitleEl.textContent = 'Cập nhật Combo: ' + cb.id;
          if (comboSubmitEl) comboSubmitEl.textContent = 'Lưu cập nhật Combo';
          if (comboCancelBtn) comboCancelBtn.classList.remove('hidden');
          if (comboDrawer) {
            comboDrawer.open = true;
            comboDrawer.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }
        } catch (_) {}
        return;
      }

      var delBtn = ev.target.closest('[data-action="admin-delete-combo"]');
      if (delBtn) {
        var cid = delBtn.getAttribute('data-combo-id');
        var cname = delBtn.getAttribute('data-combo-name') || cid;
        if (!window.confirm('Xác nhận xóa bộ sưu tập "' + cname + '"? Thao tác sẽ được ghi vào Nhật ký kiểm toán.')) return;
        delBtn.disabled = true;
        try {
          await window.HDSClient.apiRequest('/api/v1/admin/combos/' + encodeURIComponent(cid), { method: 'DELETE' });
          try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã xóa Combo ' + cid + ' (đã ghi Audit Log).' })); } catch (_) {}
          window.location.reload();
        } catch (err) {
          showToast(err.message || 'Không thể xóa Combo.');
          delBtn.disabled = false;
        }
      }
    });

    comboForm.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      var isUpdate = comboMode && comboMode.value === 'update';
      var cid = comboIdEl ? comboIdEl.value.trim().toUpperCase() : '';
      var items = [];
      if (comboContainer) {
        comboContainer.querySelectorAll('.admin-combo-item-row').forEach(function (r) {
          var pid = r.querySelector('.combo-item-product').value;
          var qty = Number(r.querySelector('.combo-item-qty').value || 1);
          if (pid) items.push({ productId: pid, quantity: qty });
        });
      }
      var payload = {
        name: document.getElementById('combo-name').value.trim(),
        categoryId: document.getElementById('combo-cat').value,
        style: document.getElementById('combo-style').value,
        discountVnd: document.getElementById('combo-discount').value.trim(),
        isActive: document.getElementById('combo-active').value === 'true',
        description: document.getElementById('combo-desc').value.trim(),
        items: items,
      };
      if (!isUpdate && cid) payload.id = cid;
      if (comboSubmitEl) comboSubmitEl.disabled = true;
      try {
        if (isUpdate) {
          await window.HDSClient.apiRequest('/api/v1/admin/combos/' + encodeURIComponent(cid), {
            method: 'PUT',
            body: payload,
          });
          try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã cập nhật Combo ' + cid + ' (đã ghi Audit Log).' })); } catch (_) {}
        } else {
          await window.HDSClient.apiRequest('/api/v1/admin/combos', {
            method: 'POST',
            body: payload,
          });
          try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã tạo Combo mới (đã ghi Audit Log).' })); } catch (_) {}
        }
        window.location.reload();
      } catch (err) {
        showToast(err.message || 'Không thể lưu Combo.');
      } finally {
        if (comboSubmitEl) comboSubmitEl.disabled = false;
      }
    });
  }

  // 21. Admin HDS Express / HDS Truck Dispatch, Shipper & Driver Management & COD Settlement handlers
  var dspOrder = document.getElementById('dsp-order');
  var dspCarrier = document.getElementById('dsp-carrier');
  var dspShipperWrap = document.getElementById('dsp-shipper-wrap');
  var dspDriverWrap = document.getElementById('dsp-driver-wrap');
  var dspDriverSel = document.getElementById('dsp-driver');
  var dspHandoverWrap = document.getElementById('dsp-handover-wrap');
  var dspBulkyHint = document.getElementById('dsp-bulky-hint');
  if (dspCarrier) {
    function syncDispatchCarrierFields() {
      var code = dspCarrier.value;
      var isExpress = code === 'HDS_EXPRESS';
      var isTruck = code === 'SELF_TRUCK';
      var hasDriver = isTruck && Boolean(dspDriverSel && dspDriverSel.value);
      if (dspShipperWrap) dspShipperWrap.classList.toggle('hidden', !isExpress);
      if (dspDriverWrap) dspDriverWrap.classList.toggle('hidden', !isTruck);
      if (dspHandoverWrap) dspHandoverWrap.classList.toggle('hidden', isExpress || hasDriver);
    }
    function syncDispatchOrderRecommendation(autoSelect) {
      if (!dspOrder || !dspOrder.selectedOptions || !dspOrder.selectedOptions[0]) {
        if (dspBulkyHint) dspBulkyHint.classList.add('hidden');
        return;
      }
      var opt = dspOrder.selectedOptions[0];
      var rec = opt.getAttribute('data-recommended-carrier');
      var isBulky = opt.getAttribute('data-bulky') === '1';
      var reason = opt.getAttribute('data-bulky-reason') || '';
      if (dspBulkyHint && reason) {
        dspBulkyHint.textContent = (isBulky ? 'Khuyến nghị Xe tải nội bộ (Tài xế giao lắp): ' : 'Khuyến nghị HDS Express (Shipper): ') + reason;
        dspBulkyHint.classList.remove('hidden');
        dspBulkyHint.classList.toggle('alert-warning', isBulky);
        dspBulkyHint.classList.toggle('alert-info', !isBulky);
      }
      if (autoSelect && rec && dspCarrier.querySelector('option[value="' + rec + '"]')) {
        dspCarrier.value = rec;
      }
      syncDispatchCarrierFields();
    }
    dspCarrier.addEventListener('change', syncDispatchCarrierFields);
    if (dspDriverSel) dspDriverSel.addEventListener('change', syncDispatchCarrierFields);
    if (dspOrder) dspOrder.addEventListener('change', function () { syncDispatchOrderRecommendation(true); });
    syncDispatchOrderRecommendation(true);
  }

  var dispatchForm = document.getElementById('admin-dispatch-form');
  if (dispatchForm && window.HDSClient && window.HDSClient.apiRequest) {
    dispatchForm.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      var fd = new FormData(dispatchForm);
      var orderId = String(fd.get('orderId') || '').trim();
      if (!orderId) return showToast('Không có đơn hàng hợp lệ để điều phối.');
      var carrierCode = String(fd.get('carrierCode') || 'HDS_EXPRESS');
      var driverId = carrierCode === 'SELF_TRUCK' ? String(fd.get('driverId') || '').trim() : '';
      var payload = {
        carrierCode: carrierCode,
        shipperId: carrierCode === 'HDS_EXPRESS' ? String(fd.get('shipperId') || '').trim() : '',
        driverId: driverId,
        trackingCode: String(fd.get('trackingCode') || '').trim(),
        note: String(fd.get('note') || '').trim(),
        markHandedOver: carrierCode !== 'HDS_EXPRESS' && !driverId && Boolean(document.getElementById('dsp-handover') && document.getElementById('dsp-handover').checked),
      };
      try {
        var res = await window.HDSClient.apiRequest('/api/v1/admin/orders/' + encodeURIComponent(orderId) + '/dispatch', {
          method: 'POST',
          body: payload,
        });
        var tcode = res && res.shipment ? res.shipment.trackingCode : '';
        try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã tạo vận đơn ' + tcode + ' & điều phối thành công.' })); } catch (_) {}
        window.location.reload();
      } catch (err) {
        showToast(err.message || 'Không thể tạo vận đơn.');
      }
    });
  }

  var createDriverForm = document.getElementById('admin-create-driver-form');
  if (createDriverForm && window.HDSClient && window.HDSClient.apiRequest) {
    createDriverForm.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      var fd = new FormData(createDriverForm);
      try {
        await window.HDSClient.apiRequest('/api/v1/admin/drivers', {
          method: 'POST',
          body: {
            fullName: String(fd.get('fullName') || '').trim(),
            email: String(fd.get('email') || '').trim(),
            password: String(fd.get('password') || ''),
            phone: String(fd.get('phone') || '').trim(),
            vehiclePlate: String(fd.get('vehiclePlate') || '').trim(),
            payloadKg: Number(fd.get('payloadKg') || 1000),
            vehicleNote: String(fd.get('vehicleNote') || '').trim(),
            assistantName: String(fd.get('assistantName') || '').trim(),
            zone: String(fd.get('zone') || '').trim(),
          },
        });
        try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã tạo tài khoản Tài xế xe tải (HDS Truck).' })); } catch (_) {}
        window.location.reload();
      } catch (err) {
        showToast(err.message || 'Không thể tạo Tài xế.');
      }
    });
  }

  var grantDriverForm = document.getElementById('admin-grant-driver-form');
  if (grantDriverForm && window.HDSClient && window.HDSClient.apiRequest) {
    grantDriverForm.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      var fd = new FormData(grantDriverForm);
      var uid = String(fd.get('userId') || '').trim();
      if (!uid) return;
      try {
        await window.HDSClient.apiRequest('/api/v1/admin/drivers/' + encodeURIComponent(uid) + '/grant', {
          method: 'POST',
          body: {
            vehiclePlate: String(fd.get('vehiclePlate') || '').trim(),
            payloadKg: Number(fd.get('payloadKg') || 1000),
            vehicleNote: String(fd.get('vehicleNote') || '').trim(),
            assistantName: String(fd.get('assistantName') || '').trim(),
            zone: String(fd.get('zone') || '').trim(),
          },
        });
        try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã cấp quyền Tài xế xe tải thành công.' })); } catch (_) {}
        window.location.reload();
      } catch (err) {
        showToast(err.message || 'Không thể cấp quyền Tài xế.');
      }
    });
  }

  var createShipperForm = document.getElementById('admin-create-shipper-form');
  if (createShipperForm && window.HDSClient && window.HDSClient.apiRequest) {
    createShipperForm.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      var fd = new FormData(createShipperForm);
      try {
        await window.HDSClient.apiRequest('/api/v1/admin/shippers', {
          method: 'POST',
          body: {
            fullName: String(fd.get('fullName') || '').trim(),
            email: String(fd.get('email') || '').trim(),
            password: String(fd.get('password') || ''),
            phone: String(fd.get('phone') || '').trim(),
            zone: String(fd.get('zone') || '').trim(),
            vehicleNote: String(fd.get('vehicleNote') || '').trim(),
          },
        });
        try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã tạo tài khoản Shipper HDS Express.' })); } catch (_) {}
        window.location.reload();
      } catch (err) {
        showToast(err.message || 'Không thể tạo Shipper.');
      }
    });
  }

  var grantShipperForm = document.getElementById('admin-grant-shipper-form');
  if (grantShipperForm && window.HDSClient && window.HDSClient.apiRequest) {
    grantShipperForm.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      var fd = new FormData(grantShipperForm);
      var uid = String(fd.get('userId') || '').trim();
      if (!uid) return;
      try {
        await window.HDSClient.apiRequest('/api/v1/admin/shippers/' + encodeURIComponent(uid) + '/grant', {
          method: 'POST',
          body: {
            zone: String(fd.get('zone') || '').trim(),
            vehicleNote: String(fd.get('vehicleNote') || '').trim(),
          },
        });
        try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã cấp quyền Shipper thành công.' })); } catch (_) {}
        window.location.reload();
      } catch (err) {
        showToast(err.message || 'Không thể cấp quyền Shipper.');
      }
    });
  }

  document.addEventListener('click', async function (ev) {
    if (!window.HDSClient || !window.HDSClient.apiRequest) return;

    var revDriverBtn = ev.target.closest('[data-action="admin-revoke-driver"]');
    if (revDriverBtn) {
      var duid = revDriverBtn.getAttribute('data-user-id');
      var duname = revDriverBtn.getAttribute('data-user-name') || duid;
      if (!window.confirm('Thu hồi quyền Tài xế xe tải của ' + duname + '?')) return;
      revDriverBtn.disabled = true;
      try {
        await window.HDSClient.apiRequest('/api/v1/admin/drivers/' + encodeURIComponent(duid) + '/revoke', { method: 'POST', body: {} });
        try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã thu hồi quyền Tài xế xe tải.' })); } catch (_) {}
        window.location.reload();
      } catch (err) {
        showToast(err.message || 'Không thể thu hồi quyền.');
        revDriverBtn.disabled = false;
      }
      return;
    }

    var revBtn = ev.target.closest('[data-action="admin-revoke-shipper"]');
    if (revBtn) {
      var uid = revBtn.getAttribute('data-user-id');
      var uname = revBtn.getAttribute('data-user-name') || uid;
      if (!window.confirm('Thu hồi quyền Shipper của ' + uname + '?')) return;
      revBtn.disabled = true;
      try {
        await window.HDSClient.apiRequest('/api/v1/admin/shippers/' + encodeURIComponent(uid) + '/revoke', { method: 'POST', body: {} });
        try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã thu hồi quyền Shipper.' })); } catch (_) {}
        window.location.reload();
      } catch (err) {
        showToast(err.message || 'Không thể thu hồi quyền.');
        revBtn.disabled = false;
      }
      return;
    }

    var settleBtn = ev.target.closest('[data-action="admin-settle-cod"]');
    if (settleBtn) {
      var ordId = settleBtn.getAttribute('data-order-id');
      var ordCode = settleBtn.getAttribute('data-order-code') || ordId;
      var ref = window.prompt('Nhập mã phiếu thu / tham chiếu nộp quỹ COD cho đơn ' + ordCode + ':', 'COD-PT-' + ordCode.slice(-6));
      if (ref === null) return;
      settleBtn.disabled = true;
      try {
        await window.HDSClient.apiRequest('/api/v1/admin/orders/' + encodeURIComponent(ordId) + '/cod-settle', {
          method: 'POST',
          body: { evidenceRef: ref.trim(), note: 'Admin xác nhận Shipper đã nộp đủ tiền mặt COD' },
        });
        try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã xác nhận thu nộp COD cho đơn ' + ordCode + '.' })); } catch (_) {}
        window.location.reload();
      } catch (err) {
        showToast(err.message || 'Không thể đối soát COD.');
        settleBtn.disabled = false;
      }
      return;
    }

    // 23. Driver Portal actions (/driver)
    var dPickupBtn = ev.target.closest('[data-action="driver-pickup"]');
    if (dPickupBtn) {
      var dpOrdId = dPickupBtn.getAttribute('data-order-id');
      dPickupBtn.disabled = true;
      try {
        await window.HDSClient.apiRequest('/api/v1/driver/orders/' + encodeURIComponent(dpOrdId) + '/pickup', { method: 'POST', body: {} });
        try {
          window.sessionStorage.setItem('hds_driver_active_tab', 'driver-tab-transit');
          window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Xe tải đã xuất bến — đơn chuyển sang Đang giao & lắp đặt.' }));
        } catch (_) {}
        window.location.reload();
      } catch (err) {
        showToast(err.message || 'Không thể xác nhận xuất bến.', 'error');
        dPickupBtn.disabled = false;
      }
      return;
    }

    var dTrBtn = ev.target.closest('[data-action="driver-transit"]');
    if (dTrBtn) {
      var dtOrdId = dTrBtn.getAttribute('data-order-id');
      var dStage = dTrBtn.getAttribute('data-stage') || 'EN_ROUTE';
      dTrBtn.disabled = true;
      try {
        await window.HDSClient.apiRequest('/api/v1/driver/orders/' + encodeURIComponent(dtOrdId) + '/transit', {
          method: 'POST',
          body: { stage: dStage, note: dStage === 'INSTALLING' ? 'Đội xe tải đang lắp đặt tại nhà khách' : 'Xe tải đang trên đường đến địa chỉ giao hàng' },
        });
        showToast('Đã cập nhật tiến độ giao lắp cho khách.', 'success');
      } catch (err) {
        showToast(err.message || 'Không thể cập nhật tiến độ.', 'error');
      } finally {
        dTrBtn.disabled = false;
      }
      return;
    }

    // 22. Shipper Portal actions (/shipper)
    var pickupBtn = ev.target.closest('[data-action="shipper-pickup"]');
    if (pickupBtn) {
      var pOrdId = pickupBtn.getAttribute('data-order-id');
      pickupBtn.disabled = true;
      try {
        await window.HDSClient.apiRequest('/api/v1/shipper/orders/' + encodeURIComponent(pOrdId) + '/pickup', { method: 'POST', body: {} });
        try {
          window.sessionStorage.setItem('hds_shipper_active_tab', 'shipper-tab-transit');
          window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã xác nhận lấy hàng — đơn chuyển sang Đang giao.' }));
        } catch (_) {}
        window.location.reload();
      } catch (err) {
        showToast(err.message || 'Không thể xác nhận lấy hàng.', 'error');
        pickupBtn.disabled = false;
      }
      return;
    }

    var trBtn = ev.target.closest('[data-action="shipper-transit"]');
    if (trBtn) {
      var tOrdId = trBtn.getAttribute('data-order-id');
      var stage = trBtn.getAttribute('data-stage') || 'OUT_FOR_DELIVERY';
      trBtn.disabled = true;
      try {
        await window.HDSClient.apiRequest('/api/v1/shipper/orders/' + encodeURIComponent(tOrdId) + '/transit', {
          method: 'POST',
          body: { stage: stage, note: stage === 'AT_HUB' ? 'Đã nhập kho trung chuyển' : 'Shipper đang trên tuyến giao khách' },
        });
        showToast('Đã cập nhật chặng giao hàng cho khách.', 'success');
      } catch (err) {
        showToast(err.message || 'Không thể cập nhật chặng giao.', 'error');
      } finally {
        trBtn.disabled = false;
      }
    }
  });

  document.querySelectorAll('.shipper-complete-form').forEach(function (form) {
    form.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      if (!window.HDSClient || !window.HDSClient.apiRequest) return;
      var submitBtn = form.querySelector('button[type="submit"]');
      if (submitBtn && submitBtn.disabled) return;
      var oid = form.getAttribute('data-order-id');
      var isCod = form.getAttribute('data-is-cod') === '1';
      var noteEl = form.querySelector('input[name="recipientNote"]');
      var codEl = form.querySelector('input[name="codCollected"]');
      var codChecked = Boolean(codEl && codEl.checked);
      if (isCod && !codChecked) {
        return showToast('Đơn COD bắt buộc tick xác nhận đã thu đủ tiền mặt.', 'error');
      }
      if (submitBtn) submitBtn.disabled = true;
      try {
        await window.HDSClient.apiRequest('/api/v1/shipper/orders/' + encodeURIComponent(oid) + '/complete', {
          method: 'POST',
          body: { recipientNote: noteEl ? noteEl.value.trim() : '', codCollected: codChecked },
        });
        try {
          window.sessionStorage.setItem('hds_shipper_active_tab', 'shipper-tab-history');
          window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã giao hàng thành công!' }));
        } catch (_) {}
        window.location.reload();
      } catch (err) {
        showToast(err.message || 'Không thể hoàn tất giao hàng.', 'error');
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  });

  document.querySelectorAll('.shipper-fail-form').forEach(function (form) {
    form.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      if (!window.HDSClient || !window.HDSClient.apiRequest) return;
      var oid = form.getAttribute('data-order-id');
      var reasonEl = form.querySelector('input[name="reason"]');
      try {
        await window.HDSClient.apiRequest('/api/v1/shipper/orders/' + encodeURIComponent(oid) + '/fail', {
          method: 'POST',
          body: { reason: reasonEl ? reasonEl.value.trim() : '' },
        });
        try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã gửi báo cáo giao thất bại cho kho xử lý.' })); } catch (_) {}
        window.location.reload();
      } catch (err) {
        showToast(err.message || 'Không thể gửi báo cáo.', 'error');
      }
    });
  });

  document.querySelectorAll('.driver-complete-form').forEach(function (form) {
    form.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      if (!window.HDSClient || !window.HDSClient.apiRequest) return;
      var submitBtn = form.querySelector('button[type="submit"]');
      if (submitBtn && submitBtn.disabled) return;
      var oid = form.getAttribute('data-order-id');
      var isCod = form.getAttribute('data-is-cod') === '1';
      var isBulky = form.getAttribute('data-is-bulky') === '1';
      var noteEl = form.querySelector('input[name="recipientNote"]');
      var codEl = form.querySelector('input[name="codCollected"]');
      var instEl = form.querySelector('input[name="installationVerified"]');
      var codChecked = Boolean(codEl && codEl.checked);
      var instChecked = Boolean(instEl && instEl.checked);
      if (isBulky && !instChecked) {
        return showToast('Đơn cồng kềnh bắt buộc tick xác nhận đã lắp đặt & khách nghiệm thu.', 'error');
      }
      if (isCod && !codChecked) {
        return showToast('Đơn COD bắt buộc tick xác nhận đã thu đủ tiền mặt.', 'error');
      }
      if (submitBtn) submitBtn.disabled = true;
      try {
        await window.HDSClient.apiRequest('/api/v1/driver/orders/' + encodeURIComponent(oid) + '/complete', {
          method: 'POST',
          body: {
            recipientNote: noteEl ? noteEl.value.trim() : '',
            codCollected: codChecked,
            installationVerified: instChecked,
          },
        });
        try {
          window.sessionStorage.setItem('hds_driver_active_tab', 'driver-tab-history');
          window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã hoàn tất giao lắp & nghiệm thu!' }));
        } catch (_) {}
        window.location.reload();
      } catch (err) {
        showToast(err.message || 'Không thể hoàn tất chuyến giao lắp.', 'error');
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  });

  document.querySelectorAll('.driver-fail-form').forEach(function (form) {
    form.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      if (!window.HDSClient || !window.HDSClient.apiRequest) return;
      var oid = form.getAttribute('data-order-id');
      var reasonEl = form.querySelector('input[name="reason"]');
      try {
        await window.HDSClient.apiRequest('/api/v1/driver/orders/' + encodeURIComponent(oid) + '/fail', {
          method: 'POST',
          body: { reason: reasonEl ? reasonEl.value.trim() : '' },
        });
        try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đã gửi báo cáo giao lắp thất bại cho kho xử lý.' })); } catch (_) {}
        window.location.reload();
      } catch (err) {
        showToast(err.message || 'Không thể gửi báo cáo.', 'error');
      }
    });
  });

  // 24. Order Detail manual refresh + visibilitychange live status sync (for COD / PAID / SHIPPING updates)
  var orderSyncNode = document.querySelector('[data-order-live-sync]');
  if (orderSyncNode) {
    var syncOrderId = orderSyncNode.getAttribute('data-order-live-sync');
    var syncStatus = orderSyncNode.getAttribute('data-order-live-status') || '';
    var syncTracking = orderSyncNode.getAttribute('data-order-live-tracking') || '';
    var syncBtn = orderSyncNode.querySelector('[data-action="order-manual-refresh"]');
    if (syncBtn) {
      syncBtn.addEventListener('click', function () {
        syncBtn.disabled = true;
        window.location.reload();
      });
    }
    document.addEventListener('visibilitychange', function () {
      if (document.hidden || !syncOrderId) return;
      if (['COMPLETED', 'CANCELLED', 'REFUNDED'].indexOf(syncStatus) !== -1) return;
      fetch('/api/v1/orders/' + encodeURIComponent(syncOrderId) + '/payment-status', {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (data) {
          if (!data || !data.status) return;
          var nextTrack = data.trackingCode || '';
          if (data.status !== syncStatus || nextTrack !== syncTracking) {
            try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đơn hàng vừa có cập nhật mới — đã tự đồng bộ.' })); } catch (_) {}
            window.location.reload();
          }
        })
        .catch(function () {});
    });
  }
  // 25. Live 15-minute PENDING order countdown + automatic server expiry sync at 00:00
  var countdownNodes = document.querySelectorAll('[data-pending-countdown]');
  if (countdownNodes.length > 0) {
    var expirySyncFired = {};
    function formatRemaining(ms) {
      var totalSec = Math.max(0, Math.floor(ms / 1000));
      var mins = Math.floor(totalSec / 60);
      var secs = totalSec % 60;
      return String(mins).padStart(2, '0') + ':' + String(secs).padStart(2, '0');
    }
    function tickCountdowns() {
      var now = Date.now();
      countdownNodes.forEach(function (el) {
        var iso = el.getAttribute('data-pending-countdown') || '';
        var expMs = Date.parse(iso);
        if (!Number.isFinite(expMs)) return;
        var rem = expMs - now;
        var oid = el.getAttribute('data-order-id') || '';
        if (rem <= 0) {
          el.textContent = 'Hết hạn — đang hủy...';
          el.classList.remove('badge-amber');
          el.classList.add('badge-danger');
          if (oid && !expirySyncFired[oid] && document.querySelector('[data-order-live-sync="' + oid + '"]')) {
            expirySyncFired[oid] = true;
            fetch('/api/v1/orders/' + encodeURIComponent(oid) + '/payment-status', {
              credentials: 'same-origin',
              cache: 'no-store',
              headers: { Accept: 'application/json' },
            })
              .then(function (r) { return r.ok ? r.json() : null; })
              .then(function (d) {
                if (d && d.status && d.status !== 'PENDING') {
                  try { window.sessionStorage.setItem('hds_flash_toast', JSON.stringify({ message: 'Đơn hàng đã hết hạn chờ xử lý 15 phút và tự động hủy.' })); } catch (_) {}
                  window.location.reload();
                } else {
                  window.setTimeout(function () { expirySyncFired[oid] = false; }, 10000);
                }
              })
              .catch(function () {
                window.setTimeout(function () { expirySyncFired[oid] = false; }, 10000);
              });
          }
          return;
        }
        el.textContent = 'Còn ' + formatRemaining(rem);
        if (rem <= 3 * 60 * 1000) {
          el.classList.remove('badge-amber');
          el.classList.add('badge-danger');
        }
      });
    }
    tickCountdowns();
    window.setInterval(tickCountdowns, 1000);
  }
})();
