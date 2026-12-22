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
  const fitBadge = document.getElementById('studio-fit-badge');
  const restoreAutosaveBtn = document.getElementById('studio-restore-autosave');
  const snapGridCheckbox = document.getElementById('studio-snap-grid');
  const exportPngBtn = document.getElementById('studio-export-png');
  const shareBtn = document.getElementById('studio-share-btn');
  const paletteCountEl = document.getElementById('studio-palette-count');

  const hdsClient = window.HDSClient || window.HDS;
  const apiRequest = hdsClient && hdsClient.apiRequest;
  const showToast = (hdsClient && hdsClient.showToast) || function noop() {};
  const fabricLib = window.fabric;

  const AUTOSAVE_KEY = 'hds_studio_autosave_v1';
  const AUTOSAVE_INTERVAL_MS = 30000;
  const CANVAS_WIDTH = 840;
  const CANVAS_HEIGHT = 500;
  const WALL_RATIO = 0.58;
  const MIN_DIM_CM = 15;
  const MAX_DIM_CM = 1000;
  const MIN_VISUAL_PX = 20;

  // Build lookup maps from DOM palette so draft reloads restore real Vietnamese names, productType, depthCm & self-hosted photo URLs
  const productCatalogMap = new Map();
  document.querySelectorAll('[data-studio-add-product]').forEach(function mapProd(btn) {
    productCatalogMap.set(btn.getAttribute('data-product-id'), {
      label: btn.getAttribute('data-label'),
      productType: btn.getAttribute('data-product-type') || null,
      widthCm: Number(btn.getAttribute('data-width-cm')) || 120,
      heightCm: Number(btn.getAttribute('data-height-cm')) || 80,
      depthCm: Number(btn.getAttribute('data-depth-cm')) || null,
      imageUrl: btn.getAttribute('data-image-url') || '',
      colorHex: btn.getAttribute('data-color-hex') || '',
      material: btn.getAttribute('data-material') || '',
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
    LIVING_ROOM: { wallTop: '#F4EFE6', wallBot: '#E6DDD0', molding: '#F9F6F0', floorTop: '#D6C3AA', floorBot: '#BEA78B', plank: 'rgba(110,85,60,0.13)' },
    BEDROOM: { wallTop: '#F0EBE3', wallBot: '#DFD6CA', molding: '#F8F4EE', floorTop: '#CCB9A2', floorBot: '#B39E86', plank: 'rgba(100,78,58,0.13)' },
    STUDIO: { wallTop: '#EFF2EE', wallBot: '#DFE5DE', molding: '#F6F8F5', floorTop: '#CFD5CE', floorBot: '#B6BEB5', plank: 'rgba(72,82,74,0.12)' },
  };

  // Same-origin self-hosted image element cache (0 CDN, strict CSP img-src 'self' data:)
  const loadedImageCache = new Map();
  const pendingImageCallbacks = new Map();

  function getCachedProductImage(imageUrl, onReady) {
    if (!imageUrl || !imageUrl.startsWith('/images/products/')) return null;
    if (loadedImageCache.has(imageUrl)) {
      const cached = loadedImageCache.get(imageUrl);
      return cached === 'ERR' ? null : cached;
    }
    if (typeof onReady === 'function') {
      const list = pendingImageCallbacks.get(imageUrl) || [];
      list.push(onReady);
      pendingImageCallbacks.set(imageUrl, list);
    }
    if (!pendingImageCallbacks.has(imageUrl) || pendingImageCallbacks.get(imageUrl).length === 1) {
      const img = new window.Image();
      img.decoding = 'async';
      img.onload = function onLoad() {
        loadedImageCache.set(imageUrl, img);
        const cbs = pendingImageCallbacks.get(imageUrl) || [];
        pendingImageCallbacks.delete(imageUrl);
        cbs.forEach(function runCb(cb) { try { cb(img); } catch (_) {} });
      };
      img.onerror = function onErr() {
        loadedImageCache.set(imageUrl, 'ERR');
        pendingImageCallbacks.delete(imageUrl);
      };
      img.src = imageUrl;
    }
    return null;
  }

  const state = {
    roomPresetId: roomSelect ? roomSelect.value : 'LIVING_ROOM',
    roomWidthCm: Number(roomWidthInput ? roomWidthInput.value : 420) || 420,
    items: [],
    editingDraftId: null,
    editingDraftName: '',
    localBackgroundDataUrl: null,
    fabricCanvas: null,
  };

  function isFloorRugItem(item) {
    if (!item || item.isPreset) return false;
    if (item.productType === 'rug') return true;
    const cat = productCatalogMap.get(item.productId);
    if (cat && cat.productType === 'rug') return true;
    return Number(item.heightCm) > 0 && Number(item.heightCm) <= 6;
  }

  function resolveItemMeta(item) {
    if (item.isPreset) {
      const p = presetCatalogMap.get(item.presetObjectCode);
      return {
        label: (p && p.label) || item.label || item.presetObjectCode || 'Preset',
        productType: null,
        depthCm: null,
        imageUrl: '',
        colorHex: '',
        material: '',
        origWidthCm: (p && p.widthCm) || item.widthCm,
        origHeightCm: (p && p.heightCm) || item.heightCm,
        origDepthCm: null,
      };
    }
    const prod = productCatalogMap.get(item.productId);
    return {
      label: (prod && prod.label) || item.label || item.productId || 'Sản phẩm',
      productType: item.productType || (prod && prod.productType) || null,
      depthCm: item.depthCm || (prod && prod.depthCm) || null,
      imageUrl: item.imageUrl || (prod && prod.imageUrl) || '',
      colorHex: item.colorHex || (prod && prod.colorHex) || '#C9BFA9',
      material: item.material || (prod && prod.material) || '',
      origWidthCm: (prod && prod.widthCm) || item.widthCm,
      origHeightCm: (prod && prod.heightCm) || item.heightCm,
      origDepthCm: (prod && prod.depthCm) || item.depthCm || null,
    };
  }

  function resolveItemLabel(item) {
    return resolveItemMeta(item).label;
  }

  function getPxPerCm() {
    return CANVAS_WIDTH / Math.max(180, Math.min(1200, state.roomWidthCm));
  }

  function clampRatio(val) {
    return Number(Math.max(0.02, Math.min(0.95, val)).toFixed(4));
  }

  function clampDim(val, minVal, maxVal) {
    return Math.max(minVal, Math.min(maxVal, Number(val)));
  }

  function isSnapEnabled() {
    return Boolean(snapGridCheckbox && snapGridCheckbox.checked);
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

    // Optional 10cm grid snapping while dragging (smooth, no flicker)
    fc.on('object:moving', function onMoving(ev) {
      const target = ev && ev.target;
      if (!target || !target.hdsUid || !isSnapEnabled()) return;
      const snapPx = Math.max(4, 10 * getPxPerCm());
      target.set({
        left: Math.round((target.left || 0) / snapPx) * snapPx,
        top: Math.round((target.top || 0) / snapPx) * snapPx,
      });
    });

    fc.on('object:modified', function onObjModified(ev) {
      const target = ev && ev.target;
      if (!target || !target.hdsUid) return;
      const syncRes = syncItemFromFabricObject(target);
      if (syncRes && syncRes.scaled) {
        replaceFabricItemInPlace(target.hdsUid);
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
    const wallH = Math.round(CANVAS_HEIGHT * WALL_RATIO);
    const floorH = CANVAS_HEIGHT - wallH;

    // 1. Soft gradient wall
    const wallFill = fabricLib.Gradient
      ? new fabricLib.Gradient({
          type: 'linear',
          coords: { x1: 0, y1: 0, x2: 0, y2: wallH },
          colorStops: [
            { offset: 0, color: palette.wallTop },
            { offset: 1, color: palette.wallBot },
          ],
        })
      : palette.wallTop;
    fc.add(
      new fabricLib.Rect({
        left: 0,
        top: 0,
        originX: 'left',
        originY: 'top',
        width: CANVAS_WIDTH,
        height: wallH,
        fill: wallFill,
        selectable: false,
        evented: false,
        hdsBgDecor: true,
      })
    );

    // 2. Subtle architectural daylight shaft from upper-left window
    if (fabricLib.Polygon) {
      fc.add(
        new fabricLib.Polygon(
          [
            { x: 0, y: 0 },
            { x: 260, y: 0 },
            { x: 480, y: CANVAS_HEIGHT },
            { x: 60, y: CANVAS_HEIGHT },
          ],
          {
            fill: 'rgba(255, 251, 240, 0.24)',
            selectable: false,
            evented: false,
            hdsBgDecor: true,
          }
        )
      );
    }

    // 3. Perspective floor gradient
    const floorFill = fabricLib.Gradient
      ? new fabricLib.Gradient({
          type: 'linear',
          coords: { x1: 0, y1: 0, x2: 0, y2: floorH },
          colorStops: [
            { offset: 0, color: palette.floorTop },
            { offset: 1, color: palette.floorBot },
          ],
        })
      : palette.floorTop;
    fc.add(
      new fabricLib.Rect({
        left: 0,
        top: wallH,
        originX: 'left',
        originY: 'top',
        width: CANVAS_WIDTH,
        height: floorH,
        fill: floorFill,
        selectable: false,
        evented: false,
        hdsBgDecor: true,
      })
    );

    // 4. Perspective wooden plank lines converging softly toward room center horizon
    const vpX = CANVAS_WIDTH / 2;
    const plankCount = 10;
    for (let i = 0; i <= plankCount; i += 1) {
      const topX = (i / plankCount) * CANVAS_WIDTH;
      const botX = vpX + (topX - vpX) * 1.55;
      fc.add(
        new fabricLib.Line([topX, wallH, botX, CANVAS_HEIGHT], {
          stroke: palette.plank,
          strokeWidth: 1,
          selectable: false,
          evented: false,
          hdsBgDecor: true,
        })
      );
    }
    for (let r = 1; r <= 4; r += 1) {
      const ry = wallH + Math.round((r / 4) * (r / 4) * floorH);
      fc.add(
        new fabricLib.Line([0, ry, CANVAS_WIDTH, ry], {
          stroke: palette.plank,
          strokeWidth: 1,
          selectable: false,
          evented: false,
          hdsBgDecor: true,
        })
      );
    }

    // 5. Architectural baseboard molding separating wall and floor
    fc.add(
      new fabricLib.Rect({
        left: 0,
        top: wallH - 12,
        originX: 'left',
        originY: 'top',
        width: CANVAS_WIDTH,
        height: 12,
        fill: palette.molding,
        stroke: 'rgba(130,115,96,0.28)',
        strokeWidth: 1,
        selectable: false,
        evented: false,
        hdsBgDecor: true,
      })
    );

    // 6. Clean cm scale ruler ticks along floor edge (every 50cm)
    const stepPx = Math.max(24, 50 * pxPerCm);
    let cmMark = 0;
    for (let x = 0; x <= CANVAS_WIDTH; x += stepPx) {
      fc.add(
        new fabricLib.Line([x, CANVAS_HEIGHT - 10, x, CANVAS_HEIGHT], {
          stroke: 'rgba(70,60,48,0.55)',
          strokeWidth: 1,
          selectable: false,
          evented: false,
          hdsBgDecor: true,
        })
      );
      if (cmMark > 0 && x < CANVAS_WIDTH - 28) {
        const markText = createFabricTextCompat(cmMark + 'cm', {
          left: x + 3,
          top: CANVAS_HEIGHT - 15,
          originX: 'left',
          originY: 'top',
          fontSize: 9,
          fontFamily: 'Consolas, monospace',
          fill: 'rgba(55,46,36,0.68)',
          selectable: false,
          evented: false,
          hdsBgDecor: true,
        });
        if (markText) fc.add(markText);
      }
      cmMark += 50;
    }

    const scaleText = createFabricTextCompat(
      'Studio 2.5D · ' +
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
        fontSize: 11.5,
        fontFamily: 'Consolas, monospace',
        fill: '#4C453D',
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
        fc.getObjects().forEach(function hideWall(o) {
          if (o.hdsBgDecor && (o.type === 'rect' || o.type === 'polygon')) {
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
    if (t === 'rug') return { fill: 'rgba(222, 214, 198, 0.78)', stroke: '#9B907E', text: '#2C2A26' };
    if (t === 'lamp') return { fill: 'rgba(229, 211, 179, 0.88)', stroke: '#8F7143', text: '#2C2418' };
    if (t === 'plant') return { fill: 'rgba(91, 115, 100, 0.82)', stroke: '#3B4D42', text: '#FFFFFF' };
    if (t === 'coffee_table' || t === 'dining_table') return { fill: 'rgba(200, 176, 146, 0.90)', stroke: '#7A5E3E', text: '#2B2218' };
    if (t === 'mirror') return { fill: 'rgba(197, 206, 214, 0.82)', stroke: '#5C6974', text: '#1D252C' };
    return { fill: 'rgba(110, 88, 70, 0.88)', stroke: '#423328', text: '#FFFFFF' };
  }

  function getItemVisualCm(item) {
    const meta = resolveItemMeta(item);
    const floorRug = isFloorRugItem(item);
    const wCm = Math.max(MIN_DIM_CM, Number(item.widthCm) || meta.origWidthCm || 100);
    const hCm = floorRug
      ? Math.max(30, Number(item.depthCm) || meta.origDepthCm || 140)
      : Math.max(MIN_DIM_CM, Number(item.heightCm) || meta.origHeightCm || 80);
    return { wCm, hCm, floorRug, meta };
  }

  /**
   * Draws an exact-size rounded cover-cropped product photo onto an offscreen <canvas>
   * so FabricImage renders at scaleX=1, scaleY=1 (completely eliminates Fabric 7 clipPath scaling bug!).
   */
  function createRoundedPhotoCanvas(img, width, height, radius, captionText, opacityAlpha, productType) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cvs = document.createElement('canvas');
    cvs.width = Math.max(1, Math.round(width * dpr));
    cvs.height = Math.max(1, Math.round(height * dpr));
    const ctx = cvs.getContext('2d');
    if (!ctx) return cvs;
    ctx.scale(dpr, dpr);

    // Rounded rect clip
    const r = Math.max(0, Math.min(radius, Math.min(width, height) / 2));
    ctx.beginPath();
    ctx.moveTo(r, 0);
    ctx.lineTo(width - r, 0);
    ctx.quadraticCurveTo(width, 0, width, r);
    ctx.lineTo(width, height - r);
    ctx.quadraticCurveTo(width, height, width - r, height);
    ctx.lineTo(r, height);
    ctx.quadraticCurveTo(0, height, 0, height - r);
    ctx.lineTo(0, r);
    ctx.quadraticCurveTo(0, 0, r, 0);
    ctx.closePath();
    ctx.clip();

    const boxRatio = width / Math.max(1, height);
    const natW = Math.max(1, img.naturalWidth || img.width || 800);
    const natH = Math.max(1, img.naturalHeight || img.height || 600);
    const imgRatio = natW / natH;

    // Tall/narrow items (e.g. floor lamp 42x158cm, mirror, tall plant): use a clean studio pedestal
    // card with framed top photo + architectural silhouette instead of stretching a 4:3 room photo!
    const usePedestalMode = boxRatio < 0.56 && height >= 95 && width >= 44;
    if (usePedestalMode) {
      const bgGrad = ctx.createLinearGradient(0, 0, 0, height);
      bgGrad.addColorStop(0, '#FAF8F3');
      bgGrad.addColorStop(1, '#EDE6D9');
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, width, height);

      // Clean framed real-photo inset at top
      const pad = 6;
      const thumbW = Math.max(24, width - pad * 2);
      const thumbH = Math.min(Math.round(height * 0.34), Math.round(thumbW * 0.92));
      ctx.save();
      ctx.beginPath();
      const tr = 5;
      ctx.moveTo(pad + tr, pad);
      ctx.lineTo(pad + thumbW - tr, pad);
      ctx.quadraticCurveTo(pad + thumbW, pad, pad + thumbW, pad + tr);
      ctx.lineTo(pad + thumbW, pad + thumbH - tr);
      ctx.quadraticCurveTo(pad + thumbW, pad + thumbH, pad + thumbW - tr, pad + thumbH);
      ctx.lineTo(pad + tr, pad + thumbH);
      ctx.quadraticCurveTo(pad, pad + thumbH, pad, pad + thumbH - tr);
      ctx.lineTo(pad, pad + tr);
      ctx.quadraticCurveTo(pad, pad, pad + tr, pad);
      ctx.closePath();
      ctx.clip();
      let psx = 0, psy = 0, psw = natW, psh = natH;
      const thumbRatio = thumbW / Math.max(1, thumbH);
      if (imgRatio > thumbRatio) { psw = natH * thumbRatio; psx = (natW - psw) / 2; }
      else { psh = natW / thumbRatio; psy = (natH - psh) / 2; }
      ctx.drawImage(img, psx, psy, psw, psh, pad, pad, thumbW, thumbH);
      ctx.restore();
      ctx.strokeStyle = 'rgba(139, 101, 58, 0.25)';
      ctx.lineWidth = 1;
      ctx.strokeRect(pad + 0.5, pad + 0.5, thumbW - 1, thumbH - 1);

      // Architectural minimal silhouette below photo inset
      const cx = width / 2;
      const silTop = pad + thumbH + 14;
      const silBot = height - 30;
      const silH = Math.max(24, silBot - silTop);
      ctx.save();
      const pType = String(productType || '').toLowerCase();
      if (pType === 'mirror') {
        const mw = Math.min(width * 0.56, 46);
        ctx.strokeStyle = '#6E5A44';
        ctx.lineWidth = 2.5;
        ctx.fillStyle = 'rgba(218, 226, 232, 0.72)';
        ctx.beginPath();
        ctx.moveTo(cx - mw / 2, silBot);
        ctx.lineTo(cx - mw / 2, silTop + mw / 2);
        ctx.arc(cx, silTop + mw / 2, mw / 2, Math.PI, 0);
        ctx.lineTo(cx + mw / 2, silBot);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else if (pType === 'plant') {
        ctx.fillStyle = '#B8A894';
        ctx.fillRect(cx - 10, silBot - 16, 20, 16);
        ctx.fillStyle = '#5B7364';
        ctx.beginPath();
        ctx.ellipse(cx, silTop + silH * 0.42, Math.min(width * 0.3, 20), Math.max(14, silH * 0.35), 0, 0, Math.PI * 2);
        ctx.fill();
      } else {
        // Default floor lamp silhouette
        ctx.fillStyle = '#E5D3B3';
        ctx.strokeStyle = '#8F7143';
        ctx.lineWidth = 1.4;
        const shadeTopW = Math.min(width * 0.32, 22);
        const shadeBotW = Math.min(width * 0.58, 42);
        const shadeH = Math.min(28, silH * 0.24);
        ctx.beginPath();
        ctx.moveTo(cx - shadeTopW / 2, silTop);
        ctx.lineTo(cx + shadeTopW / 2, silTop);
        ctx.lineTo(cx + shadeBotW / 2, silTop + shadeH);
        ctx.lineTo(cx - shadeBotW / 2, silTop + shadeH);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        // Brass stem & round base
        ctx.strokeStyle = '#5A4A38';
        ctx.lineWidth = 2.4;
        ctx.beginPath();
        ctx.moveTo(cx, silTop + shadeH);
        ctx.lineTo(cx, silBot - 4);
        ctx.stroke();
        ctx.fillStyle = '#5A4A38';
        ctx.beginPath();
        ctx.ellipse(cx, silBot - 3, Math.min(width * 0.28, 18), 4, 0, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    } else {
      // Cover-crop natural photo into (width x height) with zero distortion
      let sx = 0, sy = 0, sw = natW, sh = natH;
      if (imgRatio > boxRatio) {
        sw = natH * boxRatio;
        sx = (natW - sw) / 2;
      } else if (imgRatio < boxRatio) {
        sh = natW / boxRatio;
        sy = (natH - sh) / 2;
      }
      ctx.globalAlpha = typeof opacityAlpha === 'number' ? opacityAlpha : 1;
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, width, height);
      ctx.globalAlpha = 1;
    }

    // Clean inner bottom scrim + ellipsized caption (never overflows outside card!)
    if (captionText && width >= 54 && height >= 40) {
      const barH = Math.min(26, Math.max(18, Math.round(height * 0.2)));
      const grad = ctx.createLinearGradient(0, height - barH - 8, 0, height);
      grad.addColorStop(0, usePedestalMode ? 'rgba(20, 21, 20, 0.85)' : 'rgba(20, 21, 20, 0)');
      grad.addColorStop(0.35, usePedestalMode ? 'rgba(20, 21, 20, 0.90)' : 'rgba(20, 21, 20, 0.72)');
      grad.addColorStop(1, usePedestalMode ? 'rgba(20, 21, 20, 0.94)' : 'rgba(20, 21, 20, 0.86)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, height - (usePedestalMode ? barH : barH + 8), width, usePedestalMode ? barH : barH + 8);

      ctx.fillStyle = '#F5F2EC';
      ctx.font = (width < 110 ? '500 9px' : '500 10px') + ' "Segoe UI", system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const maxTextW = Math.max(16, width - 10);
      let label = captionText;
      if (ctx.measureText(label).width > maxTextW) {
        while (label.length > 3 && ctx.measureText(label + '…').width > maxTextW) {
          label = label.slice(0, -1);
        }
        label = label.trimEnd() + '…';
      }
      ctx.fillText(label, width / 2, height - barH / 2);
    }

    // Subtle crisp frame stroke
    ctx.strokeStyle = usePedestalMode ? 'rgba(139, 101, 58, 0.35)' : 'rgba(245, 242, 236, 0.55)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    return cvs;
  }

  function buildFabricItemGroup(item, pxPerCm) {
    const vis = getItemVisualCm(item);
    const w = Math.max(MIN_VISUAL_PX, Math.round(vis.wCm * pxPerCm));
    const h = Math.max(MIN_VISUAL_PX, Math.round(vis.hCm * pxPerCm));
    const centerX = Math.max(w / 2 + 4, Math.min(CANVAS_WIDTH - w / 2 - 4, Math.round(item.xRatio * CANVAS_WIDTH)));
    const centerY = Math.max(h / 2 + 12, Math.min(CANVAS_HEIGHT - h / 2 - 8, Math.round(item.yRatio * CANVAS_HEIGHT)));
    const tone = resolveCanvasFill(item);
    const displayLabel = vis.meta.label;
    const shortLabel = displayLabel.length > 26 ? displayLabel.slice(0, 25) + '…' : displayLabel;
    const dimText = Math.round(vis.wCm) + '×' + Math.round(vis.hCm) + 'cm';

    const cachedImg = !item.isPreset && vis.meta.imageUrl
      ? getCachedProductImage(vis.meta.imageUrl, function onReady() {
          replaceFabricItemInPlace(item.uid);
        })
      : null;

    const children = [];
    const radius = vis.floorRug ? 4 : 8;

    // Grounded soft contact shadow under card / rug
    const cardFrame = new fabricLib.Rect({
      width: w,
      height: h,
      originX: 'center',
      originY: 'center',
      rx: radius,
      ry: radius,
      fill: cachedImg ? '#F5F2EC' : tone.fill,
      stroke: cachedImg ? 'rgba(68, 56, 44, 0.30)' : tone.stroke,
      strokeWidth: cachedImg ? 1 : (vis.floorRug ? 1.5 : 2),
      shadow: fabricLib.Shadow
        ? new fabricLib.Shadow({
            color: vis.floorRug ? 'rgba(30, 24, 18, 0.14)' : 'rgba(26, 20, 14, 0.24)',
            blur: vis.floorRug ? 10 : 16,
            offsetX: 0,
            offsetY: vis.floorRug ? 3 : 8,
          })
        : undefined,
    });
    children.push(cardFrame);

    if (cachedImg && fabricLib.FabricImage) {
      const compactCaption = w < 120 ? dimText : shortLabel + ' · ' + dimText;
      const photoCanvas = createRoundedPhotoCanvas(
        cachedImg,
        w,
        h,
        radius,
        compactCaption,
        vis.floorRug ? 0.94 : 1,
        vis.meta.productType
      );
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const fImg = new fabricLib.FabricImage(photoCanvas, {
        originX: 'center',
        originY: 'center',
        left: 0,
        top: 0,
        scaleX: 1 / dpr,
        scaleY: 1 / dpr,
      });
      children.push(fImg);
    } else {
      const textObj = createFabricTextCompat(
        w < 90 ? dimText : shortLabel + '\n' + dimText,
        {
          originX: 'center',
          originY: vis.floorRug ? 'bottom' : 'center',
          top: vis.floorRug ? h / 2 - 8 : 0,
          fontSize: Math.min(11.5, Math.max(9, Math.round(Math.min(w, h) / 7))),
          fontFamily: 'Segoe UI, sans-serif',
          textAlign: 'center',
          fill: tone.text,
        }
      );
      if (textObj) children.push(textObj);
    }

    const group = new fabricLib.Group(children, {
      left: centerX,
      top: centerY,
      originX: 'center',
      originY: 'center',
      angle: Number(item.rotationDeg) || 0,
      opacity: item.isPreset ? 0.72 : 1,
      lockSkewingX: true,
      lockSkewingY: true,
      lockScalingFlip: true,
      cornerColor: '#8B653A',
      cornerStrokeColor: '#F5F2EC',
      cornerStyle: 'circle',
      cornerSize: 10,
      borderColor: '#8B653A',
      transparentCorners: false,
      hdsUid: item.uid,
      hdsIsFloorRug: vis.floorRug,
      hdsBaseWidthCm: vis.wCm,
      hdsBaseHeightCm: vis.floorRug ? Number(item.heightCm) || 2 : vis.hCm,
      hdsBaseDepthCm: vis.floorRug ? vis.hCm : Number(item.depthCm) || null,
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

  /**
   * DEF-03 & Rug Scaling Fix:
   * - Preserves physical cm cleanly during drag/rotate.
   * - On scale: updates widthCm AND depthCm for floor rugs (keeping heightCm=2cm untouched so
   *   rugs NEVER mutate into 10cm solid boxes when clicking "Thu nhỏ"!).
   * - Uses floating rounding (0.1cm precision) internally so repeated small scales never stall!
   */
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

    const sx = typeof obj.scaleX === 'number' ? obj.scaleX : 1;
    const sy = typeof obj.scaleY === 'number' ? obj.scaleY : 1;
    const scaled = Math.abs(sx - 1) > 0.005 || Math.abs(sy - 1) > 0.005;
    if (scaled) {
      const floorRug = Boolean(obj.hdsIsFloorRug || isFloorRugItem(item));
      const baseW = Number(obj.hdsBaseWidthCm) || Number(item.widthCm) || 100;
      const nextW = clampDim(Math.round(baseW * sx * 10) / 10, MIN_DIM_CM, MAX_DIM_CM);
      item.widthCm = nextW;
      obj.hdsBaseWidthCm = nextW;

      if (floorRug) {
        const baseD = Number(obj.hdsBaseDepthCm) || Number(item.depthCm) || 140;
        const nextD = clampDim(Math.round(baseD * sy * 10) / 10, 30, MAX_DIM_CM);
        item.depthCm = nextD;
        obj.hdsBaseDepthCm = nextD;
        // Preserve authentic rug thickness (e.g. 2cm) — NEVER clamp to 10cm!
        item.heightCm = Math.max(1, Math.min(6, Number(item.heightCm) || 2));
      } else {
        const baseH = Number(obj.hdsBaseHeightCm) || Number(item.heightCm) || 80;
        const nextH = clampDim(Math.round(baseH * sy * 10) / 10, MIN_DIM_CM, MAX_DIM_CM);
        item.heightCm = nextH;
        obj.hdsBaseHeightCm = nextH;
      }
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

  /** Smooth single-object rebuild (no fc.clear(), preserves z-index, selection & drag responsiveness) */
  function replaceFabricItemInPlace(uid) {
    const fc = state.fabricCanvas;
    if (!fc) return;
    const item = state.items.find(function findIt(x) { return x.uid === uid; });
    if (!item) return;
    const objs = fc.getObjects();
    const oldIdx = objs.findIndex(function match(o) { return o && o.hdsUid === uid; });
    if (oldIdx === -1) return;
    const wasActive = fc.getActiveObject && fc.getActiveObject() && fc.getActiveObject().hdsUid === uid;
    const nextGrp = buildFabricItemGroup(item, getPxPerCm());
    fc.remove(objs[oldIdx]);
    if (typeof fc.insertAt === 'function') {
      fc.insertAt(oldIdx, nextGrp);
    } else {
      fc.add(nextGrp);
      if (typeof fc.moveObjectTo === 'function') fc.moveObjectTo(nextGrp, oldIdx);
    }
    if (wasActive) fc.setActiveObject(nextGrp);
    fc.renderAll();
    renderPlacedList();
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

  function redrawFabricCanvas(opts) {
    const fc = state.fabricCanvas;
    if (!fc) return;
    const activeUid = fc.getActiveObject && fc.getActiveObject() ? fc.getActiveObject().hdsUid : null;
    fc.clear();
    fc.backgroundColor = (ROOM_PALETTES[state.roomPresetId] || ROOM_PALETTES.LIVING_ROOM).wallTop;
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
    renderPlacedList(opts);
  }

  function updateFitBadge() {
    if (!fitBadge) return;
    if (state.items.length === 0) {
      fitBadge.className = 'badge badge-sage nowrap';
      fitBadge.textContent = 'Bố cục: Sẵn sàng';
      return;
    }
    const pxPerCm = getPxPerCm();
    let edgeWarningCount = 0;
    const boxes = [];
    state.items.forEach(function collectBox(it) {
      const vis = getItemVisualCm(it);
      const w = Math.max(MIN_VISUAL_PX, vis.wCm * pxPerCm);
      const h = Math.max(MIN_VISUAL_PX, vis.hCm * pxPerCm);
      const rawCx = it.xRatio * CANVAS_WIDTH;
      const rawCy = it.yRatio * CANVAS_HEIGHT;
      const cx = Math.max(w / 2 + 4, Math.min(CANVAS_WIDTH - w / 2 - 4, rawCx));
      const cy = Math.max(h / 2 + 12, Math.min(CANVAS_HEIGHT - h / 2 - 8, rawCy));
      if (w > CANVAS_WIDTH - 12 || h > CANVAS_HEIGHT - 24) {
        edgeWarningCount += 1;
      }
      if (!it.isPreset && !vis.floorRug) {
        boxes.push({ left: cx - w / 2, right: cx + w / 2, top: cy - h / 2, bottom: cy + h / 2, area: w * h });
      }
    });
    let overlapPairs = 0;
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i], b = boxes[j];
        const ox = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
        const oy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
        const inter = ox * oy;
        const minArea = Math.min(a.area, b.area);
        if (inter > 0 && minArea > 0 && inter / minArea > 0.35) {
          overlapPairs += 1;
        }
      }
    }
    if (edgeWarningCount > 0) {
      fitBadge.className = 'badge badge-amber nowrap';
      fitBadge.textContent = 'Sát mép tường (' + edgeWarningCount + ')';
    } else if (overlapPairs > 0) {
      fitBadge.className = 'badge badge-amber nowrap';
      fitBadge.textContent = 'Chồng lấn (' + overlapPairs + ' cặp)';
    } else {
      fitBadge.className = 'badge badge-sage nowrap';
      fitBadge.textContent = 'Bố cục: Vừa vặn';
    }
  }

  function emitStudioSnapshot(detail) {
    if (typeof window.dispatchEvent === 'function' && typeof window.CustomEvent === 'function') {
      window.dispatchEvent(new window.CustomEvent('hds:studio-change', { detail: detail || null }));
    }
  }

  function buildStudio3DSnapshot() {
    const activeObj = state.fabricCanvas && state.fabricCanvas.getActiveObject ? state.fabricCanvas.getActiveObject() : null;
    const activeUid = activeObj ? activeObj.hdsUid : null;
    return {
      roomPresetId: state.roomPresetId,
      roomWidthCm: Math.max(180, Math.min(1200, Number(state.roomWidthCm) || 420)),
      activeUid,
      items: state.items.map(function mapFor3d(it) {
        const meta = resolveItemMeta(it);
        return {
          uid: it.uid,
          isPreset: Boolean(it.isPreset),
          presetObjectCode: it.presetObjectCode || null,
          productId: it.productId || null,
          productType: meta.productType || (it.isPreset ? 'preset' : 'decor'),
          label: meta.label,
          widthCm: Math.max(2, Number(it.widthCm) || Number(meta.origWidthCm) || 80),
          depthCm: Math.max(2, Number(it.depthCm) || Number(meta.depthCm) || Number(meta.origDepthCm) || 45),
          heightCm: Math.max(1, Number(it.heightCm) || Number(meta.origHeightCm) || 80),
          colorHex: meta.colorHex || '#C9BFA9',
          material: meta.material || '',
          imageUrl: meta.imageUrl || '',
          xRatio: clampRatio(Number(it.xRatio) || 0.5),
          yRatio: clampRatio(Number(it.yRatio) || 0.6),
          rotationDeg: normalizeRotationDeg(it.rotationDeg || 0),
        };
      }),
    };
  }

  window.HdsStudioBridge = Object.freeze({
    getSnapshot: buildStudio3DSnapshot,
    selectByUid(uid, opts) {
      const fc = state.fabricCanvas;
      if (!fc || !uid) return;
      const target = fc.getObjects().find(function findObj(o) { return o && o.hdsUid === uid; });
      if (target && typeof fc.setActiveObject === 'function') {
        fc.setActiveObject(target);
        fc.renderAll();
        renderPlacedList({ skipEmit: Boolean(opts && opts.from3d) });
      }
    },
    updateItemTransform(uid, patch) {
      const item = state.items.find(function findByUid(it) { return it && it.uid === uid; });
      if (!item || !patch) return false;
      if (Number.isFinite(patch.xRatio)) item.xRatio = clampRatio(patch.xRatio);
      if (Number.isFinite(patch.yRatio)) item.yRatio = clampRatio(patch.yRatio);
      if (Number.isFinite(patch.rotationDeg)) item.rotationDeg = normalizeRotationDeg(patch.rotationDeg);
      redrawFabricCanvas({ skipEmit: true });
      persistAutosave(true);
      return true;
    },
    removeByUid(uid) {
      const before = state.items.length;
      state.items = state.items.filter(function keep(it) { return it && it.uid !== uid; });
      if (state.items.length !== before) {
        redrawFabricCanvas();
        persistAutosave(false);
        return true;
      }
      return false;
    },
  });

  function renderPlacedList(opts) {
    updateFitBadge();
    if (!opts || !opts.skipEmit) emitStudioSnapshot();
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
      const kind = item.isPreset ? '[Preset 0 VND]' : '[SKU]';
      const selectedMark = activeUid === item.uid ? ' ★ ' : '';
      const rot = normalizeRotationDeg(item.rotationDeg);
      const vis = getItemVisualCm(item);
      labelEl.textContent =
        selectedMark +
        '[L' +
        idx +
        '] ' +
        kind +
        ' ' +
        vis.meta.label +
        ' (' +
        Math.round(vis.wCm) +
        '×' +
        Math.round(vis.hCm) +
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
    // Strict schemaVersion: 2 whitelist — ZERO PII/images/labels persisted in draftJson.
    if (state.fabricCanvas) {
      syncStateOrderFromCanvas(state.fabricCanvas);
    }
    return {
      schemaVersion: 2,
      roomPresetId: state.roomPresetId,
      roomWidthCm: Math.round(state.roomWidthCm),
      items: state.items.map(function mapItem(item, idx) {
        const rotationDeg = normalizeRotationDeg(item.rotationDeg);
        const wRounded = Math.max(10, Math.min(1000, Math.round(Number(item.widthCm) || 100)));
        const hRounded = isFloorRugItem(item)
          ? Math.max(1, Math.min(6, Math.round(Number(item.heightCm) || 2)))
          : Math.max(10, Math.min(1000, Math.round(Number(item.heightCm) || 80)));
        if (item.isPreset) {
          return {
            isPreset: true,
            presetObjectCode: item.presetObjectCode,
            xRatio: clampRatio(item.xRatio),
            yRatio: clampRatio(item.yRatio),
            widthCm: wRounded,
            heightCm: hRounded,
            rotationDeg,
            zIndex: idx,
          };
        }
        return {
          isPreset: false,
          productId: item.productId,
          xRatio: clampRatio(item.xRatio),
          yRatio: clampRatio(item.yRatio),
          widthCm: wRounded,
          heightCm: hRounded,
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
      const cat = !it.isPreset && it.productId ? productCatalogMap.get(it.productId) : null;
      const hydrated = {
        uid: 'it-' + Date.now() + '-' + idx,
        isPreset: Boolean(it.isPreset),
        presetObjectCode: it.presetObjectCode || null,
        productId: it.productId || null,
        productType: (cat && cat.productType) || null,
        depthCm: (cat && cat.depthCm) || null,
        imageUrl: (cat && cat.imageUrl) || '',
        xRatio: Number(it.xRatio) || 0.5,
        yRatio: Number(it.yRatio) || 0.65,
        widthCm: Number(it.widthCm) || (cat && cat.widthCm) || 100,
        heightCm: Number(it.heightCm) || (cat && cat.heightCm) || 80,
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
              widthCm: Math.max(10, Math.round(it.widthCm)),
              heightCm: Math.max(10, Math.round(it.heightCm)),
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
    const cat = !itemData.isPreset && itemData.productId ? productCatalogMap.get(itemData.productId) : null;
    const colSlots = [0.22, 0.50, 0.78, 0.36, 0.64];
    const rowSlots = [0.46, 0.64, 0.50];
    const item = {
      uid,
      isPreset: Boolean(itemData.isPreset),
      presetObjectCode: itemData.presetObjectCode || null,
      productId: itemData.productId || null,
      productType: itemData.productType || (cat && cat.productType) || null,
      imageUrl: itemData.imageUrl || (cat && cat.imageUrl) || '',
      widthCm: Number(itemData.widthCm) || (cat && cat.widthCm) || 100,
      heightCm: Number(itemData.heightCm) || (cat && cat.heightCm) || 80,
      depthCm: itemData.depthCm ? Number(itemData.depthCm) : ((cat && cat.depthCm) || null),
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
      replaceFabricItemInPlace(obj.hdsUid);
    } else {
      fc.renderAll();
      renderPlacedList();
    }
    persistAutosave(false);
  }

  function scaleSelectedUniform(factor) {
    mutateSelectedFabricObject(function (_fc, obj) {
      const next = Math.max(0.25, Math.min(3.0, factor));
      obj.scale(next);
    });
  }

  function resetSelectedToCatalogSize() {
    const fc = state.fabricCanvas;
    const obj = fc && fc.getActiveObject();
    if (!obj || !obj.hdsUid) {
      showToast('Hãy chọn một vật thể trên canvas trước.', 'error');
      return;
    }
    const item = state.items.find(function findIt(x) { return x.uid === obj.hdsUid; });
    if (!item) return;
    const meta = resolveItemMeta(item);
    item.widthCm = meta.origWidthCm;
    item.heightCm = meta.origHeightCm;
    if (meta.origDepthCm) item.depthCm = meta.origDepthCm;
    item.rotationDeg = 0;
    replaceFabricItemInPlace(item.uid);
    persistAutosave(false);
    showToast('Đã đưa "' + meta.label + '" về đúng kích thước gốc.', 'success');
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
        imageUrl: btn.getAttribute('data-image-url') || '',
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
    scaleSelectedUniform(1.1);
  });
  bindBtn('studio-scale-down', function () {
    scaleSelectedUniform(0.9);
  });
  bindBtn('studio-scale-reset', resetSelectedToCatalogSize);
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
        mutateSelectedFabricObject(function (f, o) { moveObjectLayerSafely(f, o, 'up'); });
      } else if (ev.key === '[') {
        ev.preventDefault();
        mutateSelectedFabricObject(function (f, o) { moveObjectLayerSafely(f, o, 'down'); });
      } else if (ev.key === '+' || ev.key === '=') {
        ev.preventDefault();
        scaleSelectedUniform(1.1);
      } else if (ev.key === '-') {
        ev.preventDefault();
        scaleSelectedUniform(0.9);
      } else if (ev.key === '0') {
        ev.preventDefault();
        resetSelectedToCatalogSize();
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

  // Palette category quick-filter chips (instant client-side filtering, CSP-safe)
  const studioFilterBtns = document.querySelectorAll('[data-studio-cat-filter]');
  const studioProductItems = document.querySelectorAll('[data-studio-product-item]');
  if (studioFilterBtns.length > 0 && studioProductItems.length > 0) {
    studioFilterBtns.forEach(function bindCatFilter(btn) {
      btn.addEventListener('click', function onCatFilter() {
        const targetCat = btn.getAttribute('data-studio-cat-filter') || '';
        let visibleCount = 0;
        studioProductItems.forEach(function toggleCard(el) {
          const match = !targetCat || el.getAttribute('data-category-id') === targetCat;
          el.classList.toggle('hidden', !match);
          if (match) visibleCount += 1;
        });
        if (paletteCountEl) paletteCountEl.textContent = String(visibleCount);
        studioFilterBtns.forEach(function markBtn(b) {
          const active = b === btn;
          b.classList.toggle('is-active', active);
          b.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
      });
    });
  }

  // Export clean 2x PNG snapshot of current layout (client-side only, zero upload)
  if (exportPngBtn) {
    exportPngBtn.addEventListener('click', function onExportPng() {
      const fc = state.fabricCanvas;
      if (!fc) return;
      const activeObj = fc.getActiveObject ? fc.getActiveObject() : null;
      if (activeObj && typeof fc.discardActiveObject === 'function') {
        fc.discardActiveObject();
        fc.renderAll();
      }
      try {
        const dataUrl = fc.toDataURL({ format: 'png', multiplier: 2 });
        const link = document.createElement('a');
        link.href = dataUrl;
        link.download = 'homedecor-studio-' + state.roomPresetId.toLowerCase() + '.png';
        document.body.appendChild(link);
        link.click();
        link.remove();
        showToast('Đã xuất ảnh bố cục PNG (2× độ phân giải).', 'success');
      } catch (_) {
        showToast('Không thể xuất ảnh PNG từ trình duyệt hiện tại.', 'error');
      } finally {
        if (activeObj && typeof fc.setActiveObject === 'function') {
          fc.setActiveObject(activeObj);
          fc.renderAll();
        }
      }
    });
  }

  // Share read-only non-PII layout link via compact base64url ?layout=...
  function encodeShareLayout(draft) {
    const json = JSON.stringify({
      v: 2,
      r: draft.roomPresetId,
      w: draft.roomWidthCm,
      i: draft.items.slice(0, 40).map(function compact(it) {
        return it.isPreset
          ? [1, it.presetObjectCode, it.xRatio, it.yRatio, it.widthCm, it.heightCm, it.rotationDeg]
          : [0, it.productId, it.xRatio, it.yRatio, it.widthCm, it.heightCm, it.rotationDeg];
      }),
    });
    const bytes = new TextEncoder().encode(json);
    let bin = '';
    for (let k = 0; k < bytes.length; k += 1) bin += String.fromCharCode(bytes[k]);
    return window.btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function decodeShareLayout(token) {
    if (!token || typeof token !== 'string' || token.length > 4096) return null;
    if (!/^[A-Za-z0-9_-]+$/.test(token)) return null;
    const b64 = token.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : '';
    const bin = window.atob(b64 + pad);
    const bytes = new Uint8Array(bin.length);
    for (let k = 0; k < bin.length; k += 1) bytes[k] = bin.charCodeAt(k);
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || parsed.v !== 2 || !Array.isArray(parsed.i)) return null;
    const allowedRoom = ROOM_PALETTES[parsed.r] ? parsed.r : 'LIVING_ROOM';
    const roomWidthCm = Math.max(180, Math.min(1200, Number(parsed.w) || 420));
    const safeItems = [];
    parsed.i.slice(0, 40).forEach(function parseTuple(row, idx) {
      if (!Array.isArray(row) || row.length < 7) return;
      const isPreset = row[0] === 1;
      const codeOrId = String(row[1] || '');
      if (isPreset && !presetCatalogMap.has(codeOrId)) return;
      if (!isPreset && !productCatalogMap.has(codeOrId)) return;
      safeItems.push({
        isPreset,
        presetObjectCode: isPreset ? codeOrId : null,
        productId: isPreset ? null : codeOrId,
        xRatio: clampRatio(Number(row[2]) || 0.5),
        yRatio: clampRatio(Number(row[3]) || 0.6),
        widthCm: clampDim(Number(row[4]) || 100, MIN_DIM_CM, MAX_DIM_CM),
        heightCm: isPreset ? clampDim(Number(row[5]) || 80, MIN_DIM_CM, MAX_DIM_CM) : clampDim(Number(row[5]) || 80, 1, MAX_DIM_CM),
        rotationDeg: normalizeRotationDeg(row[6]),
        zIndex: idx,
      });
    });
    if (safeItems.length === 0) return null;
    return { schemaVersion: 2, roomPresetId: allowedRoom, roomWidthCm, items: safeItems };
  }

  if (shareBtn) {
    shareBtn.addEventListener('click', function onShareLayout() {
      if (state.items.length === 0) {
        showToast('Hãy đặt ít nhất 1 vật thể lên canvas trước khi chia sẻ.', 'error');
        return;
      }
      const token = encodeShareLayout(buildStrictWhitelistDraft());
      const shareUrl = window.location.origin + '/phong-thu?layout=' + encodeURIComponent(token);
      if (window.history && typeof window.history.replaceState === 'function') {
        window.history.replaceState(null, '', '/phong-thu?layout=' + encodeURIComponent(token));
      }
      const done = function () { showToast('Đã sao chép liên kết bố cục chỉ xem (không kèm dữ liệu cá nhân).', 'success'); };
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(shareUrl).then(done).catch(done);
      } else {
        done();
      }
    });
  }

  function maybePreloadSharedLayout() {
    try {
      const qs = new URLSearchParams(window.location.search || '');
      const token = qs.get('layout');
      if (!token) return false;
      const decoded = decodeShareLayout(token);
      if (!decoded) return false;
      loadDraftObjectIntoCanvas(decoded);
      if (draftNameInput && !draftNameInput.value) {
        draftNameInput.value = 'Bản phối chia sẻ';
      }
      showToast('Đã nạp bố cục từ liên kết chia sẻ (' + decoded.items.length + ' vật thể).', 'success');
      return true;
    } catch (_) {
      return false;
    }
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
      window.location.href = '/dang-nhap';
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
    saveDraftBtn.addEventListener('click', function onSaveNew() { submitDraft(false); });
  }
  if (updateDraftBtn) {
    updateDraftBtn.addEventListener('click', function onUpdateExisting() { submitDraft(true); });
  }

  document.querySelectorAll('[data-load-draft-json]').forEach(function bindLoad(btn) {
    btn.addEventListener('click', function onLoadDraft() {
      try {
        const parsed = JSON.parse(btn.getAttribute('data-load-draft-json'));
        const drId = btn.getAttribute('data-load-draft-id');
        const drName = btn.getAttribute('data-load-draft-name');
        loadDraftObjectIntoCanvas(parsed);
        setEditingDraft(drId, drName);
        showToast('Đã nạp bản phối "' + (drName || '') + '" lên Studio 2.5D.', 'success');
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

  if (handoffBtn) {
    handoffBtn.addEventListener('click', async function onHandoff() {
      if (!apiRequest) return;
      const isAuth = root.getAttribute('data-authenticated') === 'true';
      if (!isAuth) {
        showToast('Vui lòng đăng nhập để thêm sản phẩm từ Studio vào giỏ hàng.', 'error');
        window.location.href = '/dang-nhap';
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
        const imgProbe = new window.Image();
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
        imgProbe.onload = function () { finishValidation(imgProbe.naturalWidth || undefined, imgProbe.naturalHeight || undefined); };
        imgProbe.onerror = function () { finishValidation(undefined, undefined); };
        imgProbe.src = dataUrl;
      };
      reader.readAsDataURL(file);
    });
  }

  function layoutHintForIndex(productType, idx, total) {
    if (productType === 'rug') return { xRatio: 0.45, yRatio: 0.65 };
    if (productType === 'sofa' || productType === 'bed') return { xRatio: 0.44, yRatio: 0.44 };
    if (productType === 'coffee_table' || productType === 'dining_table') return { xRatio: 0.44, yRatio: 0.70 };
    if (productType === 'lamp' || productType === 'plant' || productType === 'mirror') return { xRatio: 0.82, yRatio: 0.54 };
    if (productType === 'tv_shelf' || productType === 'wardrobe' || productType === 'wine_cabinet') return { xRatio: 0.18, yRatio: 0.50 };
    const spread = total > 1 ? 0.18 + (idx / (total - 1)) * 0.64 : 0.48;
    return { xRatio: spread, yRatio: idx % 2 === 0 ? 0.46 : 0.68 };
  }

  async function maybePreloadCombo() {
    const comboId = root.getAttribute('data-preload-combo');
    if (!comboId || !apiRequest) return;
    try {
      const data = await apiRequest('/api/v1/combos');
      const found = (data.combos || []).find(function matchCombo(c) { return c.id === comboId; });
      if (!found || !Array.isArray(found.detailedItems)) return;
      const sorted = found.detailedItems.slice().sort(function (a, b) {
        const aRug = a.productType === 'rug' || Number(a.heightCm) <= 6 ? 0 : 1;
        const bRug = b.productType === 'rug' || Number(b.heightCm) <= 6 ? 0 : 1;
        return aRug - bRug;
      });
      sorted.forEach(function addComboSku(it, idx) {
        const paletteBtn = document.querySelector('[data-studio-add-product][data-product-id="' + it.productId + '"]');
        const pType = it.productType || (paletteBtn ? paletteBtn.getAttribute('data-product-type') : null);
        const depthCm = it.depthCm || (paletteBtn ? paletteBtn.getAttribute('data-depth-cm') : null);
        const imgUrl = paletteBtn ? paletteBtn.getAttribute('data-image-url') || '' : '';
        const pos = layoutHintForIndex(pType, idx, sorted.length);
        addItemToCanvas({
          isPreset: false,
          productId: it.productId,
          productType: pType,
          imageUrl: imgUrl,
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
      imageUrl: paletteBtn.getAttribute('data-image-url') || '',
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
  if (!maybePreloadSharedLayout()) {
    maybePreloadCombo();
    maybePreloadProduct();
  }

  window.setInterval(function autoSaveTick() {
    if (state.items.length > 0) {
      persistAutosave(true);
    }
  }, AUTOSAVE_INTERVAL_MS);
})();
