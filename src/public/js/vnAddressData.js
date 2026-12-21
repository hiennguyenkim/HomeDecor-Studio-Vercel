/* Self-hosted Vietnam 3-tier address dataset & cascading autocomplete (0 CDN, strict CSP safe) */
(function initVnAddressModule() {
  'use strict';

  var VN_ADDRESSES = [
    {
      name: 'TP. Hồ Chí Minh',
      short: 'TP.HCM',
      quick: true,
      districts: [
        { name: 'Quận 1', wards: ['Phường Bến Nghé', 'Phường Bến Thành', 'Phường Đa Kao', 'Phường Nguyễn Thái Bình', 'Phường Phạm Ngũ Lão', 'Phường Tân Định'] },
        { name: 'Quận 3', wards: ['Phường Võ Thị Sáu', 'Phường 1', 'Phường 4', 'Phường 5', 'Phường 9', 'Phường 14'] },
        { name: 'Quận 4', wards: ['Phường 1', 'Phường 4', 'Phường 6', 'Phường 13', 'Phường 18'] },
        { name: 'Quận 5', wards: ['Phường 1', 'Phường 4', 'Phường 7', 'Phường 11', 'Phường 14'] },
        { name: 'Quận 7', wards: ['Phường Tân Phong', 'Phường Tân Phú', 'Phường Tân Quy', 'Phường Phú Mỹ', 'Phường Bình Thuận', 'Phường Tân Hưng'] },
        { name: 'Quận 10', wards: ['Phường 1', 'Phường 4', 'Phường 8', 'Phường 12', 'Phường 14', 'Phường 15'] },
        { name: 'Quận Bình Thạnh', wards: ['Phường 1', 'Phường 11', 'Phường 14', 'Phường 19', 'Phường 22', 'Phường 25'] },
        { name: 'Quận Phú Nhuận', wards: ['Phường 1', 'Phường 5', 'Phường 8', 'Phường 10', 'Phường 15'] },
        { name: 'Quận Tân Bình', wards: ['Phường 1', 'Phường 2', 'Phường 4', 'Phường 12', 'Phường 13', 'Phường 15'] },
        { name: 'Quận Gò Vấp', wards: ['Phường 1', 'Phường 5', 'Phường 7', 'Phường 10', 'Phường 16', 'Phường 17'] },
        { name: 'TP. Thủ Đức', wards: ['Phường Thảo Điền', 'Phường An Phú', 'Phường Thủ Thiêm', 'Phường Hiệp Bình Chánh', 'Phường Linh Trung', 'Phường Phước Long B'] },
        { name: 'Huyện Bình Chánh', wards: ['Xã Bình Hưng', 'Xã Phong Phú', 'Xã Tân Kiên', 'Xã Vĩnh Lộc A', 'Thị trấn Tân Túc'] },
      ],
    },
    {
      name: 'Hà Nội',
      short: 'Hà Nội',
      quick: true,
      districts: [
        { name: 'Quận Hoàn Kiếm', wards: ['Phường Hàng Bạc', 'Phường Hàng Bài', 'Phường Hàng Trống', 'Phường Cửa Nam', 'Phường Tràng Tiền'] },
        { name: 'Quận Ba Đình', wards: ['Phường Kim Mã', 'Phường Giảng Võ', 'Phường Liễu Giai', 'Phường Ngọc Hà', 'Phường Đội Cấn'] },
        { name: 'Quận Đống Đa', wards: ['Phường Láng Hạ', 'Phường Ô Chợ Dừa', 'Phường Trung Liệt', 'Phường Khâm Thiên', 'Phường Phương Mai'] },
        { name: 'Quận Cầu Giấy', wards: ['Phường Dịch Vọng', 'Phường Dịch Vọng Hậu', 'Phường Trung Hòa', 'Phường Yên Hòa', 'Phường Mai Dịch'] },
        { name: 'Quận Hai Bà Trưng', wards: ['Phường Bách Khoa', 'Phường Bạch Mai', 'Phường Minh Khai', 'Phường Lê Đại Hành', 'Phường Vĩnh Tuy'] },
        { name: 'Quận Thanh Xuân', wards: ['Phường Nhân Chính', 'Phường Khương Trung', 'Phường Thanh Xuân Trung', 'Phường Thượng Đình'] },
        { name: 'Quận Tây Hồ', wards: ['Phường Bưởi', 'Phường Nhật Tân', 'Phường Quảng An', 'Phường Xuân La', 'Phường Phú Thượng'] },
        { name: 'Quận Nam Từ Liêm', wards: ['Phường Mỹ Đình 1', 'Phường Mỹ Đình 2', 'Phường Mễ Trì', 'Phường Tây Mỗ', 'Phường Trung Văn'] },
        { name: 'Quận Hà Đông', wards: ['Phường Mộ Lao', 'Phường Văn Quán', 'Phường Vạn Phúc', 'Phường Dương Nội', 'Phường Quang Trung'] },
      ],
    },
    {
      name: 'Đà Nẵng',
      short: 'Đà Nẵng',
      quick: true,
      districts: [
        { name: 'Quận Hải Châu', wards: ['Phường Thạch Thang', 'Phường Hải Châu 1', 'Phường Phước Ninh', 'Phường Hòa Thuận Đông', 'Phường Thuận Phước'] },
        { name: 'Quận Thanh Khê', wards: ['Phường Vĩnh Trung', 'Phường Tân Chính', 'Phường Xuân Hà', 'Phường An Khê'] },
        { name: 'Quận Sơn Trà', wards: ['Phường An Hải Bắc', 'Phường Phước Mỹ', 'Phường Mân Thái', 'Phường Thọ Quang'] },
        { name: 'Quận Ngũ Hành Sơn', wards: ['Phường Mỹ An', 'Phường Khuê Mỹ', 'Phường Hòa Hải', 'Phường Hòa Quý'] },
        { name: 'Quận Cẩm Lệ', wards: ['Phường Khuê Trung', 'Phường Hòa Thọ Đông', 'Phường Hòa Xuân'] },
      ],
    },
    {
      name: 'Bình Dương',
      short: 'Bình Dương',
      quick: true,
      districts: [
        { name: 'TP. Thủ Dầu Một', wards: ['Phường Phú Cường', 'Phường Chánh Nghĩa', 'Phường Hiệp Thành', 'Phường Phú Hòa', 'Phường Hòa Phú'] },
        { name: 'TP. Dĩ An', wards: ['Phường Dĩ An', 'Phường Đông Hòa', 'Phường An Bình', 'Phường Tân Đông Hiệp'] },
        { name: 'TP. Thuận An', wards: ['Phường Lái Thiêu', 'Phường An Phú', 'Phường Thuận Giao', 'Phường Bình Hòa'] },
      ],
    },
    {
      name: 'Đồng Nai',
      short: 'Đồng Nai',
      quick: true,
      districts: [
        { name: 'TP. Biên Hòa', wards: ['Phường Trảng Dài', 'Phường Tân Phong', 'Phường Quyết Thắng', 'Phường Thống Nhất', 'Phường Long Bình'] },
        { name: 'TP. Long Khánh', wards: ['Phường Xuân An', 'Phường Xuân Trung', 'Phường Xuân Hòa'] },
        { name: 'Huyện Long Thành', wards: ['Thị trấn Long Thành', 'Xã An Phước', 'Xã Tam An'] },
      ],
    },
    {
      name: 'Cần Thơ',
      short: 'Cần Thơ',
      quick: true,
      districts: [
        { name: 'Quận Ninh Kiều', wards: ['Phường Tân An', 'Phường Xuân Khánh', 'Phường An Khánh', 'Phường Hưng Lợi', 'Phường Cái Khế'] },
        { name: 'Quận Cái Răng', wards: ['Phường Lê Bình', 'Phường Hưng Phú', 'Phường Ba Láng'] },
        { name: 'Quận Bình Thủy', wards: ['Phường Bình Thủy', 'Phường An Thới', 'Phường Trà Nóc'] },
      ],
    },
    {
      name: 'Hải Phòng',
      short: 'Hải Phòng',
      quick: false,
      districts: [
        { name: 'Quận Hồng Bàng', wards: ['Phường Minh Khai', 'Phường Hoàng Văn Thụ', 'Phường Phan Bội Châu', 'Phường Sở Dầu'] },
        { name: 'Quận Ngô Quyền', wards: ['Phường Cầu Đất', 'Phường Lạch Tray', 'Phường Máy Tơ', 'Phường Đằng Giang'] },
        { name: 'Quận Lê Chân', wards: ['Phường An Biên', 'Phường Cát Dài', 'Phường Hồ Nam', 'Phường Kênh Dương'] },
      ],
    },
    {
      name: 'Khánh Hòa',
      short: 'Khánh Hòa',
      quick: false,
      districts: [
        { name: 'TP. Nha Trang', wards: ['Phường Lộc Thọ', 'Phường Phước Hải', 'Phường Tân Lập', 'Phường Vĩnh Hải', 'Phường Vĩnh Nguyên'] },
        { name: 'TP. Cam Ranh', wards: ['Phường Cam Lộc', 'Phường Cam Phú', 'Phường Ba Ngòi'] },
      ],
    },
    {
      name: 'Bà Rịa - Vũng Tàu',
      short: 'Vũng Tàu',
      quick: false,
      districts: [
        { name: 'TP. Vũng Tàu', wards: ['Phường 1', 'Phường 2', 'Phường 7', 'Phường Thắng Tam', 'Phường Rạch Dừa'] },
        { name: 'TP. Bà Rịa', wards: ['Phường Phước Trung', 'Phường Long Toàn', 'Phường Long Hương'] },
      ],
    },
    {
      name: 'Long An',
      short: 'Long An',
      quick: false,
      districts: [
        { name: 'TP. Tân An', wards: ['Phường 1', 'Phường 2', 'Phường 4', 'Phường 6'] },
        { name: 'Huyện Đức Hòa', wards: ['Thị trấn Hậu Nghĩa', 'Thị trấn Đức Hòa', 'Xã Mỹ Hạnh Nam'] },
      ],
    },
    {
      name: 'Bắc Ninh',
      short: 'Bắc Ninh',
      quick: false,
      districts: [
        { name: 'TP. Bắc Ninh', wards: ['Phường Suối Hoa', 'Phường Ninh Xá', 'Phường Tiền An', 'Phường Võ Cường'] },
        { name: 'TP. Từ Sơn', wards: ['Phường Đông Ngàn', 'Phường Trang Hạ', 'Phường Tân Hồng'] },
      ],
    },
    {
      name: 'Thừa Thiên Huế',
      short: 'Huế',
      quick: false,
      districts: [
        { name: 'TP. Huế', wards: ['Phường Vĩnh Ninh', 'Phường Phú Hội', 'Phường Thuận Hòa', 'Phường Xuân Phú', 'Phường An Cựu'] },
      ],
    },
    {
      name: 'Lâm Đồng',
      short: 'Lâm Đồng',
      quick: false,
      districts: [
        { name: 'TP. Đà Lạt', wards: ['Phường 1', 'Phường 2', 'Phường 4', 'Phường 8', 'Phường 10'] },
        { name: 'TP. Bảo Lộc', wards: ['Phường 1', 'Phường 2', 'Phường Lộc Sơn'] },
      ],
    },
    {
      name: 'Quảng Ninh',
      short: 'Quảng Ninh',
      quick: false,
      districts: [
        { name: 'TP. Hạ Long', wards: ['Phường Bãi Cháy', 'Phường Hồng Gai', 'Phường Hồng Hải', 'Phường Cao Thắng'] },
      ],
    },
    {
      name: 'Nghệ An',
      short: 'Nghệ An',
      quick: false,
      districts: [
        { name: 'TP. Vinh', wards: ['Phường Hưng Bình', 'Phường Lê Mao', 'Phường Trường Thi', 'Phường Quang Trung'] },
      ],
    },
    {
      name: 'Thanh Hóa',
      short: 'Thanh Hóa',
      quick: false,
      districts: [
        { name: 'TP. Thanh Hóa', wards: ['Phường Điện Biên', 'Phường Ba Đình', 'Phường Đông Sơn', 'Phường Lam Sơn'] },
      ],
    },
    {
      name: 'Tây Ninh',
      short: 'Tây Ninh',
      quick: false,
      districts: [
        { name: 'TP. Tây Ninh', wards: ['Phường 1', 'Phường 2', 'Phường 3', 'Phường Hiệp Ninh'] },
      ],
    },
    {
      name: 'Kiên Giang',
      short: 'Kiên Giang',
      quick: false,
      districts: [
        { name: 'TP. Rạch Giá', wards: ['Phường Vĩnh Thanh Vân', 'Phường Vĩnh Bảo', 'Phường An Hòa'] },
        { name: 'TP. Phú Quốc', wards: ['Phường Dương Đông', 'Phường An Thới', 'Xã Cửa Dương'] },
      ],
    },
  ];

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

  function findProvinceEntry(raw) {
    var key = foldVi(raw);
    if (!key) return null;
    for (var i = 0; i < VN_ADDRESSES.length; i += 1) {
      var p = VN_ADDRESSES[i];
      var pKey = foldVi(p.name);
      var sKey = foldVi(p.short);
      if (key === pKey || key === sKey || pKey.indexOf(key) !== -1 || key.indexOf(pKey) !== -1) {
        return p;
      }
    }
    return null;
  }

  function findDistrictEntry(provinceEntry, rawDistrict) {
    if (!provinceEntry) return null;
    var key = foldVi(rawDistrict);
    if (!key) return null;
    for (var i = 0; i < provinceEntry.districts.length; i += 1) {
      var d = provinceEntry.districts[i];
      var dKey = foldVi(d.name);
      if (key === dKey || dKey.indexOf(key) !== -1 || key.indexOf(dKey) !== -1) {
        return d;
      }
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
    var provinceInput = root.querySelector('[data-vn-province="1"]');
    var districtInput = root.querySelector('[data-vn-district="1"]');
    var wardInput = root.querySelector('[data-vn-ward="1"]');
    var streetInput = root.querySelector('[data-vn-street="1"]');
    var combinedInput = root.querySelector('[data-vn-combined="1"]');
    var previewEl = root.querySelector('[data-vn-preview="1"]');
    var pList = provinceInput && provinceInput.getAttribute('list') ? document.getElementById(provinceInput.getAttribute('list')) : null;
    var dList = districtInput && districtInput.getAttribute('list') ? document.getElementById(districtInput.getAttribute('list')) : null;
    var wList = wardInput && wardInput.getAttribute('list') ? document.getElementById(wardInput.getAttribute('list')) : null;

    if (pList) {
      fillDatalist(pList, VN_ADDRESSES.map(function (p) { return p.name; }));
    }

    function updateDistrictOptions() {
      var pEntry = findProvinceEntry(provinceInput ? provinceInput.value : '');
      fillDatalist(dList, pEntry ? pEntry.districts.map(function (d) { return d.name; }) : []);
      updateWardOptions();
    }

    function updateWardOptions() {
      var pEntry = findProvinceEntry(provinceInput ? provinceInput.value : '');
      var dEntry = findDistrictEntry(pEntry, districtInput ? districtInput.value : '');
      fillDatalist(wList, dEntry ? dEntry.wards : []);
    }

    function composeAddress() {
      var street = streetInput ? streetInput.value.trim() : '';
      var ward = wardInput ? wardInput.value.trim() : '';
      var district = districtInput ? districtInput.value.trim() : '';
      var province = provinceInput ? provinceInput.value.trim() : '';
      var parts = [street, ward, district].filter(Boolean);
      var line = parts.join(', ');
      if (combinedInput && parts.length > 0) {
        combinedInput.value = line;
      }
      if (previewEl) {
        var full = [line, province].filter(Boolean).join(', ');
        previewEl.textContent = full ? 'Địa chỉ giao hàng: ' + full : 'Gợi ý: chọn nhanh tỉnh/thành hoặc gõ có/không dấu để tự lọc quận/huyện và phường/xã.';
      }
    }

    function notifyProvinceChange() {
      if (!provinceInput) return;
      provinceInput.dispatchEvent(new Event('input', { bubbles: true }));
      provinceInput.dispatchEvent(new Event('change', { bubbles: true }));
    }

    if (provinceInput) {
      provinceInput.addEventListener('input', function () {
        updateDistrictOptions();
        composeAddress();
      });
      provinceInput.addEventListener('change', function () {
        updateDistrictOptions();
        composeAddress();
      });
    }
    if (districtInput) {
      districtInput.addEventListener('input', function () {
        updateWardOptions();
        composeAddress();
      });
      districtInput.addEventListener('change', function () {
        updateWardOptions();
        composeAddress();
      });
    }
    if (wardInput) {
      wardInput.addEventListener('input', composeAddress);
      wardInput.addEventListener('change', composeAddress);
    }
    if (streetInput) {
      streetInput.addEventListener('input', composeAddress);
    }

    root.querySelectorAll('[data-vn-quick-province]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (!provinceInput) return;
        provinceInput.value = btn.getAttribute('data-vn-quick-province') || '';
        if (districtInput) districtInput.value = '';
        if (wardInput) wardInput.value = '';
        updateDistrictOptions();
        composeAddress();
        notifyProvinceChange();
        if (districtInput) districtInput.focus();
      });
    });

    root.querySelectorAll('[data-apply-saved-address]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var raw = btn.getAttribute('data-apply-saved-address') || '';
        try {
          var addr = JSON.parse(raw);
          if (provinceInput) provinceInput.value = addr.province || '';
          updateDistrictOptions();
          if (districtInput) districtInput.value = addr.district || '';
          updateWardOptions();
          if (wardInput) wardInput.value = addr.ward || '';
          if (streetInput) streetInput.value = addr.street || '';
          if (combinedInput && addr.fullLine) combinedInput.value = addr.fullLine;
          composeAddress();
          notifyProvinceChange();
        } catch (_) {}
      });
    });

    // Sync right before form submit so combined shippingAddress is always fresh
    root.addEventListener('submit', function () {
      composeAddress();
    });

    updateDistrictOptions();
    composeAddress();
  }

  window.HDS_VN_ADDRESSES = VN_ADDRESSES;
  document.querySelectorAll('[data-vn-address-form="1"]').forEach(bindForm);
})();
