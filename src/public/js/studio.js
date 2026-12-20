/* HomeDecor Studio — 2.5D Preview Your Space Client powered by Fabric.js 7.4.0 (ADR-01 / FR-C8.3) */
(function initStudio() {
  'use strict';

  const root = document.getElementById('studio-root');
  if (!root) return;

  const canvasEl = document.getElementById('studio-canvas');
  const canvasWrap = document.getElementById('studio-canvas-wrap');
  const roomSelect = document.getElementById('studio-room-select');
  const roomWidthInput = document.getElementById('studio-room-width');
  const scaleMeta = document.getElementById('studio-scale-meta');
  const placedList = document.getElementById('studio-placed-list');
  const draftNameInput = document.getElementById('studio-draft-name');
  const saveDraftBtn = document.getElementById('studio-save-draft');
  const updateDraftBtn = document.getElementById('studio-update-draft');
  const cancelEditBtn = document.getElementById('studio-cancel-edit');
  const editingIndicator = document.getElementById('studio-editing-indicator');
  const handoffBtn = document.getElementById('studio-handoff-btn');
  const clearBtn = document.getElementById('studio-clear-btn');
  const uploadInput = document.getElementById('studio-upload-input');
  const uploadStatus = document.getElementById('studio-upload-status');
  const clearBgBtn = document.getElementById('studio-clear-bg-btn');
  const autosaveStatus = document.getElementById('studio-autosave-status');
  const restoreAutosaveBtn = document.getElementById('studio-restore-autosave');

  const hdsClient = window.HDSClient || window.HDS;
  const apiRequest = hdsClient && hdsClient.apiRequest;
  const showToast = (hdsClient && hdsClient.showToast) || function noop() {};
  const fabricLib = window.fabric;

  const AUTOSAVE_KEY = 'hds_studio_autosave_v1';
  const AUTOSAVE_INTERVAL_MS = 30000;
  const CANVAS_WIDTH = 840;
  const CANVAS_HEIGHT = 500;

  // Build lookup maps from DOM palette so draft reloads ALWAYS show real Vietnamese product/preset names (A09)
  const productCatalogMap = new Map();
  document.querySelectorAll('[data-studio-add-product]').forEach(function mapProd(btn) {
    productCatalogMap.set(btn.getAttribute('data-product-id'), {
      label: btn.getAttribute('data-label'),
      widthCm: Number(btn.getAttribute('data-width-cm')) || 120,
      heightCm: Number(btn.getAttribute('data-height-cm')) || 80,
    });
  });

  const presetCatalogMap = new Map();
  document.querySelectorAll('[data-studio-add-preset]').forEach(function mapPreset(btn) {
    presetCatalogMap.set(btn.getAttribute('data-preset-code'), {
      label: btn.getAttribute('data-label'),
      widthCm: Number(btn.getAttribute('data-width-cm')) || 100,
      heightCm: Number(btn.getAttribute('data-height-cm')) || 100,
    });
  });

  const ROOM_PALETTES = {
    LIVING_ROOM: { wall: '#EFE9DD', floor: '#DCCAB4' },
    BEDROOM: { wall: '#ECE7DF', floor: '#D4C3AE' },
    STUDIO: { wall: '#E9ECE8', floor: '#CFD5CE' },
  };

  const state = {
    roomPresetId: roomSelect ? roomSelect.value : 'LIVING_ROOM',
    roomWidthCm: Number(roomWidthInput ? roomWidthInput.value : 420) || 420,
    items: [],
    editingDraftId: null,
    editingDraftName: '',
    localBackgroundDataUrl: null,
    fabricCanvas: null,
  };

  function resolveItemLabel(item) {
    if (item.isPreset) {
      const p = presetCatalogMap.get(item.presetObjectCode);
      return (p && p.label) || item.label || item.presetObjectCode || 'Preset';
    }
    const prod = productCatalogMap.get(item.productId);
    return (prod && prod.label) || item.label || item.productId || 'Sản phẩm';
  }

  function getPxPerCm() {
    return CANVAS_WIDTH / Math.max(180, Math.min(1200, state.roomWidthCm));
  }

  function clampRatio(val) {
    return Number(Math.max(0.02, Math.min(0.95, val)).toFixed(4));
  }

  function createFabricTextCompat(text, opts) {
    const TextCtor = (fabricLib && (fabricLib.FabricText || fabricLib.Text)) || null;
    if (!TextCtor) return null;
    return new TextCtor(text, opts);
  }

  function initFabricCanvas() {
    if (!fabricLib || !fabricLib.Canvas || !canvasEl) {
      if (scaleMeta) scaleMeta.textContent = 'Lỗi tải Fabric.js 7.4.0';
      return;
    }

    const fc = new fabricLib.Canvas('studio-canvas', {
      width: CANVAS_WIDTH,
      height: CANVAS_HEIGHT,
      selection: true,
      preserveObjectStacking: true,
      backgroundColor: '#EFE9DD',
    });
    state.fabricCanvas = fc;
    root.setAttribute('data-fabric-version', fabricLib.version || '7.4.0');

    fc.on('object:modified', function onObjModified(ev) {
      const target = ev && ev.target;
      if (!target || !target.hdsUid) return;
      const syncRes = syncItemFromFabricObject(target);
      if (syncRes && syncRes.scaled) {
        redrawFabricCanvas();
      } else {
        renderPlacedList();
      }
      persistAutosave(false);
    });

    fc.on('selection:created', renderPlacedList);
    fc.on('selection:updated', renderPlacedList);
    fc.on('selection:cleared', renderPlacedList);
  }

  function buildBackgroundDecorations(fc) {
    const palette = ROOM_PALETTES[state.roomPresetId] || ROOM_PALETTES.LIVING_ROOM;
    const pxPerCm = getPxPerCm();
    const wallH = Math.round(CANVAS_HEIGHT * 0.62);

    const wallRect = new fabricLib.Rect({
      left: 0,
      top: 0,
      originX: 'left',
      originY: 'top',
      width: CANVAS_WIDTH,
      height: wallH,
      fill: palette.wall,
      selectable: false,
      evented: false,
      hdsBgDecor: true,
    });
    const floorRect = new fabricLib.Rect({
      left: 0,
      top: wallH,
      originX: 'left',
      originY: 'top',
      width: CANVAS_WIDTH,
      height: CANVAS_HEIGHT - wallH,
      fill: palette.floor,
      selectable: false,
      evented: false,
      hdsBgDecor: true,
    });
    const horizonLine = new fabricLib.Line([0, wallH, CANVAS_WIDTH, wallH], {
      stroke: '#C5B8A5',
      strokeWidth: 1.5,
      selectable: false,
      evented: false,
      hdsBgDecor: true,
    });
    fc.add(wallRect, floorRect, horizonLine);

    const stepPx = Math.max(20, 50 * pxPerCm);
    for (let x = 0; x <= CANVAS_WIDTH; x += stepPx) {
      const tick = new fabricLib.Line([x, CANVAS_HEIGHT - 12, x, CANVAS_HEIGHT], {
        stroke: '#8B7D6B',
        strokeWidth: 1,
        selectable: false,
        evented: false,
        hdsBgDecor: true,
      });
      fc.add(tick);
    }

    const scaleText = createFabricTextCompat(
      'Fabric.js ' +
        (fabricLib.version || '7.4.0') +
        ' · Phòng: ' +
        state.roomPresetId +
        ' (' +
        state.roomWidthCm +
        'cm) · ' +
        pxPerCm.toFixed(2) +
        ' px/cm',
      {
        left: 12,
        top: 10,
        originX: 'left',
        originY: 'top',
        fontSize: 12,
        fontFamily: 'Consolas, monospace',
        fill: '#534C45',
        selectable: false,
        evented: false,
        hdsBgDecor: true,
      }
    );
    if (scaleText) fc.add(scaleText);
  }

  function applyLocalRoomBackground(fc) {
    if (!state.localBackgroundDataUrl || !fabricLib || !fabricLib.FabricImage) {
      fc.backgroundImage = null;
      fc.renderAll();
      return;
    }
    fabricLib.FabricImage.fromURL(state.localBackgroundDataUrl)
      .then(function onImg(img) {
        if (!state.localBackgroundDataUrl || !state.fabricCanvas) return;
        const scaleX = CANVAS_WIDTH / Math.max(1, img.width || CANVAS_WIDTH);
        const scaleY = CANVAS_HEIGHT / Math.max(1, img.height || CANVAS_HEIGHT);
        img.set({
          originX: 'left',
          originY: 'top',
          left: 0,
          top: 0,
          scaleX,
          scaleY,
          selectable: false,
          evented: false,
        });
        fc.backgroundImage = img;
        // Hide default wall/floor fill so room photo is visible beneath furniture
        fc.getObjects().forEach(function hideWall(o) {
          if (o.hdsBgDecor && o.type === 'rect') {
            o.set({ opacity: 0.08 });
          }
        });
        fc.renderAll();
      })
      .catch(function ignoreErr() {});
  }

  function resolveCanvasFill(item) {
    if (item.isPreset) return { fill: 'rgba(61, 107, 87, 0.34)', stroke: '#2D5242', text: '#1B3A2C' };
    const t = String(item.productType || '').toLowerCase();
    if (t === 'rug') return { fill: 'rgba(218, 210, 196, 0.72)', stroke: '#9B907E', text: '#2C2A26' };
    if (t === 'lamp') return { fill: 'rgba(229, 211, 179, 0.88)', stroke: '#8F7143', text: '#2C2418' };
    if (t === 'plant') return { fill: 'rgba(91, 115, 100, 0.82)', stroke: '#3B4D42', text: '#FFFFFF' };
    if (t === 'coffee_table' || t === 'dining_table') return { fill: 'rgba(200, 176, 146, 0.90)', stroke: '#7A5E3E', text: '#2B2218' };
    if (t === 'mirror') return { fill: 'rgba(197, 206, 214, 0.82)', stroke: '#5C6974', text: '#1D252C' };
    return { fill: 'rgba(110, 88, 70, 0.88)', stroke: '#423328', text: '#FFFFFF' };
  }

  function buildFabricItemGroup(item, pxPerCm) {
    const isFloorRug = item.productType === 'rug' || Number(item.heightCm) <= 6;
    const rawHeightCm = isFloorRug ? Math.max(Number(item.depthCm) || 140, 40) : Number(item.heightCm) || 80;
    const w = Math.max(44, Math.round(item.widthCm * pxPerCm));
    const h = Math.max(36, Math.round(rawHeightCm * pxPerCm));
    const centerX = Math.max(w / 2 + 8, Math.min(CANVAS_WIDTH - w / 2 - 8, Math.round(item.xRatio * CANVAS_WIDTH)));
    const centerY = Math.max(h / 2 + 24, Math.min(CANVAS_HEIGHT - h / 2 - 18, Math.round(item.yRatio * CANVAS_HEIGHT)));
    const tone = resolveCanvasFill(item);

    const rect = new fabricLib.Rect({
      width: w,
      height: h,
      originX: 'center',
      originY: 'center',
      rx: isFloorRug ? 2 : 6,
      ry: isFloorRug ? 2 : 6,
      fill: tone.fill,
      stroke: tone.stroke,
      strokeWidth: isFloorRug ? 1.5 : 2,
    });

    const displayLabel = resolveItemLabel(item);
    const shortLabel = displayLabel.length > 28 ? displayLabel.slice(0, 27) + '…' : displayLabel;
    const dimText = isFloorRug ? item.widthCm + '×' + (item.depthCm || rawHeightCm) + 'cm' : item.widthCm + '×' + item.heightCm + 'cm';
    const textObj = createFabricTextCompat(
      shortLabel + '\n' + dimText,
      {
        originX: 'center',
        originY: isFloorRug ? 'bottom' : 'center',
        top: isFloorRug ? h / 2 - 8 : 0,
        fontSize: 11,
        fontFamily: 'Segoe UI, sans-serif',
        textAlign: 'center',
        fill: tone.text,
      }
    );

    const children = textObj ? [rect, textObj] : [rect];
    // DEF-03: Use center origin so rotation/dragging never shifts coordinates, and track base cm dimensions
    const group = new fabricLib.Group(children, {
      left: centerX,
      top: centerY,
      originX: 'center',
      originY: 'center',
      angle: Number(item.rotationDeg) || 0,
      opacity: item.isPreset ? 0.7 : 1,
      lockSkewingX: true,
      lockSkewingY: true,
      cornerColor: '#7C5128',
      borderColor: '#7C5128',
      transparentCorners: false,
      hdsUid: item.uid,
      hdsBaseWidthCm: Number(item.widthCm) || 100,
      hdsBaseHeightCm: Number(item.heightCm) || 80,
      hdsLabelRef: shortLabel,
    });
    return group;
  }

  function normalizeRotationDeg(rawAngle) {
    const num = Number(rawAngle);
    if (!Number.isFinite(num)) return 0;
    let mod = ((num % 360) + 360) % 360;
    mod = Math.round(mod * 100) / 100;
    if (mod >= 360) mod = 0;
    return mod === 0 ? 0 : mod;
  }

  function syncItemFromFabricObject(obj) {
    const item = state.items.find(function findByUid(it) {
      return it.uid === obj.hdsUid;
    });
    if (!item) return { scaled: false };
    const center =
      typeof obj.getCenterPoint === 'function'
        ? obj.getCenterPoint()
        : { x: obj.left || 0, y: obj.top || 0 };
    item.xRatio = clampRatio(center.x / CANVAS_WIDTH);
    item.yRatio = clampRatio(center.y / CANVAS_HEIGHT);
    item.rotationDeg = normalizeRotationDeg(obj.angle || 0);

    // DEF-03: Preserve exact physical widthCm/heightCm during drag/rotate; only update on explicit scale!
    const sx = typeof obj.scaleX === 'number' ? obj.scaleX : 1;
    const sy = typeof obj.scaleY === 'number' ? obj.scaleY : 1;
    const scaled = Math.abs(sx - 1) > 0.005 || Math.abs(sy - 1) > 0.005;
    if (scaled) {
      const baseW = Number(obj.hdsBaseWidthCm) || item.widthCm;
      const baseH = Number(obj.hdsBaseHeightCm) || item.heightCm;
      item.widthCm = Math.max(10, Math.min(1000, Math.round(baseW * sx)));
      item.heightCm = Math.max(10, Math.min(1000, Math.round(baseH * sy)));
      obj.hdsBaseWidthCm = item.widthCm;
      obj.hdsBaseHeightCm = item.heightCm;
      // Rebuild visual group cleanly so rect & label match updated cm at scale=1
      return { scaled: true };
    }
    return { scaled: false };
  }

  function getFirstItemLayerIndex(fc) {
    const objs = fc.getObjects();
    let idx = 0;
    while (idx < objs.length && objs[idx] && objs[idx].hdsBgDecor) {
      idx += 1;
    }
    return idx;
  }

  function syncStateOrderFromCanvas(fc) {
    const byUid = new Map(state.items.map(function pair(it) { return [it.uid, it]; }));
    const next = [];
    fc.getObjects().forEach(function collect(o) {
      if (o && o.hdsUid && byUid.has(o.hdsUid)) {
        next.push(byUid.get(o.hdsUid));
        byUid.delete(o.hdsUid);
      }
    });
    byUid.forEach(function leftover(it) {
      next.push(it);
    });
    state.items = next;
  }

  function moveObjectLayerSafely(fc, obj, direction) {
    const objs = fc.getObjects();
    const minIdx = getFirstItemLayerIndex(fc);
    const curIdx = objs.indexOf(obj);
    if (curIdx < minIdx) return;
    const targetIdx =
      direction === 'up'
        ? Math.min(objs.length - 1, curIdx + 1)
        : Math.max(minIdx, curIdx - 1);
    if (targetIdx === curIdx) return;
    if (typeof fc.moveObjectTo === 'function') {
      fc.moveObjectTo(obj, targetIdx);
    } else if (direction === 'up' && typeof fc.bringObjectForward === 'function') {
      fc.bringObjectForward(obj);
    } else if (direction === 'down' && curIdx > minIdx && typeof fc.sendObjectBackwards === 'function') {
      fc.sendObjectBackwards(obj);
    }
    syncStateOrderFromCanvas(fc);
  }

  function redrawFabricCanvas() {
    const fc = state.fabricCanvas;
    if (!fc) return;
    const activeUid = fc.getActiveObject && fc.getActiveObject() ? fc.getActiveObject().hdsUid : null;
    fc.clear();
    fc.backgroundColor = (ROOM_PALETTES[state.roomPresetId] || ROOM_PALETTES.LIVING_ROOM).wall;
    buildBackgroundDecorations(fc);

    const pxPerCm = getPxPerCm();
    let reselectObj = null;
    state.items.forEach(function addObj(item) {
      const grp = buildFabricItemGroup(item, pxPerCm);
      fc.add(grp);
      if (activeUid && item.uid === activeUid) {
        reselectObj = grp;
      }
    });
    if (reselectObj) {
      fc.setActiveObject(reselectObj);
    }
    applyLocalRoomBackground(fc);
    fc.renderAll();

    if (scaleMeta) {
      scaleMeta.textContent =
        'Fabric.js ' +
        (fabricLib.version || '7.4.0') +
        ' · Tỷ lệ: ' +
        pxPerCm.toFixed(2) +
        ' px/cm · Vật thể: ' +
        state.items.length;
    }
    renderPlacedList();
  }

  function renderPlacedList() {
    if (!placedList) return;
    placedList.textContent = '';
    const activeObj = state.fabricCanvas && state.fabricCanvas.getActiveObject();
    const activeUid = activeObj ? activeObj.hdsUid : null;

    if (state.items.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'muted';
      empty.textContent = 'Chưa có vật thể nào trên canvas. Hãy thêm sản phẩm hoặc vật thể mẫu từ cột bên trái.';
      placedList.appendChild(empty);
      return;
    }

    state.items.forEach(function renderRow(item, idx) {
      const row = document.createElement('div');
      row.className = 'placed-row';
      const labelEl = document.createElement('span');
      const kind = item.isPreset ? '[Preset 0 VND]' : '[SKU Thương mại]';
      const selectedMark = activeUid === item.uid ? ' ★ ' : '';
      const rot = normalizeRotationDeg(item.rotationDeg);
      const isFloorRug = item.productType === 'rug' || Number(item.heightCm) <= 6;
      const listSecondDim = isFloorRug ? (item.depthCm || item.heightCm) : item.heightCm;
      labelEl.textContent =
        selectedMark +
        '[L' +
        idx +
        '] ' +
        kind +
        ' ' +
        resolveItemLabel(item) +
        ' (' +
        item.widthCm +
        '×' +
        listSecondDim +
        'cm' +
        (rot ? ', ' + rot + '°' : '') +
        ')';

      const actions = document.createElement('div');
      actions.className = 'header-actions';

      const selectBtn = document.createElement('button');
      selectBtn.type = 'button';
      selectBtn.className = 'btn btn-secondary btn-sm';
      selectBtn.textContent = 'Chọn';
      selectBtn.addEventListener('click', function onSelect() {
        if (!state.fabricCanvas) return;
        const found = state.fabricCanvas.getObjects().find(function byUid(o) {
          return o.hdsUid === item.uid;
        });
        if (found) {
          state.fabricCanvas.setActiveObject(found);
          state.fabricCanvas.renderAll();
          renderPlacedList();
        }
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-danger btn-sm';
      delBtn.textContent = 'Xóa';
      delBtn.addEventListener('click', function onRemove() {
        state.items = state.items.filter(function keep(x) {
          return x.uid !== item.uid;
        });
        redrawFabricCanvas();
        persistAutosave(false);
      });

      actions.appendChild(selectBtn);
      actions.appendChild(delBtn);
      row.appendChild(labelEl);
      row.appendChild(actions);
      placedList.appendChild(row);
    });
  }

  function buildStrictWhitelistDraft() {
    // HDS-FINAL-05 schemaVersion: 2 strict whitelist — persists fractional rotationDeg (0<=x<360, <=2 decimals)
    // and contiguous unique zIndex (0..n-1, excluding fixed background decor layers); ZERO PII/images/labels.
    if (state.fabricCanvas) {
      syncStateOrderFromCanvas(state.fabricCanvas);
    }
    return {
      schemaVersion: 2,
      roomPresetId: state.roomPresetId,
      roomWidthCm: Math.round(state.roomWidthCm),
      items: state.items.map(function mapItem(item, idx) {
        const rotationDeg = normalizeRotationDeg(item.rotationDeg);
        if (item.isPreset) {
          return {
            isPreset: true,
            presetObjectCode: item.presetObjectCode,
            xRatio: clampRatio(item.xRatio),
            yRatio: clampRatio(item.yRatio),
            widthCm: item.widthCm,
            heightCm: item.heightCm,
            rotationDeg,
            zIndex: idx,
          };
        }
        return {
          isPreset: false,
          productId: item.productId,
          xRatio: clampRatio(item.xRatio),
          yRatio: clampRatio(item.yRatio),
          widthCm: item.widthCm,
          heightCm: item.heightCm,
          rotationDeg,
          zIndex: idx,
        };
      }),
    };
  }

  function persistAutosave(showStatusTime) {
    try {
      const payload = {
        savedAt: new Date().toISOString(),
        draft: buildStrictWhitelistDraft(),
      };
      window.localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(payload));
      if (autosaveStatus) {
        const now = new Date();
        const hh = String(now.getHours()).padStart(2, '0');
        const mm = String(now.getMinutes()).padStart(2, '0');
        const ss = String(now.getSeconds()).padStart(2, '0');
        autosaveStatus.textContent = (showStatusTime ? 'Đã tự động lưu lúc ' : 'Nháp cục bộ: ') + hh + ':' + mm + ':' + ss;
      }
    } catch (_) {}
  }

  function checkAutosaveAvailability() {
    if (!restoreAutosaveBtn) return;
    try {
      const raw = window.localStorage.getItem(AUTOSAVE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.draft && Array.isArray(parsed.draft.items) && parsed.draft.items.length > 0) {
        restoreAutosaveBtn.classList.remove('hidden');
      }
    } catch (_) {}
  }

  function setEditingDraft(id, name) {
    state.editingDraftId = id || null;
    state.editingDraftName = name || '';
    if (draftNameInput && name) {
      draftNameInput.value = name;
    }
    if (updateDraftBtn && cancelEditBtn && editingIndicator) {
      if (state.editingDraftId) {
        updateDraftBtn.classList.remove('hidden');
        cancelEditBtn.classList.remove('hidden');
        editingIndicator.classList.remove('hidden');
        editingIndicator.textContent = 'Đang chỉnh sửa bản phối: ' + state.editingDraftName + ' (ID: ' + state.editingDraftId.slice(0, 8) + ')';
      } else {
        updateDraftBtn.classList.add('hidden');
        cancelEditBtn.classList.add('hidden');
        editingIndicator.classList.add('hidden');
        editingIndicator.textContent = '';
      }
    }
  }

  function loadDraftObjectIntoCanvas(parsedDraft) {
    if (!parsedDraft || !Array.isArray(parsedDraft.items)) return;
    const isV2 = parsedDraft.schemaVersion === 2;
    state.roomPresetId = parsedDraft.roomPresetId || 'LIVING_ROOM';
    state.roomWidthCm = Number(parsedDraft.roomWidthCm) || 420;
    if (roomSelect) roomSelect.value = state.roomPresetId;
    if (roomWidthInput) roomWidthInput.value = String(state.roomWidthCm);
    const orderedSource = isV2
      ? parsedDraft.items.slice().sort(function byZ(a, b) {
          return (Number(a && a.zIndex) || 0) - (Number(b && b.zIndex) || 0);
        })
      : parsedDraft.items.slice();
    state.items = orderedSource.map(function hydrate(it, idx) {
      const hydrated = {
        uid: 'it-' + Date.now() + '-' + idx,
        isPreset: Boolean(it.isPreset),
        presetObjectCode: it.presetObjectCode || null,
        productId: it.productId || null,
        xRatio: Number(it.xRatio) || 0.5,
        yRatio: Number(it.yRatio) || 0.65,
        widthCm: Number(it.widthCm) || 100,
        heightCm: Number(it.heightCm) || 80,
        rotationDeg: isV2 ? normalizeRotationDeg(it.rotationDeg) : 0,
      };
      hydrated.label = resolveItemLabel(hydrated);
      return hydrated;
    });
    redrawFabricCanvas();
  }

  async function syncServerScaleMeta() {
    if (!apiRequest) return;
    try {
      const res = await apiRequest('/api/v1/studio/scale-layout', {
        method: 'POST',
        body: {
          viewportWidthPx: CANVAS_WIDTH,
          viewportHeightPx: CANVAS_HEIGHT,
          roomWidthCm: state.roomWidthCm,
          items: state.items.map(function mapIt(it) {
            return {
              id: it.uid,
              widthCm: it.widthCm,
              heightCm: it.heightCm,
              xRatio: it.xRatio,
              yRatio: it.yRatio,
            };
          }),
        },
      });
      const serverPxPerCm = res && (res.pxPerCm || (res.scale && res.scale.pxPerCm));
      if (scaleMeta && serverPxPerCm) {
        scaleMeta.textContent =
          'Fabric.js ' +
          (fabricLib ? fabricLib.version || '7.4.0' : '7.4.0') +
          ' · Tỷ lệ xác thực server: ' +
          Number(serverPxPerCm).toFixed(2) +
          ' px/cm · Vật thể: ' +
          state.items.length;
      }
    } catch (_) {}
  }

  function addItemToCanvas(itemData) {
    if (state.items.length >= 100) {
      showToast('Tối đa 100 vật thể trên canvas.', 'error');
      return;
    }
    const uid = 'it-' + Date.now() + '-' + Math.floor(Math.random() * 10000);
    const idx = state.items.length;
    const colSlots = [0.22, 0.50, 0.78, 0.36, 0.64];
    const rowSlots = [0.46, 0.64, 0.50];
    const item = {
      uid,
      isPreset: Boolean(itemData.isPreset),
      presetObjectCode: itemData.presetObjectCode || null,
      productId: itemData.productId || null,
      productType: itemData.productType || null,
      widthCm: Number(itemData.widthCm) || 100,
      heightCm: Number(itemData.heightCm) || 80,
      depthCm: itemData.depthCm ? Number(itemData.depthCm) : null,
      xRatio: clampRatio(itemData.xRatio !== undefined ? Number(itemData.xRatio) : colSlots[idx % colSlots.length]),
      yRatio: clampRatio(itemData.yRatio !== undefined ? Number(itemData.yRatio) : rowSlots[Math.floor(idx / colSlots.length) % rowSlots.length]),
      rotationDeg: 0,
    };
    item.label = resolveItemLabel(item);
    state.items.push(item);
    redrawFabricCanvas();
    persistAutosave(false);
    syncServerScaleMeta();
  }

  function mutateSelectedFabricObject(fn) {
    const fc = state.fabricCanvas;
    if (!fc) return;
    const obj = fc.getActiveObject();
    if (!obj || !obj.hdsUid) {
      showToast('Hãy chọn một vật thể trên canvas trước.', 'error');
      return;
    }
    fn(fc, obj);
    obj.setCoords();
    const syncRes = syncItemFromFabricObject(obj);
    if (syncRes && syncRes.scaled) {
      redrawFabricCanvas();
    } else {
      fc.renderAll();
      renderPlacedList();
    }
    persistAutosave(false);
  }

  // Palette buttons
  document.querySelectorAll('[data-studio-add-preset]').forEach(function bindPreset(btn) {
    btn.addEventListener('click', function onAddPreset() {
      addItemToCanvas({
        isPreset: true,
        presetObjectCode: btn.getAttribute('data-preset-code'),
        label: btn.getAttribute('data-label'),
        widthCm: btn.getAttribute('data-width-cm'),
        heightCm: btn.getAttribute('data-height-cm'),
      });
    });
  });

  document.querySelectorAll('[data-studio-add-product]').forEach(function bindProd(btn) {
    btn.addEventListener('click', function onAddProduct() {
      addItemToCanvas({
        isPreset: false,
        productId: btn.getAttribute('data-product-id'),
        productType: btn.getAttribute('data-product-type') || null,
        label: btn.getAttribute('data-label'),
        widthCm: btn.getAttribute('data-width-cm'),
        heightCm: btn.getAttribute('data-height-cm'),
        depthCm: btn.getAttribute('data-depth-cm') || null,
      });
    });
  });

  // Room controls
  if (roomSelect) {
    roomSelect.addEventListener('change', function onRoomChange() {
      state.roomPresetId = roomSelect.value;
      const opt = roomSelect.options[roomSelect.selectedIndex];
      const defWidth = opt && Number(opt.getAttribute('data-width-cm'));
      if (defWidth && roomWidthInput) {
        state.roomWidthCm = defWidth;
        roomWidthInput.value = String(defWidth);
      }
      redrawFabricCanvas();
      persistAutosave(false);
    });
  }

  if (roomWidthInput) {
    roomWidthInput.addEventListener('change', function onWidthChange() {
      const val = Number(roomWidthInput.value);
      if (val >= 180 && val <= 1200) {
        state.roomWidthCm = val;
        redrawFabricCanvas();
        persistAutosave(false);
        syncServerScaleMeta();
      }
    });
  }

  // Toolbar transform & z-order buttons
  const bindBtn = function (id, handler) {
    const el = document.getElementById(id);
    if (el) el.addEventListener('click', handler);
  };

  bindBtn('studio-rotate-left', function () {
    mutateSelectedFabricObject(function (_fc, obj) {
      obj.rotate(((obj.angle || 0) - 15) % 360);
    });
  });
  bindBtn('studio-rotate-right', function () {
    mutateSelectedFabricObject(function (_fc, obj) {
      obj.rotate(((obj.angle || 0) + 15) % 360);
    });
  });
  bindBtn('studio-scale-up', function () {
    mutateSelectedFabricObject(function (_fc, obj) {
      obj.scale(Math.min(2.5, (obj.scaleX || 1) * 1.1));
    });
  });
  bindBtn('studio-scale-down', function () {
    mutateSelectedFabricObject(function (_fc, obj) {
      obj.scale(Math.max(0.4, (obj.scaleX || 1) * 0.9));
    });
  });
  bindBtn('studio-layer-up', function () {
    mutateSelectedFabricObject(function (fc, obj) {
      moveObjectLayerSafely(fc, obj, 'up');
    });
  });
  bindBtn('studio-layer-down', function () {
    mutateSelectedFabricObject(function (fc, obj) {
      moveObjectLayerSafely(fc, obj, 'down');
    });
  });
  bindBtn('studio-remove-selected', function () {
    const fc = state.fabricCanvas;
    const obj = fc && fc.getActiveObject();
    if (!obj || !obj.hdsUid) return;
    state.items = state.items.filter(function keep(x) {
      return x.uid !== obj.hdsUid;
    });
    redrawFabricCanvas();
    persistAutosave(false);
  });

  // Keyboard accessibility on focused canvas wrapper
  if (canvasWrap) {
    canvasWrap.addEventListener('keydown', function onKeyDown(ev) {
      const fc = state.fabricCanvas;
      const obj = fc && fc.getActiveObject();
      if (!obj || !obj.hdsUid) return;
      const step = ev.shiftKey ? 25 : 10;
      if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        mutateSelectedFabricObject(function (_f, o) { o.set({ left: (o.left || 0) - step }); });
      } else if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        mutateSelectedFabricObject(function (_f, o) { o.set({ left: (o.left || 0) + step }); });
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        mutateSelectedFabricObject(function (_f, o) { o.set({ top: (o.top || 0) - step }); });
      } else if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        mutateSelectedFabricObject(function (_f, o) { o.set({ top: (o.top || 0) + step }); });
      } else if (ev.key === 'r' || ev.key === 'R') {
        ev.preventDefault();
        const delta = ev.shiftKey ? -15 : 15;
        mutateSelectedFabricObject(function (_f, o) { o.rotate(((o.angle || 0) + delta) % 360); });
      } else if (ev.key === ']') {
        ev.preventDefault();
        mutateSelectedFabricObject(function (f, o) {
          moveObjectLayerSafely(f, o, 'up');
        });
      } else if (ev.key === '[') {
        ev.preventDefault();
        mutateSelectedFabricObject(function (f, o) {
          moveObjectLayerSafely(f, o, 'down');
        });
      } else if (ev.key === '+' || ev.key === '=') {
        ev.preventDefault();
        mutateSelectedFabricObject(function (_f, o) { o.scale(Math.min(2.5, (o.scaleX || 1) * 1.1)); });
      } else if (ev.key === '-') {
        ev.preventDefault();
        mutateSelectedFabricObject(function (_f, o) { o.scale(Math.max(0.4, (o.scaleX || 1) * 0.9)); });
      } else if (ev.key === 'Delete' || ev.key === 'Backspace') {
        ev.preventDefault();
        state.items = state.items.filter(function keep(x) { return x.uid !== obj.hdsUid; });
        redrawFabricCanvas();
        persistAutosave(false);
      }
    });
  }

  if (clearBtn) {
    clearBtn.addEventListener('click', function onClear() {
      state.items = [];
      redrawFabricCanvas();
      persistAutosave(false);
    });
  }

  if (clearBgBtn) {
    clearBgBtn.addEventListener('click', function onClearBg() {
      state.localBackgroundDataUrl = null;
      clearBgBtn.classList.add('hidden');
      if (uploadStatus) uploadStatus.textContent = 'Đã gỡ ảnh nền phòng cục bộ.';
      redrawFabricCanvas();
    });
  }

  if (restoreAutosaveBtn) {
    restoreAutosaveBtn.addEventListener('click', function onRestoreAuto() {
      try {
        const raw = window.localStorage.getItem(AUTOSAVE_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (parsed && parsed.draft) {
          loadDraftObjectIntoCanvas(parsed.draft);
          restoreAutosaveBtn.classList.add('hidden');
          showToast('Đã khôi phục bản lưu tự động cục bộ.', 'success');
        }
      } catch (_) {
        showToast('Không thể khôi phục bản lưu tự động.', 'error');
      }
    });
  }

  if (cancelEditBtn) {
    cancelEditBtn.addEventListener('click', function onCancelEdit() {
      setEditingDraft(null, '');
    });
  }

  async function submitDraft(isUpdate) {
    if (!apiRequest) return;
    const isAuth = root.getAttribute('data-authenticated') === 'true';
    if (!isAuth) {
      showToast('Vui lòng đăng nhập để lưu bản phối phòng.', 'error');
      window.location.href = '/auth/login';
      return;
    }
    const name = draftNameInput ? draftNameInput.value.trim() : '';
    if (name.length < 2) {
      showToast('Vui lòng đặt tên bản phối tối thiểu 2 ký tự.', 'error');
      return;
    }
    const endpoint =
      isUpdate && state.editingDraftId
        ? '/api/v1/studio/drafts/' + encodeURIComponent(state.editingDraftId)
        : '/api/v1/studio/drafts';
    const method = isUpdate && state.editingDraftId ? 'PUT' : 'POST';
    try {
      await apiRequest(endpoint, {
        method,
        body: {
          name,
          draft: buildStrictWhitelistDraft(),
        },
      });
      showToast(isUpdate ? 'Đã cập nhật bản phối phòng (PUT)!' : 'Đã lưu bản phối phòng mới!', 'success');
      window.location.reload();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  if (saveDraftBtn) {
    saveDraftBtn.addEventListener('click', function onSaveNew() {
      submitDraft(false);
    });
  }
  if (updateDraftBtn) {
    updateDraftBtn.addEventListener('click', function onUpdateExisting() {
      submitDraft(true);
    });
  }

  // Load saved drafts (populates editingDraftId + resolves real product names A09)
  document.querySelectorAll('[data-load-draft-json]').forEach(function bindLoad(btn) {
    btn.addEventListener('click', function onLoadDraft() {
      try {
        const parsed = JSON.parse(btn.getAttribute('data-load-draft-json'));
        const drId = btn.getAttribute('data-load-draft-id');
        const drName = btn.getAttribute('data-load-draft-name');
        loadDraftObjectIntoCanvas(parsed);
        setEditingDraft(drId, drName);
        showToast('Đã nạp bản phối "' + (drName || '') + '" lên Fabric.js canvas (có thể bấm Cập nhật PUT).', 'success');
      } catch (_) {
        showToast('Không thể đọc dữ liệu bản phối.', 'error');
      }
    });
  });

  document.querySelectorAll('[data-delete-draft-id]').forEach(function bindDelete(btn) {
    btn.addEventListener('click', async function onDelDraft() {
      if (!apiRequest) return;
      try {
        await apiRequest('/api/v1/studio/drafts/' + encodeURIComponent(btn.getAttribute('data-delete-draft-id')), {
          method: 'DELETE',
        });
        showToast('Đã xóa bản phối phòng.', 'success');
        window.location.reload();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  // Commercial purchase handoff (strips 100% of isPreset === true items)
  if (handoffBtn) {
    handoffBtn.addEventListener('click', async function onHandoff() {
      if (!apiRequest) return;
      const isAuth = root.getAttribute('data-authenticated') === 'true';
      if (!isAuth) {
        showToast('Vui lòng đăng nhập để thêm sản phẩm từ Studio vào giỏ hàng.', 'error');
        window.location.href = '/auth/login';
        return;
      }
      try {
        const result = await apiRequest('/api/v1/studio/handoff', {
          method: 'POST',
          body: {
            addToCart: true,
            items: state.items.map(function mapIt(it) {
              return it.isPreset
                ? { isPreset: true, presetObjectCode: it.presetObjectCode }
                : { isPreset: false, productId: it.productId };
            }),
          },
        });
        if (!result.handoff.hasCommercialItems) {
          showToast('Không có sản phẩm thương mại nào trên canvas (vật thể mẫu đã bị loại bỏ).', 'error');
          return;
        }
        if (result.cart && window.HDS && window.HDS.updateNavCartCount) {
          window.HDS.updateNavCartCount(result.cart.totalUnits);
        }
        showToast(
          'Đã chuyển ' +
            result.handoff.items.length +
            ' SKU thương mại vào giỏ (loại bỏ ' +
            result.handoff.excludedPresetCount +
            ' vật thể mẫu).',
          'success'
        );
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }

  // Room image validation + local Fabric.js background preview (sends widthPx & heightPx; NEVER persists image in drafts)
  if (uploadInput) {
    uploadInput.addEventListener('change', function onFilePick() {
      const file = uploadInput.files && uploadInput.files[0];
      if (!file || !apiRequest) return;
      if (file.size > 5000000) {
        if (uploadStatus) uploadStatus.textContent = 'Tệp vượt giới hạn 5,000,000 bytes (ADR-LOCK-06).';
        showToast('Ảnh phòng vượt giới hạn 5,000,000 bytes.', 'error');
        return;
      }
      const reader = new FileReader();
      reader.onload = function onRead() {
        const dataUrl = String(reader.result || '');
        const commaIdx = dataUrl.indexOf(',');
        const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : '';
        const imgProbe = new Image();
        const finishValidation = async function (widthPx, heightPx) {
          try {
            const res = await apiRequest('/api/v1/studio/upload-validate', {
              method: 'POST',
              body: {
                imageBase64: base64,
                declaredMimeType: file.type,
                filename: file.name,
                widthPx,
                heightPx,
              },
            });
            state.localBackgroundDataUrl = dataUrl;
            if (clearBgBtn) clearBgBtn.classList.remove('hidden');
            redrawFabricCanvas();
            if (uploadStatus) {
              const sigs = (res.upload.qualitySignals || []).join(', ');
              uploadStatus.textContent =
                'Hợp lệ (' +
                res.upload.detectedMime +
                ', ' +
                res.upload.byteLength +
                ' bytes, ' +
                (widthPx || '?') +
                '×' +
                (heightPx || '?') +
                'px). Đã hiển thị làm nền cục bộ' +
                (sigs ? ' · Cảnh báo chất lượng: ' + sigs : '') +
                '.';
            }
            showToast('Ảnh phòng hợp lệ và đã nạp nền cục bộ trên Fabric.js.', 'success');
          } catch (err) {
            if (uploadStatus) uploadStatus.textContent = 'Từ chối: ' + err.message;
            showToast(err.message, 'error');
          }
        };
        imgProbe.onload = function () {
          finishValidation(imgProbe.naturalWidth || undefined, imgProbe.naturalHeight || undefined);
        };
        imgProbe.onerror = function () {
          finishValidation(undefined, undefined);
        };
        imgProbe.src = dataUrl;
      };
      reader.readAsDataURL(file);
    });
  }

  // Optional preload of a Curated Combo via /studio?combo=COMBO-XX (spread cleanly across the canvas)
  function layoutHintForIndex(productType, idx, total) {
    if (productType === 'rug') return { xRatio: 0.45, yRatio: 0.65 };
    if (productType === 'sofa' || productType === 'bed') return { xRatio: 0.44, yRatio: 0.39 };
    if (productType === 'coffee_table' || productType === 'dining_table') return { xRatio: 0.44, yRatio: 0.67 };
    if (productType === 'lamp' || productType === 'plant' || productType === 'mirror') return { xRatio: 0.82, yRatio: 0.50 };
    if (productType === 'tv_shelf' || productType === 'wardrobe' || productType === 'wine_cabinet') return { xRatio: 0.18, yRatio: 0.48 };
    const spread = total > 1 ? 0.18 + (idx / (total - 1)) * 0.64 : 0.48;
    return { xRatio: spread, yRatio: idx % 2 === 0 ? 0.42 : 0.68 };
  }

  async function maybePreloadCombo() {
    const comboId = root.getAttribute('data-preload-combo');
    if (!comboId || !apiRequest) return;
    try {
      const data = await apiRequest('/api/v1/combos');
      const found = (data.combos || []).find(function matchCombo(c) {
        return c.id === comboId;
      });
      if (!found || !Array.isArray(found.detailedItems)) return;
      // Place rugs first so furniture layers cleanly above them
      const sorted = found.detailedItems.slice().sort(function (a, b) {
        const aRug = a.productType === 'rug' || Number(a.heightCm) <= 6 ? 0 : 1;
        const bRug = b.productType === 'rug' || Number(b.heightCm) <= 6 ? 0 : 1;
        return aRug - bRug;
      });
      sorted.forEach(function addComboSku(it, idx) {
        const paletteBtn = document.querySelector('[data-studio-add-product][data-product-id="' + it.productId + '"]');
        const pType = it.productType || (paletteBtn ? paletteBtn.getAttribute('data-product-type') : null);
        const depthCm = it.depthCm || (paletteBtn ? paletteBtn.getAttribute('data-depth-cm') : null);
        const pos = layoutHintForIndex(pType, idx, sorted.length);
        addItemToCanvas({
          isPreset: false,
          productId: it.productId,
          productType: pType,
          label: it.name,
          widthCm: it.lengthCm || 120,
          heightCm: it.heightCm || 80,
          depthCm,
          xRatio: pos.xRatio,
          yRatio: pos.yRatio,
        });
      });
      if (draftNameInput && !draftNameInput.value) {
        draftNameInput.value = 'Phối ' + found.id + ' — ' + found.name;
      }
      showToast('Đã nạp ' + found.detailedItems.length + ' sản phẩm của ' + found.id + ' lên Studio 2.5D.', 'success');
    } catch (_) {}
  }

  // Optional preload of a single SKU from PDP via /studio?productId=p-XX
  function maybePreloadProduct() {
    const prodId = root.getAttribute('data-preload-product');
    if (!prodId || root.getAttribute('data-preload-combo')) return;
    const paletteBtn = document.querySelector('[data-studio-add-product][data-product-id="' + prodId + '"]');
    if (!paletteBtn) return;
    const label = paletteBtn.getAttribute('data-label') || prodId;
    addItemToCanvas({
      isPreset: false,
      productId: prodId,
      productType: paletteBtn.getAttribute('data-product-type') || null,
      label,
      widthCm: paletteBtn.getAttribute('data-width-cm') || 120,
      heightCm: paletteBtn.getAttribute('data-height-cm') || 80,
      depthCm: paletteBtn.getAttribute('data-depth-cm') || null,
      xRatio: 0.50,
      yRatio: 0.54,
    });
    if (draftNameInput && !draftNameInput.value) {
      draftNameInput.value = 'Thử bố trí — ' + label;
    }
    showToast('Đã đưa "' + label + '" lên bàn vẽ Studio 2.5D.', 'success');
  }

  initFabricCanvas();
  redrawFabricCanvas();
  checkAutosaveAvailability();
  maybePreloadCombo();
  maybePreloadProduct();

  // FR-C8.3: Periodic LocalStorage autosave every 30 seconds (strict preset/SKU coordinates only, zero PII)
  window.setInterval(function autoSaveTick() {
    if (state.items.length > 0) {
      persistAutosave(true);
    }
  }, AUTOSAVE_INTERVAL_MS);
})();
