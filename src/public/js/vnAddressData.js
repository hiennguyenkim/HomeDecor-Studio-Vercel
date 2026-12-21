/* Self-hosted Vietnam administrative datasets (63 provinces 3-tier + 34 merged 2-tier)
 * + same-origin OpenStreetMap Nominatim street autocomplete (/api/v1/address/suggest-streets).
 * Strict CSP safe: zero external browser fetch, zero inline script/style.
 */
(function initVnAddressModule() {
  'use strict';

  var FALLBACK_63 = [
    ['TP. Hồ Chí Minh', [['Quận 1', ['Phường Bến Nghé', 'Phường Bến Thành', 'Phường Đa Kao']], ['Quận 3', ['Phường Võ Thị Sáu']], ['Quận 7', ['Phường Tân Phong', 'Phường Phú Mỹ']], ['TP. Thủ Đức', ['Phường Thảo Điền', 'Phường An Phú']]]],
    ['Hà Nội', [['Quận Hoàn Kiếm', ['Phường Tràng Tiền', 'Phường Hàng Bài']], ['Quận Cầu Giấy', ['Phường Dịch Vọng', 'Phường Trung Hòa']], ['Quận Đống Đa', ['Phường Láng Hạ']]]],
    ['Đà Nẵng', [['Quận Hải Châu', ['Phường Thạch Thang', 'Phường Hải Châu 1']], ['Quận Sơn Trà', ['Phường Phước Mỹ']]]],
    ['Bình Dương', [['TP. Thủ Dầu Một', ['Phường Phú Cường']], ['TP. Dĩ An', ['Phường Dĩ An']]]],
    ['Đồng Nai', [['TP. Biên Hòa', ['Phường Tân Phong', 'Phường Quyết Thắng']]]],
    ['Cần Thơ', [['Quận Ninh Kiều', ['Phường Tân An', 'Phường Xuân Khánh']]]],
  ];

  var datasetCache = {
    '63': null,
    '34': null,
  };
  var loadPromises = {};

  function loadDataset(mode) {
    var key = mode === '34' ? '34' : '63';
    if (datasetCache[key]) return Promise.resolve(datasetCache[key]);
    if (loadPromises[key]) return loadPromises[key];
    var url = key === '34' ? '/data/vn-admin-34.json' : '/data/vn-admin-63.json';
    loadPromises[key] = fetch(url, { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (json) {
        if (Array.isArray(json) && json.length >= 30) {
          datasetCache[key] = json;
          return json;
        }
        return key === '63' ? FALLBACK_63 : [];
      })
      .catch(function () {
        return key === '63' ? FALLBACK_63 : [];
      });
    return loadPromises[key];
  }

  function foldVi(str) {
    return String(str || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/Đ/g, 'D')
      .toLowerCase()
      .replace(/[.,/\\-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function findProvinceTuple(list, raw) {
    var key = foldVi(raw);
    if (!key || !Array.isArray(list)) return null;
    for (var i = 0; i < list.length; i += 1) {
      var name = list[i][0];
      var nKey = foldVi(name);
      if (key === nKey || (key === 'tphcm' && nKey.indexOf('ho chi minh') !== -1) || (key === 'hn' && nKey === 'ha noi')) {
        return list[i];
      }
    }
    for (var j = 0; j < list.length; j += 1) {
      var pKey = foldVi(list[j][0]);
      if (pKey.indexOf(key) !== -1 || key.indexOf(pKey) !== -1) {
        return list[j];
      }
    }
    return null;
  }

  function findDistrictTuple(provinceTuple, rawDistrict) {
    if (!provinceTuple || !Array.isArray(provinceTuple[1])) return null;
    var key = foldVi(rawDistrict);
    if (!key) return null;
    var districts = provinceTuple[1];
    for (var i = 0; i < districts.length; i += 1) {
      var dKey = foldVi(districts[i][0]);
      if (key === dKey) return districts[i];
    }
    for (var j = 0; j < districts.length; j += 1) {
      var k = foldVi(districts[j][0]);
      if (k.indexOf(key) !== -1 || key.indexOf(k) !== -1) return districts[j];
    }
    return null;
  }

  function fillDatalist(listEl, values) {
    if (!listEl) return;
    while (listEl.firstChild) listEl.removeChild(listEl.firstChild);
    for (var i = 0; i < values.length; i += 1) {
      var opt = document.createElement('option');
      opt.value = values[i];
      listEl.appendChild(opt);
    }
  }

  function bindForm(root) {
    var mode = '63';
    var activeData = FALLBACK_63;
    var provinceInput = root.querySelector('[data-vn-province="1"]');
    var districtInput = root.querySelector('[data-vn-district="1"]');
    var districtWrap = root.querySelector('[data-vn-district-wrap="1"]');
    var wardInput = root.querySelector('[data-vn-ward="1"]');
    var streetInput = root.querySelector('[data-vn-street="1"]');
    var streetDropdown = root.querySelector('[data-vn-street-dropdown="1"]');
    var statusEl = root.querySelector('[data-vn-data-status="1"]');
    var previewEl = root.querySelector('[data-vn-preview="1"]');

    var pList = provinceInput && provinceInput.getAttribute('list') ? document.getElementById(provinceInput.getAttribute('list')) : null;
    var dList = districtInput && districtInput.getAttribute('list') ? document.getElementById(districtInput.getAttribute('list')) : null;
    var wList = wardInput && wardInput.getAttribute('list') ? document.getElementById(wardInput.getAttribute('list')) : null;

    var suggestTimer = null;
    var lastSuggestQuery = '';

    function refreshProvinces() {
      fillDatalist(pList, activeData.map(function (p) { return p[0]; }));
      updateDistrictOptions();
    }

    function updateDistrictOptions() {
      if (mode === '34') {
        if (districtWrap) districtWrap.classList.add('hidden');
        if (districtInput) districtInput.value = '';
        fillDatalist(dList, []);
        var p34 = findProvinceTuple(activeData, provinceInput ? provinceInput.value : '');
        fillDatalist(wList, p34 && Array.isArray(p34[1]) ? p34[1] : []);
        return;
      }
      if (districtWrap) districtWrap.classList.remove('hidden');
      var p63 = findProvinceTuple(activeData, provinceInput ? provinceInput.value : '');
      fillDatalist(dList, p63 && Array.isArray(p63[1]) ? p63[1].map(function (d) { return d[0]; }) : []);
      updateWardOptions();
    }

    function updateWardOptions() {
      if (mode === '34') {
        var p34 = findProvinceTuple(activeData, provinceInput ? provinceInput.value : '');
        fillDatalist(wList, p34 && Array.isArray(p34[1]) ? p34[1] : []);
        return;
      }
      var p63 = findProvinceTuple(activeData, provinceInput ? provinceInput.value : '');
      var d63 = findDistrictTuple(p63, districtInput ? districtInput.value : '');
      fillDatalist(wList, d63 && Array.isArray(d63[1]) ? d63[1] : []);
    }

    function composePreview() {
      var street = streetInput ? streetInput.value.trim() : '';
      var ward = wardInput ? wardInput.value.trim() : '';
      var district = mode === '63' && districtInput ? districtInput.value.trim() : '';
      var province = provinceInput ? provinceInput.value.trim() : '';
      var full = [street, ward, district, province].filter(Boolean).join(', ');
      if (previewEl) {
        previewEl.textContent = full
          ? 'Địa chỉ giao hàng: ' + full
          : 'Mẹo: chọn 63 tỉnh (3 cấp) hoặc 34 tỉnh mới (2 cấp); gõ >=3 ký tự ở ô đường để gợi ý địa chỉ thật.';
      }
    }

    function notifyProvinceChange() {
      if (!provinceInput) return;
      provinceInput.dispatchEvent(new Event('input', { bubbles: true }));
      provinceInput.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function hideStreetDropdown() {
      if (!streetDropdown) return;
      streetDropdown.hidden = true;
      while (streetDropdown.firstChild) streetDropdown.removeChild(streetDropdown.firstChild);
    }

    function renderStreetSuggestions(items) {
      if (!streetDropdown) return;
      while (streetDropdown.firstChild) streetDropdown.removeChild(streetDropdown.firstChild);
      if (!Array.isArray(items) || items.length === 0) {
        streetDropdown.hidden = true;
        return;
      }
      items.forEach(function (it) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'vn-street-opt';
        btn.setAttribute('role', 'option');
        var strong = document.createElement('strong');
        strong.textContent = it.street || it.label;
        var small = document.createElement('small');
        small.textContent = it.label;
        btn.appendChild(strong);
        btn.appendChild(small);
        btn.addEventListener('click', function () {
          if (streetInput) streetInput.value = it.street || it.label;
          if (provinceInput && it.province) provinceInput.value = it.province;
          updateDistrictOptions();
          if (mode === '63' && districtInput && it.district) districtInput.value = it.district;
          updateWardOptions();
          if (wardInput && it.ward) wardInput.value = it.ward;
          composePreview();
          notifyProvinceChange();
          hideStreetDropdown();
        });
        streetDropdown.appendChild(btn);
      });
      streetDropdown.hidden = false;
    }

    function scheduleStreetSuggest() {
      if (!streetInput || !streetDropdown) return;
      var q = streetInput.value.trim();
      if (q.length < 3) {
        hideStreetDropdown();
        return;
      }
      var prov = provinceInput ? provinceInput.value.trim() : '';
      var sig = mode + '|' + prov + '|' + q;
      if (sig === lastSuggestQuery) return;
      window.clearTimeout(suggestTimer);
      suggestTimer = window.setTimeout(function () {
        lastSuggestQuery = sig;
        var url = '/api/v1/address/suggest-streets?q=' + encodeURIComponent(q) + '&province=' + encodeURIComponent(prov);
        fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (data) {
            if (!data || !Array.isArray(data.suggestions)) {
              hideStreetDropdown();
              return;
            }
            renderStreetSuggestions(data.suggestions);
          })
          .catch(hideStreetDropdown);
      }, 450);
    }

    function switchMode(nextMode) {
      mode = nextMode === '34' ? '34' : '63';
      root.querySelectorAll('[data-vn-admin-mode]').forEach(function (b) {
        var active = b.getAttribute('data-vn-admin-mode') === mode;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      if (statusEl) {
        statusEl.textContent = mode === '34' ? 'Đang tải 34 tỉnh/TP (2 cấp)...' : 'Đang tải 63 tỉnh/TP (3 cấp)...';
      }
      loadDataset(mode).then(function (data) {
        activeData = data;
        refreshProvinces();
        composePreview();
        if (statusEl) {
          statusEl.textContent = mode === '34'
            ? 'Đã nạp ' + data.length + ' tỉnh/TP mới (2 cấp · 3.321 phường/xã).'
            : 'Đã nạp ' + data.length + ' tỉnh/TP (3 cấp · 696 quận/huyện · 10.051 phường/xã).';
        }
      });
    }

    root.querySelectorAll('[data-vn-admin-mode]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        switchMode(btn.getAttribute('data-vn-admin-mode'));
      });
    });

    if (provinceInput) {
      provinceInput.addEventListener('input', function () {
        updateDistrictOptions();
        composePreview();
      });
      provinceInput.addEventListener('change', function () {
        updateDistrictOptions();
        composePreview();
      });
    }
    if (districtInput) {
      districtInput.addEventListener('input', function () {
        updateWardOptions();
        composePreview();
      });
      districtInput.addEventListener('change', function () {
        updateWardOptions();
        composePreview();
      });
    }
    if (wardInput) {
      wardInput.addEventListener('input', composePreview);
      wardInput.addEventListener('change', composePreview);
    }
    if (streetInput) {
      streetInput.addEventListener('input', function () {
        composePreview();
        scheduleStreetSuggest();
      });
      streetInput.addEventListener('keydown', function (ev) {
        if (ev.key === 'Escape') hideStreetDropdown();
      });
    }

    document.addEventListener('click', function (ev) {
      if (streetDropdown && !streetDropdown.hidden && !root.contains(ev.target)) {
        hideStreetDropdown();
      }
    });

    root.querySelectorAll('[data-vn-quick-province]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (!provinceInput) return;
        provinceInput.value = btn.getAttribute('data-vn-quick-province') || '';
        if (districtInput) districtInput.value = '';
        if (wardInput) wardInput.value = '';
        updateDistrictOptions();
        composePreview();
        notifyProvinceChange();
        if (mode === '63' && districtInput) districtInput.focus();
        else if (wardInput) wardInput.focus();
      });
    });

    root.querySelectorAll('[data-apply-saved-address]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        try {
          var addr = JSON.parse(btn.getAttribute('data-apply-saved-address') || '{}');
          if (provinceInput) provinceInput.value = addr.province || '';
          updateDistrictOptions();
          if (mode === '63' && districtInput) districtInput.value = addr.district || '';
          updateWardOptions();
          if (wardInput) wardInput.value = addr.ward || '';
          if (streetInput) streetInput.value = addr.street || addr.fullLine || '';
          composePreview();
          notifyProvinceChange();
        } catch (_) {}
      });
    });

    // Load full 63-province dataset right away (cached by browser & Edge CDN)
    switchMode('63');
  }

  window.HDS_VN_ADDRESSES_LOADED = true;
  document.querySelectorAll('[data-vn-address-form="1"]').forEach(bindForm);
})();
