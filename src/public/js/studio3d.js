import * as THREE from '../vendor/three/three.module.js';
import { OrbitControls } from '../vendor/three/OrbitControls.js';
import { GLTFExporter } from '../vendor/three/GLTFExporter.js';

const root = document.getElementById('studio-root');
if (root) {
  const mode2dBtn = document.getElementById('studio-mode-2d');
  const mode3dBtn = document.getElementById('studio-mode-3d');
  const panel2d = document.getElementById('studio-2d-panel');
  const panel3d = document.getElementById('studio-3d-panel');
  const host3d = document.getElementById('studio-3d-host');
  const fallbackEl = document.getElementById('studio-3d-fallback');
  const roomMetaEl = document.getElementById('studio-3d-room-meta');
  const fitBadge3d = document.getElementById('studio-3d-fit-badge');
  const selectedCard = document.getElementById('studio-3d-selected-card');
  const exportPngBtn = document.getElementById('studio-3d-export-png');
  const exportGlbBtn = document.getElementById('studio-3d-export-glb');

  const ROOM_SPECS = {
    LIVING_ROOM: {
      name: 'Phòng khách',
      depthM: 3.8,
      wallH: 2.8,
      wallHex: 0xf2ece2,
      sideWallHex: 0xe8e0d3,
      floorTop: '#D3BF9F',
      floorGrain: '#B79C79',
      baseboardHex: 0xfaf7f2,
      bgHex: 0xece6dc,
    },
    BEDROOM: {
      name: 'Phòng ngủ',
      depthM: 3.6,
      wallH: 2.75,
      wallHex: 0xeee7dd,
      sideWallHex: 0xe3dace,
      floorTop: '#C9B399',
      floorGrain: '#AA9074',
      baseboardHex: 0xf8f4ee,
      bgHex: 0xe9e2d8,
    },
    STUDIO: {
      name: 'Căn hộ Studio',
      depthM: 3.3,
      wallH: 2.75,
      wallHex: 0xecf0eb,
      sideWallHex: 0xe1e6e0,
      floorTop: '#C8CDC6',
      floorGrain: '#AEB5AC',
      baseboardHex: 0xf5f7f4,
      bgHex: 0xe6eae4,
    },
  };

  let is3dActive = false;
  let isDraggingItem = false;
  let webglAvailable = true;
  let initialized = false;
  let renderer = null;
  let scene = null;
  let camera = null;
  let controls = null;
  let roomGroup = null;
  let furnitureGroup = null;
  let helperGroup = null;
  let lampLights = [];
  let ambientLight = null;
  let hemiLight = null;
  let keyLight = null;
  let fillLight = null;
  let windowPaneMat = null;
  let rafId = null;
  let currentLightMode = 'day';
  let currentCamMode = 'iso';
  let selectedUid = null;
  let currentItemsByUid = new Map();
  const elevationCmByUid = new Map();
  let lastRoomDims = { widthM: 4.2, depthM: 3.8, wallH: 2.8, preset: 'LIVING_ROOM' };
  const disposableResources = [];

  function isWallMountedItem(item) {
    if (!item || !item.isPreset) return false;
    const code = String(item.presetObjectCode || '').toUpperCase();
    return code.includes('TV') || code.includes('WINDOW');
  }

  function getDefaultElevationCm(item) {
    if (!item || !item.isPreset) return 0;
    const code = String(item.presetObjectCode || '').toUpperCase();
    if (code.includes('TV')) return 95;
    if (code.includes('WINDOW')) return 100;
    return 0;
  }

  function getItemMaxElevationCm(item) {
    const wallHCm = Math.round((lastRoomDims.wallH || 2.8) * 100);
    const hCm = Math.max(10, Number(item && item.heightCm) || 60);
    return Math.max(0, wallHCm - hCm);
  }

  function getItemElevationCm(item) {
    if (!item) return 0;
    if (item.productType === 'rug' || (!item.isPreset && Number(item.heightCm) <= 6)) return 0;
    if (elevationCmByUid.has(item.uid)) return elevationCmByUid.get(item.uid);
    const def = getDefaultElevationCm(item);
    elevationCmByUid.set(item.uid, def);
    return def;
  }

  function track(res) {
    if (res) disposableResources.push(res);
    return res;
  }

  function clearTracked() {
    while (disposableResources.length > 0) {
      const r = disposableResources.pop();
      if (r && typeof r.dispose === 'function') {
        try { r.dispose(); } catch (_) {}
      }
    }
  }

  function clearGroup(group) {
    if (!group) return;
    while (group.children.length > 0) {
      group.remove(group.children[0]);
    }
  }

  function notifyToast(msg, type) {
    const region = document.getElementById('toast-region');
    if (!region) return;
    const t = document.createElement('div');
    t.className = 'toast ' + (type === 'error' ? 'toast-error' : 'toast-success');
    t.textContent = msg;
    region.appendChild(t);
    window.setTimeout(function () { t.remove(); }, 3200);
  }

  function parseHex(hex, fallback) {
    if (typeof hex === 'string' && /^#[0-9a-f]{6}$/i.test(hex.trim())) {
      return Number.parseInt(hex.trim().slice(1), 16);
    }
    return fallback;
  }

  function makeWoodTexture(baseHex, grainHex, repeatX, repeatY) {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 512;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = baseHex;
    ctx.fillRect(0, 0, 512, 512);
    const plankCount = 8;
    const plankH = 512 / plankCount;
    for (let i = 0; i < plankCount; i += 1) {
      const y = i * plankH;
      ctx.fillStyle = i % 2 === 0 ? 'rgba(255,255,255,0.035)' : 'rgba(60,42,25,0.04)';
      ctx.fillRect(0, y, 512, plankH);
      ctx.strokeStyle = grainHex;
      ctx.globalAlpha = 0.24;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(512, y);
      ctx.stroke();
      const jointX = ((i * 173 + 90) % 440) + 30;
      ctx.beginPath();
      ctx.moveTo(jointX, y);
      ctx.lineTo(jointX, y + plankH);
      ctx.stroke();
      ctx.globalAlpha = 0.08;
      for (let g = 0; g < 10; g += 1) {
        const gy = y + ((g + 0.5) / 10) * plankH;
        ctx.beginPath();
        ctx.moveTo(0, gy);
        ctx.bezierCurveTo(170, gy + ((g % 2) ? 2 : -2), 340, gy + ((g % 2) ? -2 : 2), 512, gy);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }
    const tex = track(new THREE.CanvasTexture(canvas));
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(repeatX, repeatY);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  function makeRugTexture(hexColor) {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 256;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = hexColor || '#D8D2C8';
    ctx.fillRect(0, 0, 256, 256);
    ctx.strokeStyle = 'rgba(255,255,255,0.22)';
    ctx.lineWidth = 1;
    for (let i = 0; i < 256; i += 6) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i, 256);
      ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(60,52,44,0.10)';
    for (let j = 0; j < 256; j += 8) {
      ctx.beginPath();
      ctx.moveTo(0, j);
      ctx.lineTo(256, j);
      ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(248,244,238,0.65)';
    ctx.lineWidth = 12;
    ctx.strokeRect(14, 14, 228, 228);
    const tex = track(new THREE.CanvasTexture(canvas));
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  function stdMat(color, roughness = 0.72, metalness = 0.04, extra = {}) {
    return track(new THREE.MeshStandardMaterial({ color, roughness, metalness, ...extra }));
  }

  function addShadowBox(parent, w, h, d, mat, x, y, z, rx = 0, ry = 0, rz = 0) {
    const geo = track(new THREE.BoxGeometry(w, h, d));
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, y, z);
    if (rx || ry || rz) mesh.rotation.set(rx, ry, rz);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  }

  function addShadowCyl(parent, rt, rb, h, segs, mat, x, y, z) {
    const geo = track(new THREE.CylinderGeometry(rt, rb, h, segs));
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  }

  function addFourLegs(group, w, d, legH, legR, mat, inset = 0.07) {
    const ox = Math.max(0.05, w / 2 - inset);
    const oz = Math.max(0.05, d / 2 - inset);
    [[-ox, -oz], [ox, -oz], [-ox, oz], [ox, oz]].forEach(function (pos) {
      addShadowCyl(group, legR, legR * 0.78, legH, 12, mat, pos[0], legH / 2, pos[1]);
    });
  }

  function buildArchitecturalRoom(spec, widthM, depthM) {
    clearGroup(roomGroup);
    const wallH = spec.wallH;
    const wallT = 0.08;
    const floorTex = makeWoodTexture(spec.floorTop, spec.floorGrain, Math.max(1, widthM / 1.5), Math.max(1, depthM / 1.5));
    const floorMat = stdMat(0xffffff, 0.76, 0.02, { map: floorTex });
    const floor = new THREE.Mesh(track(new THREE.BoxGeometry(widthM, 0.06, depthM)), floorMat);
    floor.position.set(0, -0.03, 0);
    floor.receiveShadow = true;
    floor.name = 'hds_room_floor';
    roomGroup.add(floor);

    const backWallMat = stdMat(spec.wallHex, 0.92, 0.0);
    const sideWallMat = stdMat(spec.sideWallHex, 0.92, 0.0);
    const baseMat = stdMat(spec.baseboardHex, 0.65, 0.02);

    // Back wall
    const backWall = new THREE.Mesh(track(new THREE.BoxGeometry(widthM + wallT * 2, wallH, wallT)), backWallMat);
    backWall.position.set(0, wallH / 2, -depthM / 2 - wallT / 2);
    backWall.receiveShadow = true;
    backWall.name = 'hds_room_wall_back';
    roomGroup.add(backWall);

    // Left wall (open right/front for crisp 3/4 cutaway)
    const leftWall = new THREE.Mesh(track(new THREE.BoxGeometry(wallT, wallH, depthM)), sideWallMat);
    leftWall.position.set(-widthM / 2 - wallT / 2, wallH / 2, 0);
    leftWall.receiveShadow = true;
    leftWall.name = 'hds_room_wall_left';
    roomGroup.add(leftWall);

    // Baseboard trim
    const backTrim = new THREE.Mesh(track(new THREE.BoxGeometry(widthM, 0.11, 0.022)), baseMat);
    backTrim.position.set(0, 0.055, -depthM / 2 + 0.011);
    roomGroup.add(backTrim);
    const leftTrim = new THREE.Mesh(track(new THREE.BoxGeometry(0.022, 0.11, depthM)), baseMat);
    leftTrim.position.set(-widthM / 2 + 0.011, 0.055, 0);
    roomGroup.add(leftTrim);

    // Recessed sunlit window on left wall
    const winW = Math.min(1.45, depthM * 0.42);
    const winH = 1.25;
    const winY = 1.55;
    const frameMat = stdMat(0xfbf9f5, 0.55, 0.05);
    windowPaneMat = track(new THREE.MeshStandardMaterial({
      color: 0xdcebf7,
      emissive: 0xfff5e0,
      emissiveIntensity: currentLightMode === 'night' ? 0.06 : 0.42,
      roughness: 0.18,
      metalness: 0.08,
    }));
    const pane = new THREE.Mesh(track(new THREE.BoxGeometry(0.02, winH, winW)), windowPaneMat);
    pane.position.set(-widthM / 2 + 0.008, winY, -depthM * 0.08);
    roomGroup.add(pane);
    addShadowBox(roomGroup, 0.05, 0.05, winW + 0.08, frameMat, -widthM / 2 + 0.02, winY + winH / 2, -depthM * 0.08);
    addShadowBox(roomGroup, 0.05, 0.05, winW + 0.08, frameMat, -widthM / 2 + 0.02, winY - winH / 2, -depthM * 0.08);
    addShadowBox(roomGroup, 0.04, winH, 0.04, frameMat, -widthM / 2 + 0.02, winY, -depthM * 0.08);
    addShadowBox(roomGroup, 0.04, 0.04, winW, frameMat, -widthM / 2 + 0.02, winY, -depthM * 0.08);

    // Subtle metric ruler ticks along front edge of floor
    const tickMat = track(new THREE.MeshBasicMaterial({ color: 0x8b8174 }));
    for (let m = 0; m <= Math.floor(widthM); m += 1) {
      const tx = -widthM / 2 + m;
      const tick = new THREE.Mesh(track(new THREE.BoxGeometry(0.015, 0.005, 0.09)), tickMat);
      tick.position.set(tx, 0.003, depthM / 2 - 0.045);
      roomGroup.add(tick);
    }

    // Crisp wall floor perimeter border line
    const borderMat = track(new THREE.LineBasicMaterial({ color: 0x9c9284, transparent: true, opacity: 0.45 }));
    const pts = [
      new THREE.Vector3(-widthM / 2, 0.004, -depthM / 2),
      new THREE.Vector3(widthM / 2, 0.004, -depthM / 2),
      new THREE.Vector3(widthM / 2, 0.004, depthM / 2),
      new THREE.Vector3(-widthM / 2, 0.004, depthM / 2),
      new THREE.Vector3(-widthM / 2, 0.004, -depthM / 2),
    ];
    roomGroup.add(new THREE.Line(track(new THREE.BufferGeometry().setFromPoints(pts)), borderMat));
  }

  function buildFurnitureMesh(item) {
    const g = new THREE.Group();
    g.name = item.productId || item.presetObjectCode || item.uid;
    g.userData.uid = item.uid;
    g.userData.isRug = item.productType === 'rug' || (!item.isPreset && item.heightCm <= 6);
    g.userData.isPreset = Boolean(item.isPreset);

    const w = Math.max(0.08, item.widthCm / 100);
    const d = Math.max(0.04, item.depthCm / 100);
    const h = Math.max(0.015, item.heightCm / 100);
    const primaryHex = parseHex(item.colorHex, 0xc9bfa9);
    const matText = String(item.material || '').toLowerCase();
    const oakMat = stdMat(matText.includes('óc chó') ? 0x6b4c35 : 0xc09b70, 0.62, 0.03);
    const darkMetal = stdMat(0x2c2a29, 0.36, 0.72);
    const brassMat = stdMat(0xc5a163, 0.28, 0.85);
    const fabricMat = stdMat(primaryHex, 0.88, 0.02);
    const stoneMat = stdMat(primaryHex, 0.42, 0.08);
    const creamMat = stdMat(0xf4efe8, 0.82, 0.0);

    const pType = String(item.productType || '').toLowerCase();

    if (item.isPreset) {
      const presetMat = stdMat(0x8e9b93, 0.6, 0.05, { transparent: true, opacity: 0.72 });
      const code = String(item.presetObjectCode || '').toUpperCase();
      if (code.includes('TV')) {
        addShadowBox(g, w, h, 0.05, darkMetal, 0, h / 2, 0);
        addShadowBox(g, w * 0.94, h * 0.88, 0.02, stdMat(0x14171a, 0.15, 0.4), 0, h / 2, 0.02);
      } else if (code.includes('WINDOW')) {
        addShadowBox(g, w, h, 0.06, stdMat(0xdfedf8, 0.2, 0.05, { transparent: true, opacity: 0.65 }), 0, h / 2, 0);
      } else {
        addShadowBox(g, w, h, Math.min(0.14, d), presetMat, 0, h / 2, 0);
      }
      return g;
    }

    if (pType === 'rug') {
      const rugTex = makeRugTexture(item.colorHex || '#D8D2C8');
      const rugMat = stdMat(0xffffff, 0.96, 0.0, { map: rugTex });
      const rug = new THREE.Mesh(track(new THREE.BoxGeometry(w, 0.014, d)), rugMat);
      rug.position.set(0, 0.007, 0);
      rug.receiveShadow = true;
      g.add(rug);
      return g;
    }

    if (pType === 'sofa') {
      const legH = 0.14;
      const baseH = 0.12;
      const seatH = 0.18;
      const armW = Math.min(0.18, w * 0.1);
      addFourLegs(g, w, d, legH, 0.028, oakMat, 0.12);
      addShadowBox(g, w, baseH, d, oakMat, 0, legH + baseH / 2, 0);
      const innerW = w - armW * 2;
      const cushions = w >= 2.0 ? 3 : 2;
      const cw = innerW / cushions - 0.018;
      for (let i = 0; i < cushions; i += 1) {
        const cx = -innerW / 2 + (i + 0.5) * (innerW / cushions);
        addShadowBox(g, cw, seatH, d - 0.16, fabricMat, cx, legH + baseH + seatH / 2, 0.06);
        addShadowBox(g, cw, h - legH - baseH - seatH * 0.45, 0.18, fabricMat, cx, legH + baseH + (h - legH - baseH) * 0.62, -d / 2 + 0.12, -0.14, 0, 0);
      }
      addShadowBox(g, armW, 0.34, d - 0.04, fabricMat, -w / 2 + armW / 2, legH + baseH + 0.17, 0);
      addShadowBox(g, armW, 0.34, d - 0.04, fabricMat, w / 2 - armW / 2, legH + baseH + 0.17, 0);
      // Throw pillows
      const pillowMat = stdMat(0x9a8f7e, 0.9, 0.0);
      addShadowBox(g, 0.34, 0.32, 0.11, pillowMat, -w / 2 + armW + 0.22, legH + baseH + seatH + 0.14, -d / 2 + 0.26, -0.25, 0.22, 0.08);
      addShadowBox(g, 0.34, 0.32, 0.11, creamMat, w / 2 - armW - 0.22, legH + baseH + seatH + 0.14, -d / 2 + 0.26, -0.25, -0.22, -0.08);
      return g;
    }

    if (pType === 'coffee_table') {
      const topH = 0.04;
      const legH = Math.max(0.2, h - topH);
      if (Math.abs(w - d) < 0.12) {
        addShadowCyl(g, w / 2, w / 2 - 0.015, topH, 32, stoneMat, 0, h - topH / 2, 0);
        for (let i = 0; i < 4; i += 1) {
          const ang = (i * Math.PI) / 2 + Math.PI / 4;
          addShadowCyl(g, 0.025, 0.018, legH, 10, oakMat, Math.cos(ang) * (w * 0.30), legH / 2, Math.sin(ang) * (d * 0.30));
        }
      } else {
        const legMat = matText.includes('thép') ? darkMetal : oakMat;
        addShadowBox(g, w, topH, d, stoneMat, 0, h - topH / 2, 0);
        addFourLegs(g, w, d, legH, 0.022, legMat, 0.08);
        addShadowBox(g, w - 0.16, 0.025, 0.025, legMat, 0, 0.12, 0);
      }
      return g;
    }

    if (pType === 'dining_table') {
      const topH = 0.045;
      const legH = Math.max(0.5, h - topH);
      addShadowBox(g, w, topH, d, stoneMat, 0, h - topH / 2, 0);
      addShadowBox(g, w - 0.2, 0.06, d - 0.2, darkMetal, 0, h - topH - 0.03, 0);
      addFourLegs(g, w, d, legH, 0.03, darkMetal, 0.12);
      return g;
    }

    if (pType === 'chair') {
      if (w >= 1.0) {
        // Bench (Nori)
        addFourLegs(g, w, d, h - 0.1, 0.024, oakMat, 0.09);
        addShadowBox(g, w, 0.04, d, oakMat, 0, h - 0.08, 0);
        addShadowBox(g, w - 0.04, 0.07, d - 0.04, fabricMat, 0, h - 0.035, 0);
      } else if (w <= 0.56) {
        // Dining chair (Como)
        const seatY = 0.45;
        addFourLegs(g, w, d, seatY - 0.03, 0.016, darkMetal, 0.05);
        addShadowBox(g, w, 0.05, d, fabricMat, 0, seatY, 0);
        addShadowBox(g, w * 0.94, Math.max(0.28, h - seatY), 0.045, fabricMat, 0, seatY + (h - seatY) / 2, -d / 2 + 0.03, -0.08, 0, 0);
      } else {
        // Lounge armchair (Atelier)
        const seatY = 0.41;
        addFourLegs(g, w, d, 0.24, 0.024, oakMat, 0.1);
        addShadowBox(g, w - 0.12, 0.16, d - 0.12, fabricMat, 0, seatY - 0.08, 0.02);
        addShadowBox(g, w - 0.14, h - seatY + 0.04, 0.14, fabricMat, 0, seatY + (h - seatY) * 0.46, -d / 2 + 0.12, -0.18, 0, 0);
        addShadowBox(g, 0.1, 0.26, d - 0.14, oakMat, -w / 2 + 0.07, seatY, 0);
        addShadowBox(g, 0.1, 0.26, d - 0.14, oakMat, w / 2 - 0.07, seatY, 0);
      }
      return g;
    }

    if (pType === 'bed') {
      const legH = 0.14;
      const frameH = 0.18;
      const matH = 0.2;
      addFourLegs(g, w, d, legH, 0.032, oakMat, 0.1);
      addShadowBox(g, w, frameH, d, oakMat, 0, legH + frameH / 2, 0);
      addShadowBox(g, w, h, 0.08, oakMat, 0, h / 2, -d / 2 + 0.04);
      addShadowBox(g, w - 0.1, matH, d - 0.16, creamMat, 0, legH + frameH + matH / 2, 0.04);
      addShadowBox(g, w - 0.06, matH * 0.55, (d - 0.2) * 0.62, fabricMat, 0, legH + frameH + matH + 0.02, d * 0.16);
      addShadowBox(g, (w - 0.34) / 2, 0.12, 0.34, stdMat(0xffffff, 0.9, 0.0), -w * 0.22, legH + frameH + matH + 0.06, -d / 2 + 0.3);
      addShadowBox(g, (w - 0.34) / 2, 0.12, 0.34, stdMat(0xffffff, 0.9, 0.0), w * 0.22, legH + frameH + matH + 0.06, -d / 2 + 0.3);
      return g;
    }

    if (pType === 'mattress') {
      addShadowBox(g, w, h, d, creamMat, 0, h / 2, 0);
      addShadowBox(g, w - 0.02, h * 0.22, d - 0.02, stdMat(primaryHex, 0.9, 0.0), 0, h * 0.12, 0);
      return g;
    }

    if (pType === 'nightstand') {
      const legH = 0.14;
      const bodyH = h - legH;
      addFourLegs(g, w, d, legH, 0.02, oakMat, 0.06);
      addShadowBox(g, w, bodyH, d, stdMat(primaryHex, 0.6, 0.03), 0, legH + bodyH / 2, 0);
      addShadowBox(g, w * 0.88, bodyH * 0.4, 0.015, oakMat, 0, legH + bodyH * 0.27, d / 2 + 0.008);
      addShadowBox(g, w * 0.88, bodyH * 0.4, 0.015, oakMat, 0, legH + bodyH * 0.73, d / 2 + 0.008);
      addShadowCyl(g, 0.012, 0.012, 0.02, 10, brassMat, 0, legH + bodyH * 0.27, d / 2 + 0.022);
      addShadowCyl(g, 0.012, 0.012, 0.02, 10, brassMat, 0, legH + bodyH * 0.73, d / 2 + 0.022);
      return g;
    }

    if (pType === 'tv_shelf') {
      const legH = 0.14;
      const bodyH = h - legH;
      addFourLegs(g, w, d, legH, 0.022, oakMat, 0.1);
      addShadowBox(g, w, bodyH, d, stdMat(primaryHex, 0.58, 0.03), 0, legH + bodyH / 2, 0);
      addShadowBox(g, w * 0.30, bodyH * 0.78, 0.016, oakMat, -w * 0.33, legH + bodyH / 2, d / 2 + 0.008);
      addShadowBox(g, w * 0.30, bodyH * 0.78, 0.016, oakMat, w * 0.33, legH + bodyH / 2, d / 2 + 0.008);
      addShadowBox(g, w * 0.28, bodyH * 0.32, 0.04, darkMetal, 0, legH + bodyH * 0.5, d / 2 - 0.01);
      return g;
    }

    if (pType === 'wardrobe') {
      const bodyMat = stdMat(primaryHex, 0.62, 0.03);
      const seamMat = stdMat(0x8e867c, 0.7, 0.05);
      addShadowBox(g, w, h, d, bodyMat, 0, h / 2, 0);
      const doors = 3;
      for (let i = 1; i < doors; i += 1) {
        addShadowBox(g, 0.008, h - 0.12, 0.012, seamMat, -w / 2 + (w / doors) * i, h / 2 + 0.02, d / 2 + 0.006);
      }
      for (let j = 0; j < doors; j += 1) {
        const hx = -w / 2 + (w / doors) * (j + 0.5) + (j === 0 ? w * 0.11 : -w * 0.11);
        addShadowBox(g, 0.014, 0.34, 0.022, brassMat, hx, h * 0.48, d / 2 + 0.014);
      }
      addShadowBox(g, w, 0.08, d - 0.04, darkMetal, 0, 0.04, -0.02);
      return g;
    }

    if (pType === 'vanity') {
      const topH = 0.08;
      const legH = h - topH;
      addFourLegs(g, w, d, legH, 0.02, oakMat, 0.07);
      addShadowBox(g, w, topH, d, stdMat(primaryHex, 0.56, 0.04), 0, h - topH / 2, 0);
      addShadowCyl(g, 0.23, 0.23, 0.025, 28, brassMat, 0, h + 0.26, -d / 2 + 0.06);
      const glass = new THREE.Mesh(track(new THREE.CylinderGeometry(0.21, 0.21, 0.03, 28)), stdMat(0xe5eaee, 0.08, 0.92));
      glass.rotation.x = Math.PI / 2;
      glass.position.set(0, h + 0.26, -d / 2 + 0.06);
      g.children[g.children.length - 1].rotation.x = Math.PI / 2;
      g.add(glass);
      // Stool
      addShadowCyl(g, 0.18, 0.18, 0.08, 20, fabricMat, 0, 0.4, d * 0.65);
      addShadowCyl(g, 0.02, 0.02, 0.36, 10, brassMat, -0.1, 0.18, d * 0.65);
      addShadowCyl(g, 0.02, 0.02, 0.36, 10, brassMat, 0.1, 0.18, d * 0.65);
      return g;
    }

    if (pType === 'kitchen_shelf') {
      [[-w / 2 + 0.02, -d / 2 + 0.02], [w / 2 - 0.02, -d / 2 + 0.02], [-w / 2 + 0.02, d / 2 - 0.02], [w / 2 - 0.02, d / 2 - 0.02]].forEach(function (pos) {
        addShadowBox(g, 0.03, h, 0.03, darkMetal, pos[0], h / 2, pos[1]);
      });
      for (let s = 0; s < 4; s += 1) {
        const sy = 0.16 + s * ((h - 0.24) / 3);
        addShadowBox(g, w, 0.03, d, oakMat, 0, sy, 0);
      }
      addShadowCyl(g, 0.06, 0.07, 0.18, 14, creamMat, -w * 0.22, 0.16 + (h - 0.24) / 3 + 0.105, 0);
      addShadowCyl(g, 0.08, 0.06, 0.14, 14, stdMat(0xb67b5b, 0.55, 0.0), w * 0.18, 0.16 + 2 * ((h - 0.24) / 3) + 0.085, 0);
      return g;
    }

    if (pType === 'wine_cabinet') {
      const glassMat = stdMat(0xdfe7e8, 0.22, 0.1, { transparent: true, opacity: 0.42 });
      const bodyMat = stdMat(0x6b4c35, 0.52, 0.04);
      addShadowBox(g, w, h * 0.42, d, bodyMat, 0, h * 0.21, 0);
      addShadowBox(g, w, h * 0.58, d * 0.92, bodyMat, 0, h * 0.71, -d * 0.04);
      addShadowBox(g, w - 0.08, h * 0.5, 0.02, glassMat, 0, h * 0.71, d / 2 - 0.02);
      for (let i = 0; i < 4; i += 1) {
        addShadowCyl(g, 0.035, 0.035, 0.28, 10, stdMat(0x284735, 0.22, 0.2), -w * 0.28 + i * (w * 0.18), h * 0.58, 0);
      }
      return g;
    }

    if (pType === 'lamp') {
      const baseR = Math.min(w, d) * 0.42;
      addShadowCyl(g, baseR, baseR, 0.045, 24, stdMat(0xdfd9ce, 0.45, 0.08), 0, 0.0225, 0);
      addShadowCyl(g, 0.014, 0.016, h - 0.34, 12, brassMat, 0, (h - 0.34) / 2 + 0.04, 0);
      const shadeMat = track(new THREE.MeshStandardMaterial({
        color: 0xf7f0e2,
        emissive: 0xffdf9e,
        emissiveIntensity: currentLightMode === 'night' ? 1.5 : 0.35,
        roughness: 0.9,
        side: THREE.DoubleSide,
      }));
      const shade = new THREE.Mesh(track(new THREE.CylinderGeometry(baseR * 0.95, baseR * 1.15, 0.34, 24, 1, true)), shadeMat);
      shade.position.set(0, h - 0.18, 0);
      g.add(shade);
      const bulb = new THREE.PointLight(0xffdfb0, currentLightMode === 'night' ? 2.6 : 0.35, 6.5);
      bulb.position.set(0, h - 0.2, 0);
      bulb.userData.isLampLight = true;
      g.add(bulb);
      lampLights.push({ light: bulb, shadeMat });
      return g;
    }

    if (pType === 'plant') {
      const potR = Math.min(w, d) * 0.32;
      addShadowCyl(g, potR, potR * 0.78, 0.34, 20, stdMat(0xdfd6c9, 0.65, 0.02), 0, 0.17, 0);
      addShadowCyl(g, potR * 0.88, potR * 0.88, 0.03, 18, stdMat(0x4b3a2c, 0.95, 0.0), 0, 0.33, 0);
      addShadowCyl(g, 0.018, 0.028, h * 0.56, 8, stdMat(0x6e5438, 0.85, 0.0), 0, 0.33 + h * 0.28, 0);
      const leafMat = stdMat(0x4d6b47, 0.62, 0.02, { side: THREE.DoubleSide });
      const leafGeo = track(new THREE.SphereGeometry(0.14, 10, 8));
      leafGeo.scale(1.15, 0.18, 1.55);
      for (let i = 0; i < 9; i += 1) {
        const ang = (i / 9) * Math.PI * 2;
        const ly = 0.55 + (i % 3) * (h * 0.19);
        const rad = 0.09 + (i % 2) * 0.11;
        const leaf = new THREE.Mesh(leafGeo, leafMat);
        leaf.position.set(Math.cos(ang) * rad, Math.min(h - 0.06, ly), Math.sin(ang) * rad);
        leaf.rotation.set(-0.35 + (i % 3) * 0.18, -ang, 0.12);
        leaf.castShadow = true;
        g.add(leaf);
      }
      return g;
    }

    if (pType === 'mirror') {
      const frameMat = stdMat(0xbca06a, 0.3, 0.78);
      const mirrorMat = stdMat(0xdde3e8, 0.06, 0.94);
      const rectH = h - w / 2;
      addShadowBox(g, w, rectH, 0.035, frameMat, 0, rectH / 2, 0);
      addShadowBox(g, w - 0.045, rectH - 0.045, 0.04, mirrorMat, 0, rectH / 2, 0.004);
      const arch = new THREE.Mesh(track(new THREE.CylinderGeometry(w / 2, w / 2, 0.035, 24, 1, false, Math.PI / 2, Math.PI)), frameMat);
      arch.rotation.set(Math.PI / 2, 0, 0);
      arch.position.set(0, rectH, 0);
      g.add(arch);
      const archGlass = new THREE.Mesh(track(new THREE.CylinderGeometry(w / 2 - 0.022, w / 2 - 0.022, 0.04, 24, 1, false, Math.PI / 2, Math.PI)), mirrorMat);
      archGlass.rotation.set(Math.PI / 2, 0, 0);
      archGlass.position.set(0, rectH, 0.004);
      g.add(archGlass);
      return g;
    }

    // Fallback generic structured piece
    addShadowBox(g, w, h, d, fabricMat, 0, h / 2, 0);
    return g;
  }

  function applyLightMode(mode) {
    currentLightMode = mode;
    if (!scene || !ambientLight || !keyLight || !hemiLight) return;
    const spec = ROOM_SPECS[lastRoomDims.preset] || ROOM_SPECS.LIVING_ROOM;
    if (mode === 'sunset') {
      scene.background = new THREE.Color(0xdfd0be);
      ambientLight.intensity = 0.42;
      hemiLight.intensity = 0.48;
      keyLight.color.setHex(0xffc994);
      keyLight.intensity = 1.65;
      keyLight.position.set(-4.6, 3.2, 3.0);
      if (fillLight) fillLight.intensity = 0.28;
      if (windowPaneMat) windowPaneMat.emissiveIntensity = 0.65;
      lampLights.forEach(function (l) { l.light.intensity = 1.25; l.shadeMat.emissiveIntensity = 0.9; });
    } else if (mode === 'night') {
      scene.background = new THREE.Color(0x2a2d33);
      ambientLight.intensity = 0.2;
      hemiLight.intensity = 0.22;
      keyLight.color.setHex(0xb7c6e0);
      keyLight.intensity = 0.45;
      keyLight.position.set(-3.5, 4.2, 2.2);
      if (fillLight) fillLight.intensity = 0.14;
      if (windowPaneMat) windowPaneMat.emissiveIntensity = 0.05;
      lampLights.forEach(function (l) { l.light.intensity = 2.8; l.shadeMat.emissiveIntensity = 1.6; });
    } else {
      scene.background = new THREE.Color(spec.bgHex);
      ambientLight.intensity = 0.56;
      hemiLight.intensity = 0.62;
      keyLight.color.setHex(0xfff8ee);
      keyLight.intensity = 1.4;
      keyLight.position.set(-3.8, 5.2, 4.0);
      if (fillLight) fillLight.intensity = 0.4;
      if (windowPaneMat) windowPaneMat.emissiveIntensity = 0.42;
      lampLights.forEach(function (l) { l.light.intensity = 0.35; l.shadeMat.emissiveIntensity = 0.32; });
    }
    document.querySelectorAll('[data-3d-light]').forEach(function (b) {
      const active = b.getAttribute('data-3d-light') === mode;
      b.classList.toggle('is-active', active);
    });
  }

  function applyCameraPreset(preset) {
    currentCamMode = preset;
    if (!camera || !controls) return;
    const { widthM, depthM, wallH } = lastRoomDims;
    const span = Math.max(widthM, depthM);
    if (preset === 'top') {
      camera.position.set(0, span * 1.42, 0.25);
      controls.target.set(0, 0, 0);
    } else if (preset === 'eye') {
      camera.position.set(widthM * 0.26, 1.55, depthM * 0.72);
      controls.target.set(-0.2, 0.9, -depthM * 0.25);
    } else if (preset === 'front') {
      camera.position.set(0, wallH * 0.58, depthM * 1.25);
      controls.target.set(0, wallH * 0.36, -depthM * 0.15);
    } else {
      camera.position.set(widthM * 0.88, wallH * 0.98, depthM * 1.15);
      controls.target.set(0, 0.65, -0.15);
    }
    controls.update();
    document.querySelectorAll('[data-3d-cam]').forEach(function (b) {
      const active = b.getAttribute('data-3d-cam') === preset;
      b.classList.toggle('is-active', active);
    });
  }

  function updateSelectedHud() {
    if (!selectedCard) return;
    selectedCard.textContent = '';
    const item = selectedUid ? currentItemsByUid.get(selectedUid) : null;
    if (!item) {
      const hint = document.createElement('span');
      hint.textContent = 'Kéo đồ để trượt sàn (Tivi/Cửa sổ kéo lên/xuống trên tường) · Kéo chỗ trống xoay 360° · Click món đồ để nâng/hạ, xoay hoặc xuất .glb.';
      selectedCard.appendChild(hint);
      return;
    }
    const info = document.createElement('div');
    info.className = 'studio-3d-selected-info';
    const strong = document.createElement('strong');
    strong.textContent = item.label;
    const curElevCm = Math.round(getItemElevationCm(item));
    const dims = document.createElement('span');
    dims.className = 'badge badge-sage mono';
    dims.textContent =
      item.widthCm + '×' + item.depthCm + '×' + item.heightCm + ' cm · ' + Math.round(item.rotationDeg || 0) + '°' +
      (curElevCm > 0 ? ' · cao ' + curElevCm + 'cm' : '');
    info.appendChild(strong);
    info.appendChild(dims);
    if (item.material) {
      const matSpan = document.createElement('span');
      matSpan.className = 'muted';
      matSpan.textContent = item.material;
      info.appendChild(matSpan);
    }
    selectedCard.appendChild(info);

    const actions = document.createElement('div');
    actions.className = 'studio-3d-group';

    const rotateBy = function (deltaDeg) {
      const obj = furnitureGroup && furnitureGroup.children.find(function (c) { return c.userData.uid === item.uid; });
      if (!obj) return;
      let nextDeg = ((Number(item.rotationDeg || 0) + deltaDeg) % 360 + 360) % 360;
      nextDeg = Math.round(nextDeg);
      item.rotationDeg = nextDeg;
      obj.rotation.y = (-nextDeg * Math.PI) / 180;
      if (window.HdsStudioBridge && typeof window.HdsStudioBridge.updateItemTransform === 'function') {
        window.HdsStudioBridge.updateItemTransform(item.uid, { rotationDeg: nextDeg });
      }
      runCollisionAndSelectionHelpers();
      updateSelectedHud();
    };

    const rotL = document.createElement('button');
    rotL.type = 'button';
    rotL.className = 'btn btn-secondary btn-xs';
    rotL.textContent = 'Xoay -15°';
    rotL.addEventListener('click', function () { rotateBy(-15); });

    const rotR = document.createElement('button');
    rotR.type = 'button';
    rotR.className = 'btn btn-secondary btn-xs';
    rotR.textContent = 'Xoay +15°';
    rotR.addEventListener('click', function () { rotateBy(15); });

    const isItemRug = item.productType === 'rug' || (!item.isPreset && Number(item.heightCm) <= 6);
    const elevateBy = function (deltaCm) {
      const obj = furnitureGroup && furnitureGroup.children.find(function (c) { return c.userData.uid === item.uid; });
      if (!obj || isItemRug) return;
      const maxElev = getItemMaxElevationCm(item);
      const nextElev = Math.max(0, Math.min(maxElev, Math.round(getItemElevationCm(item) + deltaCm)));
      elevationCmByUid.set(item.uid, nextElev);
      obj.position.y = (Number(obj.userData.baseOffsetY) || 0) + nextElev / 100;
      runCollisionAndSelectionHelpers();
      updateSelectedHud();
    };

    const elevDown = document.createElement('button');
    elevDown.type = 'button';
    elevDown.className = 'btn btn-secondary btn-xs';
    elevDown.textContent = 'Hạ -10cm';
    elevDown.disabled = isItemRug;
    elevDown.addEventListener('click', function () { elevateBy(-10); });

    const elevUp = document.createElement('button');
    elevUp.type = 'button';
    elevUp.className = 'btn btn-secondary btn-xs';
    elevUp.textContent = 'Nâng +10cm';
    elevUp.disabled = isItemRug;
    elevUp.addEventListener('click', function () { elevateBy(10); });

    const exportOne = document.createElement('button');
    exportOne.type = 'button';
    exportOne.className = 'btn btn-secondary btn-xs';
    exportOne.textContent = 'Xuất .glb món này';
    exportOne.addEventListener('click', function () {
      const obj = furnitureGroup && furnitureGroup.children.find(function (c) { return c.userData.uid === item.uid; });
      if (obj) exportObjectToGlb(obj, 'homedecor-' + (item.productId || 'item') + '-3d.glb');
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-danger btn-xs';
    delBtn.textContent = 'Xóa';
    delBtn.addEventListener('click', function () {
      if (window.HdsStudioBridge && typeof window.HdsStudioBridge.removeByUid === 'function') {
        window.HdsStudioBridge.removeByUid(item.uid);
        selectedUid = null;
        rebuildSceneFromBridge();
      }
    });

    actions.appendChild(rotL);
    actions.appendChild(rotR);
    if (!isItemRug) {
      actions.appendChild(elevDown);
      actions.appendChild(elevUp);
    }
    actions.appendChild(exportOne);
    actions.appendChild(delBtn);
    selectedCard.appendChild(actions);
  }

  function runCollisionAndSelectionHelpers() {
    clearGroup(helperGroup);
    const { widthM, depthM } = lastRoomDims;
    const halfW = widthM / 2;
    const halfD = depthM / 2;
    const solids = [];
    let overflowCount = 0;

    furnitureGroup.children.forEach(function (obj) {
      obj.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(obj);
      const uid = obj.userData.uid;
      if (!obj.userData.isRug && !obj.userData.isPreset) {
        const overflow =
          box.min.x < -halfW - 0.05 ||
          box.max.x > halfW + 0.05 ||
          box.min.z < -halfD - 0.05 ||
          box.max.z > halfD + 0.05;
        if (overflow) {
          overflowCount += 1;
          helperGroup.add(new THREE.Box3Helper(box, 0xa23b2a));
        }
        solids.push({ uid, box });
      }
      if (selectedUid && uid === selectedUid) {
        helperGroup.add(new THREE.Box3Helper(box, 0x1e6046));
      }
    });

    let collidePairs = 0;
    const collidingUids = new Set();
    for (let i = 0; i < solids.length; i += 1) {
      for (let j = i + 1; j < solids.length; j += 1) {
        const a = solids[i].box;
        const b = solids[j].box;
        if (!a.intersectsBox(b)) continue;
        const inter = a.clone().intersect(b);
        const isize = new THREE.Vector3();
        inter.getSize(isize);
        const vol = isize.x * isize.y * isize.z;
        const sa = new THREE.Vector3();
        const sb = new THREE.Vector3();
        a.getSize(sa);
        b.getSize(sb);
        const minVol = Math.min(sa.x * sa.y * sa.z, sb.x * sb.y * sb.z);
        if (minVol > 0 && vol / minVol > 0.14) {
          collidePairs += 1;
          collidingUids.add(solids[i].uid);
          collidingUids.add(solids[j].uid);
        }
      }
    }
    solids.forEach(function (s) {
      if (collidingUids.has(s.uid)) {
        helperGroup.add(new THREE.Box3Helper(s.box, 0xb84a2a));
      }
    });

    if (fitBadge3d) {
      if (furnitureGroup.children.length === 0) {
        fitBadge3d.className = 'badge badge-sage nowrap';
        fitBadge3d.textContent = '3D: Phòng trống';
      } else if (overflowCount > 0) {
        fitBadge3d.className = 'badge badge-amber nowrap';
        fitBadge3d.textContent = 'Vượt biên phòng (' + overflowCount + ')';
      } else if (collidePairs > 0) {
        fitBadge3d.className = 'badge badge-amber nowrap';
        fitBadge3d.textContent = 'Va chạm 3D (' + collidePairs + ' cặp)';
      } else {
        fitBadge3d.className = 'badge badge-sage nowrap';
        fitBadge3d.textContent = 'Bố cục 3D: Hợp lệ';
      }
    }
  }

  function rebuildSceneFromBridge() {
    if (!initialized || !window.HdsStudioBridge) return;
    const snap = window.HdsStudioBridge.getSnapshot();
    const spec = ROOM_SPECS[snap.roomPresetId] || ROOM_SPECS.LIVING_ROOM;
    const widthM = Math.max(1.8, Math.min(12, Number(snap.roomWidthCm) / 100 || 4.2));
    const maxItemDepthM = snap.items.reduce(function (acc, it) {
      return Math.max(acc, (Number(it.depthCm) || 0) / 100);
    }, 0);
    const depthM = Math.max(spec.depthM, maxItemDepthM + 1.1);

    lastRoomDims = { widthM, depthM, wallH: spec.wallH, preset: snap.roomPresetId };
    currentItemsByUid = new Map(snap.items.map(function (it) { return [it.uid, it]; }));
    if (snap.activeUid && !selectedUid) selectedUid = snap.activeUid;
    if (selectedUid && !currentItemsByUid.has(selectedUid)) selectedUid = null;

    clearGroup(roomGroup);
    clearGroup(furnitureGroup);
    clearGroup(helperGroup);
    lampLights = [];
    clearTracked();

    buildArchitecturalRoom(spec, widthM, depthM);

    const floorItems = snap.items.slice().sort(function (a, b) {
      const ar = a.productType === 'rug' || (!a.isPreset && a.heightCm <= 6) ? 0 : 1;
      const br = b.productType === 'rug' || (!b.isPreset && b.heightCm <= 6) ? 0 : 1;
      return ar - br;
    });

    floorItems.forEach(function (item) {
      const meshGroup = buildFurnitureMesh(item);
      const isRug = Boolean(meshGroup.userData.isRug);
      const wallMounted = isWallMountedItem(item);
      const isWallItem = wallMounted || item.productType === 'mirror' || (item.isPreset && String(item.presetObjectCode || '').toUpperCase().includes('DOOR'));
      meshGroup.userData.wallMounted = wallMounted;
      const posX = (item.xRatio - 0.5) * (widthM - 0.35);
      // Map 2.5D yRatio cleanly into room depth (keeping wall items close to back wall)
      const normZ = Math.max(0, Math.min(1, (item.yRatio - 0.25) / 0.65));
      const posZ = wallMounted
        ? -depthM / 2 + 0.05
        : isWallItem
          ? -depthM / 2 + 0.14
          : -depthM / 2 + 0.55 + normZ * (depthM - 1.1);

      meshGroup.rotation.y = (-Number(item.rotationDeg || 0) * Math.PI) / 180;
      meshGroup.position.set(posX, 0, posZ);
      meshGroup.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(meshGroup);
      const baseOffsetY = isRug ? 0.002 - box.min.y : -box.min.y;
      meshGroup.userData.baseOffsetY = baseOffsetY;
      const elevCm = isRug ? 0 : Math.min(getItemMaxElevationCm(item), getItemElevationCm(item));
      meshGroup.position.y = baseOffsetY + elevCm / 100;
      furnitureGroup.add(meshGroup);
    });

    applyLightMode(currentLightMode);
    runCollisionAndSelectionHelpers();
    updateSelectedHud();

    if (roomMetaEl) {
      roomMetaEl.textContent =
        spec.name + ' · ' + widthM.toFixed(2) + 'm × ' + depthM.toFixed(2) + 'm × ' + spec.wallH.toFixed(2) + 'm · ' + snap.items.length + ' vật thể';
    }
  }

  function exportObjectToGlb(targetObject, filename) {
    if (!targetObject) {
      notifyToast('Chưa có vật thể 3D để xuất.', 'error');
      return;
    }
    const exporter = new GLTFExporter();
    exporter
      .parseAsync(targetObject, { binary: true })
      .then(function (result) {
        const blob = new Blob([result], { type: 'model/gltf-binary' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename || 'homedecor-room-3d.glb';
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
        notifyToast('Đã xuất tệp ' + (filename || 'homedecor-room-3d.glb') + ' chuẩn glTF 2.0 (tỷ lệ thật 1:1).', 'success');
      })
      .catch(function () {
        notifyToast('Không thể xuất tệp .glb trên trình duyệt hiện tại.', 'error');
      });
  }

  function handleResize() {
    if (!initialized || !host3d || !renderer || !camera) return;
    const w = Math.max(240, host3d.clientWidth || 840);
    const h = Math.max(240, host3d.clientHeight || 500);
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }

  function initThreeOnce() {
    if (initialized || !host3d) return webglAvailable;
    try {
      const testCanvas = document.createElement('canvas');
      const gl = testCanvas.getContext('webgl2') || testCanvas.getContext('webgl');
      if (!gl) throw new Error('WEBGL_UNAVAILABLE');

      renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = THREE.PCFShadowMap;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.06;
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      host3d.appendChild(renderer.domElement);

      scene = new THREE.Scene();
      scene.background = new THREE.Color(0xece6dc);

      camera = new THREE.PerspectiveCamera(42, 840 / 500, 0.05, 60);
      controls = new OrbitControls(camera, renderer.domElement);
      controls.enableDamping = true;
      controls.dampingFactor = 0.07;
      controls.maxPolarAngle = Math.PI / 2 - 0.03;
      controls.minDistance = 1.2;
      controls.maxDistance = 16;

      ambientLight = new THREE.AmbientLight(0xffffff, 0.56);
      hemiLight = new THREE.HemisphereLight(0xfffaf2, 0xb8a890, 0.62);
      keyLight = new THREE.DirectionalLight(0xfff8ee, 1.4);
      keyLight.position.set(-3.8, 5.2, 4.0);
      keyLight.castShadow = true;
      keyLight.shadow.mapSize.set(1024, 1024);
      keyLight.shadow.camera.near = 0.5;
      keyLight.shadow.camera.far = 20;
      keyLight.shadow.camera.left = -5.5;
      keyLight.shadow.camera.right = 5.5;
      keyLight.shadow.camera.top = 5.5;
      keyLight.shadow.camera.bottom = -5.5;
      fillLight = new THREE.DirectionalLight(0xdce8f2, 0.4);
      fillLight.position.set(4.5, 3.0, 2.5);
      scene.add(ambientLight, hemiLight, keyLight, fillLight);

      roomGroup = new THREE.Group();
      furnitureGroup = new THREE.Group();
      helperGroup = new THREE.Group();
      scene.add(roomGroup, furnitureGroup, helperGroup);

      // Direct 3D dragging: wall-mounted items (TV_55, WINDOW) slide X/Y vertically on the back wall; floor items slide X/Z on floor
      const raycaster = new THREE.Raycaster();
      const pointer = new THREE.Vector2();
      const floorPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
      const wallPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 1.9);
      const dragHitPoint = new THREE.Vector3();
      const dragOffset = new THREE.Vector3();
      let draggingNode = null;
      let dragMoved = false;

      const updatePointerNdc = function (ev) {
        const rect = renderer.domElement.getBoundingClientRect();
        pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
        pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
      };

      const pickFurnitureRoot = function (ev) {
        updatePointerNdc(ev);
        raycaster.setFromCamera(pointer, camera);
        const hits = raycaster.intersectObjects(furnitureGroup.children, true);
        if (hits.length === 0) return null;
        let rugCandidate = null;
        for (let i = 0; i < hits.length; i += 1) {
          let node = hits[i].object;
          while (node && node.parent !== furnitureGroup) node = node.parent;
          if (!node || !node.userData || !node.userData.uid) continue;
          if (!node.userData.isRug) return node;
          if (!rugCandidate) rugCandidate = node;
        }
        return rugCandidate;
      };

      const syncMeshPositionTo2D = function (node) {
        const item = node && node.userData ? currentItemsByUid.get(node.userData.uid) : null;
        if (!item || !window.HdsStudioBridge || typeof window.HdsStudioBridge.updateItemTransform !== 'function') return;
        const { widthM, depthM, wallH } = lastRoomDims;
        const xRatio = Math.max(0.03, Math.min(0.95, node.position.x / Math.max(0.5, widthM - 0.35) + 0.5));
        let yRatio;
        if (node.userData.wallMounted) {
          const elevCm = getItemElevationCm(item);
          yRatio = Math.max(0.08, Math.min(0.46, 0.44 - (elevCm / Math.max(100, wallH * 100)) * 0.34));
        } else {
          const normZ = (node.position.z - (-depthM / 2 + 0.55)) / Math.max(0.5, depthM - 1.1);
          yRatio = Math.max(0.03, Math.min(0.95, normZ * 0.65 + 0.25));
        }
        item.xRatio = Number(xRatio.toFixed(4));
        item.yRatio = Number(yRatio.toFixed(4));
        window.HdsStudioBridge.updateItemTransform(item.uid, { xRatio: item.xRatio, yRatio: item.yRatio });
      };

      renderer.domElement.addEventListener('pointerdown', function on3dPointerDown(ev) {
        if (ev.button !== 0) return;
        const hitNode = pickFurnitureRoot(ev);
        if (!hitNode) {
          if (selectedUid !== null) {
            selectedUid = null;
            runCollisionAndSelectionHelpers();
            updateSelectedHud();
          }
          return;
        }
        // Select and start direct drag — prevent OrbitControls from stealing this pointer gesture
        ev.stopPropagation();
        selectedUid = hitNode.userData.uid;
        draggingNode = hitNode;
        isDraggingItem = true;
        dragMoved = false;
        controls.enabled = false;
        host3d.classList.add('is-dragging-item');
        updatePointerNdc(ev);
        raycaster.setFromCamera(pointer, camera);
        if (hitNode.userData.wallMounted) {
          wallPlane.set(new THREE.Vector3(0, 0, 1), lastRoomDims.depthM / 2 - 0.05);
          if (raycaster.ray.intersectPlane(wallPlane, dragHitPoint)) {
            dragOffset.set(hitNode.position.x - dragHitPoint.x, hitNode.position.y - dragHitPoint.y, 0);
          } else {
            dragOffset.set(0, 0, 0);
          }
        } else if (raycaster.ray.intersectPlane(floorPlane, dragHitPoint)) {
          dragOffset.set(hitNode.position.x - dragHitPoint.x, 0, hitNode.position.z - dragHitPoint.z);
        } else {
          dragOffset.set(0, 0, 0);
        }
        if (window.HdsStudioBridge && typeof window.HdsStudioBridge.selectByUid === 'function') {
          window.HdsStudioBridge.selectByUid(selectedUid, { from3d: true });
        }
        runCollisionAndSelectionHelpers();
        updateSelectedHud();
      }, true);

      window.addEventListener('pointermove', function on3dPointerMove(ev) {
        if (!is3dActive || !initialized) return;
        if (!draggingNode) {
          const hovered = pickFurnitureRoot(ev);
          host3d.classList.toggle('is-hovering-item', Boolean(hovered));
          return;
        }
        updatePointerNdc(ev);
        raycaster.setFromCamera(pointer, camera);
        const { widthM, depthM } = lastRoomDims;
        if (draggingNode.userData.wallMounted) {
          wallPlane.set(new THREE.Vector3(0, 0, 1), depthM / 2 - 0.05);
          if (!raycaster.ray.intersectPlane(wallPlane, dragHitPoint)) return;
          const item = currentItemsByUid.get(draggingNode.userData.uid);
          const baseOffsetY = Number(draggingNode.userData.baseOffsetY) || 0;
          const maxElevCm = getItemMaxElevationCm(item);
          const nextX = Math.max(-widthM / 2 + 0.12, Math.min(widthM / 2 - 0.12, dragHitPoint.x + dragOffset.x));
          const rawElevCm = (dragHitPoint.y + dragOffset.y - baseOffsetY) * 100;
          const nextElevCm = Math.max(0, Math.min(maxElevCm, Math.round(rawElevCm)));
          const nextY = baseOffsetY + nextElevCm / 100;
          if (Math.hypot(nextX - draggingNode.position.x, nextY - draggingNode.position.y) > 0.005) {
            dragMoved = true;
          }
          draggingNode.position.x = nextX;
          draggingNode.position.y = nextY;
          draggingNode.position.z = -depthM / 2 + 0.05;
          if (item) elevationCmByUid.set(item.uid, nextElevCm);
          runCollisionAndSelectionHelpers();
          return;
        }
        if (!raycaster.ray.intersectPlane(floorPlane, dragHitPoint)) return;
        const nextX = Math.max(-widthM / 2 + 0.12, Math.min(widthM / 2 - 0.12, dragHitPoint.x + dragOffset.x));
        const nextZ = Math.max(-depthM / 2 + 0.12, Math.min(depthM / 2 - 0.12, dragHitPoint.z + dragOffset.z));
        if (Math.hypot(nextX - draggingNode.position.x, nextZ - draggingNode.position.z) > 0.005) {
          dragMoved = true;
        }
        draggingNode.position.x = nextX;
        draggingNode.position.z = nextZ;
        runCollisionAndSelectionHelpers();
      });

      const finish3dDrag = function on3dPointerUp() {
        if (!draggingNode) return;
        const movedNode = draggingNode;
        const didMove = dragMoved;
        draggingNode = null;
        isDraggingItem = false;
        dragMoved = false;
        controls.enabled = true;
        host3d.classList.remove('is-dragging-item');
        if (didMove) {
          syncMeshPositionTo2D(movedNode);
        }
        runCollisionAndSelectionHelpers();
        updateSelectedHud();
      };
      window.addEventListener('pointerup', finish3dDrag);
      window.addEventListener('pointercancel', finish3dDrag);

      window.addEventListener('resize', handleResize);
      initialized = true;
      webglAvailable = true;
      handleResize();
      rebuildSceneFromBridge();
      applyCameraPreset('iso');

      const animate = function () {
        rafId = window.requestAnimationFrame(animate);
        if (!is3dActive) return;
        controls.update();
        renderer.render(scene, camera);
      };
      animate();
      return true;
    } catch (_) {
      webglAvailable = false;
      if (fallbackEl) fallbackEl.classList.remove('hidden');
      return false;
    }
  }

  function setStudioMode(mode) {
    const go3d = mode === '3d';
    is3dActive = go3d;
    if (mode2dBtn) {
      mode2dBtn.classList.toggle('is-active', !go3d);
      mode2dBtn.setAttribute('aria-selected', go3d ? 'false' : 'true');
    }
    if (mode3dBtn) {
      mode3dBtn.classList.toggle('is-active', go3d);
      mode3dBtn.setAttribute('aria-selected', go3d ? 'true' : 'false');
    }
    if (panel2d) panel2d.classList.toggle('hidden', go3d);
    if (panel3d) panel3d.classList.toggle('hidden', !go3d);
    if (go3d) {
      if (initThreeOnce()) {
        handleResize();
        rebuildSceneFromBridge();
      }
    }
  }

  if (mode2dBtn) mode2dBtn.addEventListener('click', function () { setStudioMode('2d'); });
  if (mode3dBtn) mode3dBtn.addEventListener('click', function () { setStudioMode('3d'); });

  document.querySelectorAll('[data-3d-cam]').forEach(function (btn) {
    btn.addEventListener('click', function () { applyCameraPreset(btn.getAttribute('data-3d-cam')); });
  });
  document.querySelectorAll('[data-3d-light]').forEach(function (btn) {
    btn.addEventListener('click', function () { applyLightMode(btn.getAttribute('data-3d-light')); });
  });

  if (exportPngBtn) {
    exportPngBtn.addEventListener('click', function () {
      if (!initialized || !renderer || !scene || !camera) return;
      renderer.render(scene, camera);
      try {
        const dataUrl = renderer.domElement.toDataURL('image/png');
        const a = document.createElement('a');
        a.href = dataUrl;
        a.download = 'homedecor-room-3d.png';
        document.body.appendChild(a);
        a.click();
        a.remove();
        notifyToast('Đã tải ảnh phối cảnh 3D (PNG).', 'success');
      } catch (_) {
        notifyToast('Không thể xuất ảnh PNG 3D.', 'error');
      }
    });
  }

  if (exportGlbBtn) {
    exportGlbBtn.addEventListener('click', function () {
      if (!initialized || !roomGroup || !furnitureGroup) return;
      const exportRoot = new THREE.Group();
      exportRoot.name = 'HomeDecor_Room_3D';
      exportRoot.add(roomGroup.clone(true));
      exportRoot.add(furnitureGroup.clone(true));
      // Strip PointLights so external AR/glTF viewers stay crisp and light
      const toRemove = [];
      exportRoot.traverse(function (n) {
        if (n.isLight || n.isLine) toRemove.push(n);
      });
      toRemove.forEach(function (n) { if (n.parent) n.parent.remove(n); });
      exportObjectToGlb(exportRoot, 'homedecor-room-3d.glb');
    });
  }

  window.addEventListener('hds:studio-change', function (ev) {
    if (ev && ev.detail && ev.detail.source === '3d') return;
    if (initialized && is3dActive && !isDraggingItem) {
      rebuildSceneFromBridge();
    }
  });

  window.addEventListener('beforeunload', function () {
    if (rafId) window.cancelAnimationFrame(rafId);
    clearTracked();
    if (renderer) renderer.dispose();
  });
}
