import * as THREE from './three.module.min.js';

// ============================================================================
// PROCEDURAL PBR MATERIAL & MICRO-SURFACE TEXTURE GENERATORS
// Eliminates CGI "plastic" by pairing bead-blasted micro-grain bump/roughness
// maps, anisotropic brushed titanium, CNC etched PCB traces, and soft shadows.
// ============================================================================

function createMicroGrainTextures(seed = 1, brushed = false) {
  const size = 512;
  const bumpCanvas = document.createElement('canvas');
  bumpCanvas.width = size;
  bumpCanvas.height = size;
  const bctx = bumpCanvas.getContext('2d');

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size;
  roughCanvas.height = size;
  const rctx = roughCanvas.getContext('2d');

  const bImg = bctx.createImageData(size, size);
  const rImg = rctx.createImageData(size, size);
  let s = seed * 9301 + 49297;
  const rand = () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };

  if (brushed) {
    // Anisotropic directional CNC brushed metal grain
    for (let y = 0; y < size; y++) {
      const rowStreak = (rand() - 0.5) * 44;
      for (let x = 0; x < size; x++) {
        const idx = (y * size + x) * 4;
        const fine = (rand() - 0.5) * 18;
        const bv = Math.max(0, Math.min(255, 128 + rowStreak + fine));
        const rv = Math.max(40, Math.min(220, 120 + rowStreak * 0.7 + fine * 0.6));
        bImg.data[idx] = bImg.data[idx + 1] = bImg.data[idx + 2] = bv;
        bImg.data[idx + 3] = 255;
        rImg.data[idx] = rImg.data[idx + 1] = rImg.data[idx + 2] = rv;
        rImg.data[idx + 3] = 255;
      }
    }
  } else {
    // Fine Apple-style bead-blasted anodized aluminum micro-texture
    for (let i = 0; i < size * size; i++) {
      const idx = i * 4;
      const n = (rand() - 0.5) * 52;
      const bv = Math.max(0, Math.min(255, 128 + n));
      const rv = Math.max(70, Math.min(235, 145 + n * 0.65));
      bImg.data[idx] = bImg.data[idx + 1] = bImg.data[idx + 2] = bv;
      bImg.data[idx + 3] = 255;
      rImg.data[idx] = rImg.data[idx + 1] = rImg.data[idx + 2] = rv;
      rImg.data[idx + 3] = 255;
    }
  }

  bctx.putImageData(bImg, 0, 0);
  rctx.putImageData(rImg, 0, 0);

  const bumpMap = new THREE.CanvasTexture(bumpCanvas);
  bumpMap.wrapS = bumpMap.wrapT = THREE.RepeatWrapping;
  bumpMap.repeat.set(3, 3);

  const roughnessMap = new THREE.CanvasTexture(roughCanvas);
  roughnessMap.wrapS = roughnessMap.wrapT = THREE.RepeatWrapping;
  roughnessMap.repeat.set(3, 3);

  return { bumpMap, roughnessMap };
}

function createHubSwitchboardTextures() {
  const w = 1024;
  const h = 640;
  const diffC = document.createElement('canvas');
  diffC.width = w;
  diffC.height = h;
  const ctx = diffC.getContext('2d');

  const bumpC = document.createElement('canvas');
  bumpC.width = w;
  bumpC.height = h;
  const bctx = bumpC.getContext('2d');

  // Matte obsidian-graphite ceramic PCB substrate
  ctx.fillStyle = '#151923';
  ctx.fillRect(0, 0, w, h);
  bctx.fillStyle = '#808080';
  bctx.fillRect(0, 0, w, h);

  // Subtle architectural micro-grid etchings
  ctx.strokeStyle = 'rgba(220, 232, 248, 0.05)';
  ctx.lineWidth = 1;
  for (let x = 32; x < w; x += 32) {
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
  }
  for (let y = 32; y < h; y += 32) {
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
  }

  // Precision milled outer perimeter hairline
  ctx.strokeStyle = 'rgba(203, 213, 225, 0.24)';
  ctx.lineWidth = 2;
  ctx.strokeRect(18, 18, w - 36, h - 36);

  // Precision gold-titanium busbar traces radiating from central OrbitSwitch hub
  const cx = w / 2;
  const cy = h / 2;
  const traces = [
    [[cx - 120, cy - 60], [cx - 240, cy - 60], [cx - 320, cy - 140], [72, cy - 140]],
    [[cx - 120, cy + 50], [cx - 230, cy + 50], [cx - 310, cy + 130], [72, cy + 130]],
    [[cx + 120, cy - 60], [cx + 250, cy - 60], [cx + 330, cy - 135], [w - 72, cy - 135]],
    [[cx + 120, cy + 50], [cx + 240, cy + 50], [cx + 320, cy + 125], [w - 72, cy + 125]],
    [[cx - 140, cy], [96, cy]],
    [[cx + 140, cy], [w - 96, cy]],
    [[cx, cy - 120], [cx, 54]],
    [[cx, cy + 120], [cx, h - 54]]
  ];

  for (const pts of traces) {
    // Etched copper-titanium trace
    ctx.beginPath();
    bctx.beginPath();
    pts.forEach(([x, y], i) => {
      if (i === 0) { ctx.moveTo(x, y); bctx.moveTo(x, y); }
      else { ctx.lineTo(x, y); bctx.lineTo(x, y); }
    });
    ctx.strokeStyle = 'rgba(200, 216, 240, 0.42)';
    ctx.lineWidth = 3.5;
    ctx.stroke();
    bctx.strokeStyle = '#d8d8d8';
    bctx.lineWidth = 4.5;
    bctx.stroke();

    // Terminal via pads
    const end = pts[pts.length - 1];
    ctx.fillStyle = 'rgba(244, 168, 102, 0.85)';
    ctx.beginPath(); ctx.arc(end[0], end[1], 6, 0, Math.PI * 2); ctx.fill();
  }

  // Leica-style engraved degree tick dial around center switch
  ctx.save();
  ctx.translate(cx, cy);
  for (let i = 0; i < 72; i++) {
    const ang = (i / 72) * Math.PI * 2;
    const major = i % 6 === 0;
    const r0 = major ? 124 : 133;
    const r1 = 150;
    ctx.strokeStyle = major ? 'rgba(241, 245, 249, 0.72)' : 'rgba(168, 184, 206, 0.32)';
    ctx.lineWidth = major ? 2.4 : 1.2;
    ctx.beginPath();
    ctx.moveTo(Math.cos(ang) * r0, Math.sin(ang) * r0);
    ctx.lineTo(Math.cos(ang) * r1, Math.sin(ang) * r1);
    ctx.stroke();
  }
  ctx.restore();

  // Subtle laser-etched corner nomenclature
  ctx.font = '600 17px "JetBrains Mono", monospace';
  ctx.fillStyle = 'rgba(196, 208, 226, 0.62)';
  ctx.fillText('ORBITSWITCH FABRIC · REV 0.7', 42, 48);
  ctx.fillText('PROTO: ORBITTERM-ROUTER/1.0', 42, h - 30);
  ctx.textAlign = 'right';
  ctx.fillText('13 MCP · ZERO-COPY WS', w - 42, h - 30);

  const map = new THREE.CanvasTexture(diffC);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;

  const bumpMap = new THREE.CanvasTexture(bumpC);
  bumpMap.anisotropy = 8;
  return { map, bumpMap };
}

function createTerminalScreenTexture() {
  const c = document.createElement('canvas');
  c.width = 1024;
  c.height = 640;
  const ctx = c.getContext('2d');

  ctx.fillStyle = '#07090e';
  ctx.fillRect(0, 0, 1024, 640);

  // Crisp subtle top bar
  ctx.fillStyle = '#0f131c';
  ctx.fillRect(0, 0, 1024, 52);
  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  ctx.fillRect(0, 52, 1024, 2);

  ['#525866', '#525866', '#525866'].forEach((col, i) => {
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.arc(30 + i * 22, 26, 6, 0, Math.PI * 2);
    ctx.fill();
  });

  ctx.font = '500 18px "JetBrains Mono", monospace';
  ctx.fillStyle = '#94a3b8';
  ctx.fillText('OrbitTerm · Rust Binary WS · 60 FPS', 112, 32);

  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  ctx.fillRect(512, 54, 2, 586);

  ctx.fillStyle = 'rgba(232, 131, 58, 0.14)';
  ctx.fillRect(24, 76, 464, 40);
  ctx.fillStyle = '#f5a972';
  ctx.font = '600 18px "JetBrains Mono", monospace';
  ctx.fillText('● claude-code   WAITING APPROVAL', 38, 102);

  const leftLines = [
    ['#34d399', '✓ agent_router_handler.py verified'],
    ['#34d399', '✓ 51/51 Jest · 7/7 E2E passing'],
    ['#8b95a8', '  20.85 MB/s · 58× fewer WS frames'],
    ['#f5a972', '▲ Permission Required:'],
    ['#e2e8f0', '  jlab deploy gpu01 --daemon'],
    ['#93c5fd', '  > 1. Approve once  [⌥⌘A]']
  ];
  ctx.font = '400 19px "JetBrains Mono", monospace';
  leftLines.forEach(([col, txt], i) => {
    ctx.fillStyle = col;
    ctx.fillText(txt, 30, 166 + i * 54);
  });

  ctx.fillStyle = 'rgba(52, 211, 153, 0.13)';
  ctx.fillRect(536, 76, 464, 40);
  ctx.fillStyle = '#6ee7b7';
  ctx.font = '600 18px "JetBrains Mono", monospace';
  ctx.fillText('◆ agy   STREAMING · DEC 2026', 550, 102);

  const rightLines = [
    ['#93c5fd', '▸ OrbitSwitch ready routes: 4'],
    ['#e2e8f0', '  agent://gpu01/1  [A100 READY]'],
    ['#e2e8f0', '  agent://local/1  [CLAUDE READY]'],
    ['#34d399', '  Zero-copy WS: /lab/api/pty-ws'],
    ['#f5a972', '  1 MiB ring synced across restart'],
    ['#8b95a8', '  GPU01 4.2/80G · 0 ms idle echo']
  ];
  ctx.font = '400 19px "JetBrains Mono", monospace';
  rightLines.forEach(([col, txt], i) => {
    ctx.fillStyle = col;
    ctx.fillText(txt, 544, 166 + i * 54);
  });

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

function createServerTopTextures(accentHex, modelLabel) {
  const size = 512;
  const diffC = document.createElement('canvas');
  diffC.width = size;
  diffC.height = size;
  const ctx = diffC.getContext('2d');

  const bumpC = document.createElement('canvas');
  bumpC.width = size;
  bumpC.height = size;
  const bctx = bumpC.getContext('2d');

  // Bead-blasted anodized space-titanium top plate
  ctx.fillStyle = '#29303d';
  ctx.fillRect(0, 0, size, size);
  bctx.fillStyle = '#808080';
  bctx.fillRect(0, 0, size, size);

  // Subtle horizontal CNC brushed streaks
  ctx.fillStyle = 'rgba(255,255,255,0.025)';
  for (let y = 0; y < size; y += 4) {
    ctx.fillRect(0, y, size, 1);
  }

  // Recessed machined top panel frame
  ctx.strokeStyle = 'rgba(226, 234, 245, 0.24)';
  ctx.lineWidth = 3;
  ctx.strokeRect(18, 18, size - 36, size - 36);

  // CNC precision circular micro-perforations (Mac Pro / DGX aesthetic)
  for (let y = 56; y < 336; y += 24) {
    for (let x = 44; x < size - 40; x += 24) {
      // Tiny bright machined counterbore rim
      ctx.fillStyle = 'rgba(203, 213, 225, 0.16)';
      ctx.beginPath(); ctx.arc(x, y, 5.8, 0, Math.PI * 2); ctx.fill();
      // Deep dark drilled vent cavity
      ctx.fillStyle = '#090b10';
      ctx.beginPath(); ctx.arc(x, y, 4.4, 0, Math.PI * 2); ctx.fill();
      bctx.fillStyle = '#181818';
      bctx.beginPath(); bctx.arc(x, y, 5.0, 0, Math.PI * 2); bctx.fill();
    }
  }

  // Crisp laser-etched metallic silkscreen engraving
  ctx.font = '600 24px "JetBrains Mono", monospace';
  ctx.fillStyle = 'rgba(226, 234, 245, 0.82)';
  ctx.fillText(modelLabel, 40, 412);

  // Hairline anodized accent inlay (replaces chunky plastic stripe)
  ctx.fillStyle = accentHex;
  ctx.fillRect(40, 444, 152, 6);
  ctx.fillStyle = 'rgba(226, 234, 245, 0.24)';
  ctx.fillRect(204, 446, size - 244, 3);

  const map = new THREE.CanvasTexture(diffC);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;
  const bumpMap = new THREE.CanvasTexture(bumpC);
  return { map, bumpMap };
}

function createFirewallLatticeTexture() {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 512;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, 512, 512);

  // Architectural frosted glass curtain with subtle crimson laser perimeter
  const grad = ctx.createLinearGradient(0, 0, 0, 512);
  grad.addColorStop(0, 'rgba(248, 113, 113, 0.36)');
  grad.addColorStop(0.5, 'rgba(248, 113, 113, 0.14)');
  grad.addColorStop(1, 'rgba(248, 113, 113, 0.36)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 512, 512);

  ctx.strokeStyle = 'rgba(255, 198, 198, 0.28)';
  ctx.lineWidth = 1.2;
  for (let y = 0; y < 512; y += 18) {
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(512, y); ctx.stroke();
  }
  for (let x = 0; x < 512; x += 64) {
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, 512); ctx.stroke();
  }

  // Crisp perimeter security border
  ctx.strokeStyle = 'rgba(252, 165, 165, 0.65)';
  ctx.lineWidth = 4;
  ctx.strokeRect(4, 4, 504, 504);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createFloorFadeAlphaTexture() {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d');
  const grad = ctx.createRadialGradient(128, 128, 16, 128, 128, 126);
  grad.addColorStop(0, '#ffffff');
  grad.addColorStop(0.55, '#b0b0b0');
  grad.addColorStop(0.85, '#262626');
  grad.addColorStop(1, '#000000');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 256);
  return new THREE.CanvasTexture(c);
}

function createGlowSpriteTexture(colorHex) {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext('2d');
  const col = new THREE.Color(colorHex);
  const r = Math.round(col.r * 255);
  const g = Math.round(col.g * 255);
  const b = Math.round(col.b * 255);
  const grad = ctx.createRadialGradient(64, 64, 2, 64, 64, 60);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.22, `rgba(${r},${g},${b},0.92)`);
  grad.addColorStop(0.55, `rgba(${r},${g},${b},0.28)`);
  grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createContactShadowTexture() {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d');
  const grad = ctx.createRadialGradient(128, 128, 12, 128, 128, 120);
  grad.addColorStop(0, 'rgba(0,0,0,0.82)');
  grad.addColorStop(0.55, 'rgba(0,0,0,0.34)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 256);
  return new THREE.CanvasTexture(c);
}

function createRoundedSlabGeometry(width, height, depth, radius = 0.2) {
  const shape = new THREE.Shape();
  const hw = width / 2;
  const hd = depth / 2;
  const r = Math.min(radius, hw * 0.42, hd * 0.42);
  shape.moveTo(-hw + r, -hd);
  shape.lineTo(hw - r, -hd);
  shape.quadraticCurveTo(hw, -hd, hw, -hd + r);
  shape.lineTo(hw, hd - r);
  shape.quadraticCurveTo(hw, hd, hw - r, hd);
  shape.lineTo(-hw + r, hd);
  shape.quadraticCurveTo(-hw, hd, -hw, hd - r);
  shape.lineTo(-hw, -hd + r);
  shape.quadraticCurveTo(-hw, -hd, -hw + r, -hd);

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: Math.max(0.04, height - 0.04),
    bevelEnabled: true,
    bevelSegments: 5,
    steps: 1,
    bevelSize: 0.025,
    bevelThickness: 0.02
  });
  geo.rotateX(-Math.PI / 2);
  geo.center();
  return geo;
}

function createStudioEnvironment(renderer) {
  // Architectural hardware studio light-dome (broad softbox panels + horizon bounce cards)
  // Gives bead-blasted titanium bevels and CNC fins a silky metallic sheen instead of black void
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0x131722);

  const panels = [
    // Overhead diffused studio softbox
    { pos: [0, 12, 2], size: [26, 7.5], color: 0xf4f8ff },
    // Front-left cool aluminum fill card (catches side chamfers & CNC fins!)
    { pos: [-11, 3.5, 9], size: [9, 7], color: 0xb8cce6 },
    // Front-right neutral studio bounce card
    { pos: [11, 4.0, 9], size: [8, 7], color: 0xd0ddf0 },
    // Warm copper rear-left rim strip
    { pos: [-12, 4, -8], size: [4.5, 11], color: 0xffc799 },
    // Crisp cool rear-right rim strip
    { pos: [12, 4, -8], size: [4.5, 11], color: 0x9ec5ff },
    // Horizon ambient band
    { pos: [0, 1.5, -13], size: [24, 3.5], color: 0x5c6e8a },
    { pos: [0, 1.5, 14], size: [22, 2.8], color: 0x6b7c96 }
  ];
  for (const p of panels) {
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(p.size[0], p.size[1]),
      new THREE.MeshBasicMaterial({ color: p.color, side: THREE.DoubleSide })
    );
    m.position.set(p.pos[0], p.pos[1], p.pos[2]);
    m.lookAt(0, 0, 0);
    envScene.add(m);
  }

  const envRT = pmrem.fromScene(envScene, 0.035);
  pmrem.dispose();
  return envRT.texture;
}

export function initOrbit3D({ canvas, wrap, pinsLayer, onInitError }) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance'
    });
  } catch (err) {
    if (onInitError) onInitError(err);
    return null;
  }

  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.24;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

  const scene = new THREE.Scene();
  scene.environment = createStudioEnvironment(renderer);
  scene.fog = new THREE.FogExp2(0x07090e, 0.022);

  const camera = new THREE.PerspectiveCamera(35, 16 / 9, 0.1, 100);

  // Balanced architectural studio key + gentle front fill + subtle warm/cool rim
  scene.add(new THREE.HemisphereLight(0xdbe7f8, 0x1e2430, 0.55));

  const keyLight = new THREE.DirectionalLight(0xf6f9ff, 2.15);
  keyLight.position.set(7, 15, 11);
  scene.add(keyLight);

  const frontFill = new THREE.DirectionalLight(0xcbd9ee, 0.72);
  frontFill.position.set(-6, 5, 12);
  scene.add(frontFill);

  const rimWarm = new THREE.DirectionalLight(0xffb47a, 0.65);
  rimWarm.position.set(-10, 6, -8);
  scene.add(rimWarm);

  const rimCool = new THREE.DirectionalLight(0x8bc0ff, 0.65);
  rimCool.position.set(10, 5, -9);
  scene.add(rimCool);

  // Subtle warm underglow strictly beneath Rust PTY Core
  const rustEmberLight = new THREE.PointLight(0xe8833a, 4.2, 5.5, 2.4);
  rustEmberLight.position.set(0, -1.75, 0.8);
  scene.add(rustEmberLight);

  // Shared micro-surface PBR textures
  const beadMetal = createMicroGrainTextures(7, false);
  const brushedMetal = createMicroGrainTextures(19, true);
  const shadowTex = createContactShadowTexture();
  const floorAlphaTex = createFloorFadeAlphaTexture();

  // =========================================================================
  // STUDIO FLOOR (Seamless Infinite Matte Basalt + Hairline Drafting Rings)
  // =========================================================================
  const floorGroup = new THREE.Group();
  floorGroup.position.y = -2.75;
  scene.add(floorGroup);

  const floorMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(42, 42),
    new THREE.MeshStandardMaterial({
      color: 0x0b0e14,
      metalness: 0.06,
      roughness: 0.96,
      alphaMap: floorAlphaTex,
      transparent: true,
      bumpMap: beadMetal.bumpMap,
      bumpScale: 0.004
    })
  );
  floorMesh.rotation.x = -Math.PI / 2;
  floorGroup.add(floorMesh);

  const gridHelper = new THREE.GridHelper(24, 28, 0x252c3b, 0x151923);
  gridHelper.material.transparent = true;
  gridHelper.material.opacity = 0.26;
  gridHelper.position.y = 0.01;
  floorGroup.add(gridHelper);

  [2.75, 5.95].forEach((rad, i) => {
    const rGeo = new THREE.RingGeometry(rad, rad + 0.022, 120);
    rGeo.rotateX(-Math.PI / 2);
    const ring = new THREE.Mesh(
      rGeo,
      new THREE.MeshBasicMaterial({
        color: i === 0 ? 0x64748b : 0xc8622a,
        transparent: true,
        opacity: i === 0 ? 0.24 : 0.30,
        side: THREE.DoubleSide
      })
    );
    ring.position.y = 0.018;
    floorGroup.add(ring);
  });

  function addContactShadow(x, z, sx, sz) {
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(sx, sz),
      new THREE.MeshBasicMaterial({ map: shadowTex, transparent: true, opacity: 0.75, depthWrite: false })
    );
    m.rotation.x = -Math.PI / 2;
    m.position.set(x, -2.72, z);
    scene.add(m);
  }

  // Helper: 4 precision stainless hex corner fasteners on machined hardware
  const boltGeo = new THREE.CylinderGeometry(0.045, 0.045, 0.04, 6);
  const boltMat = new THREE.MeshStandardMaterial({ color: 0xb0bac9, metalness: 0.95, roughness: 0.22 });
  function addCornerBolts(parent, hw, y, hd) {
    [[-hw, -hd], [hw, -hd], [-hw, hd], [hw, hd]].forEach(([bx, bz]) => {
      const bolt = new THREE.Mesh(boltGeo, boltMat);
      bolt.position.set(bx, y, bz);
      parent.add(bolt);
    });
  }

  // =========================================================================
  // 1. BOTTOM: CNC-MACHINED RUST PTY HEATSINK CORE (Zero Plastic!)
  // =========================================================================
  const rustGroup = new THREE.Group();
  rustGroup.position.set(0, -1.85, 0);
  scene.add(rustGroup);
  addContactShadow(0, 0, 5.4, 3.8);

  // Dark anodized space-titanium base plate
  const darkMetalMat = new THREE.MeshStandardMaterial({
    color: 0x2b3240,
    metalness: 0.86,
    roughness: 0.38,
    bumpMap: beadMetal.bumpMap,
    bumpScale: 0.014,
    roughnessMap: beadMetal.roughnessMap
  });
  const rustBase = new THREE.Mesh(createRoundedSlabGeometry(4.15, 0.28, 2.52, 0.2), darkMetalMat);
  rustBase.position.y = -0.09;
  rustGroup.add(rustBase);

  // Forged brushed rose-copper core block nested inside gunmetal base
  const copperMetalMat = new THREE.MeshStandardMaterial({
    color: 0xc87444,
    metalness: 0.90,
    roughness: 0.30,
    bumpMap: brushedMetal.bumpMap,
    bumpScale: 0.016,
    roughnessMap: brushedMetal.roughnessMap
  });
  const rustCopperTop = new THREE.Mesh(createRoundedSlabGeometry(3.84, 0.16, 2.26, 0.14), copperMetalMat);
  rustCopperTop.position.y = 0.08;
  rustGroup.add(rustCopperTop);

  // 16 physical CNC machined cooling heatsink fins protruding along front & back edges
  const finMat = new THREE.MeshStandardMaterial({
    color: 0x454e5e,
    metalness: 0.92,
    roughness: 0.28,
    bumpMap: brushedMetal.bumpMap,
    bumpScale: 0.008
  });
  const finGeo = new THREE.BoxGeometry(0.055, 0.24, 2.66);
  for (let i = 0; i < 16; i++) {
    const fx = -1.72 + (i / 15) * 3.44;
    const fin = new THREE.Mesh(finGeo, finMat);
    fin.position.set(fx, -0.04, 0);
    rustGroup.add(fin);
  }
  addCornerBolts(rustGroup, 1.86, 0.17, 1.06);

  // Razor-thin recessed copper ember status slit on front edge
  const rustSlit = new THREE.Mesh(
    new THREE.BoxGeometry(2.6, 0.026, 0.03),
    new THREE.MeshBasicMaterial({ color: 0xffb375 })
  );
  rustSlit.position.set(0, -0.10, 1.34);
  rustGroup.add(rustSlit);

  // 3 Machined Titanium Sockets + Watchmaker Gimbal Optical Prisms (claude, agy, codex)
  const agentCores = [];
  const coreSpecs = [
    { x: -1.15, color: 0x34d399, dark: 0x0a3d2b },
    { x: 0, color: 0x7dd3fc, dark: 0x0e3352 },
    { x: 1.15, color: 0xfbbf24, dark: 0x4a3109 }
  ];
  const socketRingMat = new THREE.MeshStandardMaterial({
    color: 0xb5bfce,
    metalness: 0.95,
    roughness: 0.22
  });
  const gimbalMat = new THREE.MeshStandardMaterial({
    color: 0x8f9bad,
    metalness: 0.94,
    roughness: 0.24
  });
  for (const spec of coreSpecs) {
    // Recessed CNC socket collar + stepped inner bezel
    const collar = new THREE.Mesh(new THREE.TorusGeometry(0.32, 0.044, 16, 48), socketRingMat);
    collar.rotation.x = Math.PI / 2;
    collar.position.set(spec.x, 0.21, 0.18);
    rustGroup.add(collar);

    // Precision watchmaker gimbal stator ring framing the optical prism
    const stator = new THREE.Mesh(new THREE.TorusGeometry(0.29, 0.017, 12, 48), gimbalMat);
    stator.position.set(spec.x, 0.60, 0.18);
    rustGroup.add(stator);

    // Outer razor-faceted cut-glass crystal shell (catches crisp studio reflections)
    const coreGroup = new THREE.Group();
    coreGroup.position.set(spec.x, 0.60, 0.18);
    const outerCrystal = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.19, 0),
      new THREE.MeshPhysicalMaterial({
        color: spec.dark,
        emissive: spec.color,
        emissiveIntensity: 0.35,
        metalness: 0.25,
        roughness: 0.06,
        clearcoat: 1.0,
        clearcoatRoughness: 0.05,
        transparent: true,
        opacity: 0.82,
        flatShading: true
      })
    );
    coreGroup.add(outerCrystal);

    // Inner incandescent optical filament spark
    const innerSpark = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.085, 0),
      new THREE.MeshBasicMaterial({ color: spec.color })
    );
    coreGroup.add(innerSpark);

    rustGroup.add(coreGroup);
    agentCores.push({ core: coreGroup, stator });
  }

  // =========================================================================
  // 2. MIDDLE: ANODIZED SPACE-TITANIUM ORBITSWITCH FABRIC (Zero Blue Plastic!)
  // =========================================================================
  const hubGroup = new THREE.Group();
  hubGroup.position.set(0, 0.32, 0);
  scene.add(hubGroup);

  const hubChassisMat = new THREE.MeshStandardMaterial({
    color: 0x313948,
    metalness: 0.88,
    roughness: 0.36,
    bumpMap: beadMetal.bumpMap,
    bumpScale: 0.013,
    roughnessMap: beadMetal.roughnessMap
  });
  const hubChassis = new THREE.Mesh(createRoundedSlabGeometry(4.55, 0.26, 2.8, 0.22), hubChassisMat);
  hubGroup.add(hubChassis);

  // Subtle chamfered raw-titanium mid-seam trim around Hub chassis
  const hubChamferTrim = new THREE.Mesh(
    createRoundedSlabGeometry(4.58, 0.045, 2.83, 0.22),
    new THREE.MeshStandardMaterial({ color: 0x738096, metalness: 0.94, roughness: 0.24 })
  );
  hubChamferTrim.position.y = 0.09;
  hubGroup.add(hubChamferTrim);

  // Precision etched obsidian-ceramic PCB top deck with engraved busbar traces
  const hubDeckTex = createHubSwitchboardTextures();
  const hubDeckMat = new THREE.MeshStandardMaterial({
    map: hubDeckTex.map,
    bumpMap: hubDeckTex.bumpMap,
    bumpScale: 0.018,
    metalness: 0.45,
    roughness: 0.48,
    emissive: 0x0e192e,
    emissiveIntensity: 0.45
  });
  const hubDeck = new THREE.Mesh(new THREE.PlaneGeometry(4.2, 2.48), hubDeckMat);
  hubDeck.rotation.x = -Math.PI / 2;
  hubDeck.position.y = 0.145;
  hubGroup.add(hubDeck);
  addCornerBolts(hubGroup, 2.04, 0.15, 1.18);

  // Machined hairline status LED slit on front chamfer
  const hubEdge = new THREE.Mesh(
    new THREE.BoxGeometry(3.4, 0.026, 0.03),
    new THREE.MeshBasicMaterial({ color: 0x60a5fa })
  );
  hubEdge.position.set(0, -0.02, 1.42);
  hubGroup.add(hubEdge);

  // Leica-style concentric precision CNC Titanium Switch Rotor
  const rotorOuter = new THREE.Mesh(
    new THREE.TorusGeometry(0.76, 0.038, 18, 72),
    new THREE.MeshStandardMaterial({
      color: 0xd0d8e5,
      metalness: 0.95,
      roughness: 0.20,
      bumpMap: brushedMetal.bumpMap,
      bumpScale: 0.008
    })
  );
  rotorOuter.rotation.x = Math.PI / 2;
  rotorOuter.position.y = 0.20;
  hubGroup.add(rotorOuter);

  const rotorGlowMat = new THREE.MeshStandardMaterial({
    color: 0x7dd3fc,
    emissive: 0x38bdf8,
    emissiveIntensity: 1.15,
    metalness: 0.6,
    roughness: 0.2
  });
  const rotorInner = new THREE.Mesh(new THREE.TorusGeometry(0.56, 0.022, 14, 64), rotorGlowMat);
  rotorInner.rotation.x = Math.PI / 2;
  rotorInner.position.y = 0.22;
  hubGroup.add(rotorInner);

  const switchCore = new THREE.Mesh(
    new THREE.CylinderGeometry(0.32, 0.36, 0.14, 6),
    new THREE.MeshStandardMaterial({
      color: 0x3b4456,
      metalness: 0.92,
      roughness: 0.24
    })
  );
  switchCore.position.y = 0.20;
  hubGroup.add(switchCore);

  const switchCoreCap = new THREE.Mesh(
    new THREE.CylinderGeometry(0.22, 0.22, 0.04, 6),
    new THREE.MeshStandardMaterial({
      color: 0x93c5fd,
      emissive: 0x3b82f6,
      emissiveIntensity: 1.0,
      metalness: 0.5,
      roughness: 0.16
    })
  );
  switchCoreCap.position.y = 0.28;
  hubGroup.add(switchCoreCap);

  // =========================================================================
  // 3. TOP: SPACE-TITANIUM UNIBODY BROWSER COCKPIT + LIVE OLED DISPLAY
  // =========================================================================
  const browserGroup = new THREE.Group();
  browserGroup.position.set(0, 2.42, 0);
  // Subtle ergonomic tilt forward so the crisp OrbitTerm dual-pane screen is clearly visible!
  browserGroup.rotation.x = 0.10;
  scene.add(browserGroup);

  const unibodyMat = new THREE.MeshStandardMaterial({
    color: 0x323a4a,
    metalness: 0.88,
    roughness: 0.34,
    bumpMap: beadMetal.bumpMap,
    bumpScale: 0.01,
    roughnessMap: beadMetal.roughnessMap
  });
  const browserBody = new THREE.Mesh(createRoundedSlabGeometry(4.1, 0.20, 2.52, 0.2), unibodyMat);
  browserGroup.add(browserBody);

  // Crisp machined silver chamfer bezel lip sitting cleanly beneath the screen glass
  const bezelTrim = new THREE.Mesh(
    new THREE.BoxGeometry(3.86, 0.02, 2.30),
    new THREE.MeshStandardMaterial({ color: 0x8b97ab, metalness: 0.95, roughness: 0.22 })
  );
  bezelTrim.position.y = 0.102;
  browserGroup.add(bezelTrim);

  // Crisp glowing OLED terminal surface seated cleanly ABOVE bezelTrim (y = 0.118)
  const termTex = createTerminalScreenTexture();
  const screenMat = new THREE.MeshStandardMaterial({
    map: termTex,
    emissiveMap: termTex,
    emissive: 0xffffff,
    emissiveIntensity: 0.92,
    roughness: 0.10,
    metalness: 0.06
  });
  const screenPlane = new THREE.Mesh(new THREE.PlaneGeometry(3.74, 2.18), screenMat);
  screenPlane.rotation.x = -Math.PI / 2;
  screenPlane.position.y = 0.118;
  browserGroup.add(screenPlane);

  // =========================================================================
  // 4. ARCHITECTURAL ETCHED GLASS NAT / FIREWALL CURTAIN (X = +3.35)
  // =========================================================================
  const fwGroup = new THREE.Group();
  fwGroup.position.set(3.35, -0.25, 0.1);
  scene.add(fwGroup);

  const fwTex = createFirewallLatticeTexture();
  const fwGlassMat = new THREE.MeshPhysicalMaterial({
    map: fwTex,
    color: 0xf87171,
    emissive: 0x7f1d1d,
    emissiveIntensity: 0.45,
    transparent: true,
    opacity: 0.30,
    roughness: 0.14,
    metalness: 0.1,
    side: THREE.DoubleSide,
    depthWrite: false
  });
  const fwPane = new THREE.Mesh(new THREE.PlaneGeometry(5.3, 4.35), fwGlassMat);
  fwPane.rotation.y = Math.PI / 2;
  fwGroup.add(fwPane);

  // Machined brushed-titanium architectural glass frame rails + side posts
  const railMat = new THREE.MeshStandardMaterial({ color: 0x525d70, metalness: 0.92, roughness: 0.28 });
  const railGeo = new THREE.BoxGeometry(0.11, 0.09, 5.42);
  const topRail = new THREE.Mesh(railGeo, railMat);
  topRail.position.y = 2.2;
  fwGroup.add(topRail);
  const botRail = new THREE.Mesh(railGeo, railMat);
  botRail.position.y = -2.2;
  fwGroup.add(botRail);

  const postGeo = new THREE.BoxGeometry(0.08, 4.44, 0.08);
  [-2.66, 2.66].forEach(pz => {
    const post = new THREE.Mesh(postGeo, railMat);
    post.position.set(0, 0, pz);
    fwGroup.add(post);
  });

  // Laser-etched glowing portals where the two Reverse WS tunnels pierce the Firewall
  const portalMat1 = new THREE.MeshBasicMaterial({ color: 0x34d399, transparent: true, opacity: 0.78, side: THREE.DoubleSide });
  const portal1 = new THREE.Mesh(new THREE.RingGeometry(0.16, 0.24, 32), portalMat1);
  portal1.rotation.y = Math.PI / 2;
  portal1.position.set(0.02, 1.05, -1.05);
  fwGroup.add(portal1);

  const portalMat2 = new THREE.MeshBasicMaterial({ color: 0x60a5fa, transparent: true, opacity: 0.58, side: THREE.DoubleSide });
  const portal2 = new THREE.Mesh(new THREE.RingGeometry(0.14, 0.21, 32), portalMat2);
  portal2.rotation.y = Math.PI / 2;
  portal2.position.set(0.02, -0.05, 1.2);
  fwGroup.add(portal2);

  // =========================================================================
  // 5. MATTE ANODIZED RACKMOUNT SERVER BLADES (Zero Glossy Plastic!)
  // =========================================================================
  function createMachinedBlade(pos, size, accentHex, modelLabel) {
    const g = new THREE.Group();
    g.position.set(pos[0], pos[1], pos[2]);
    addContactShadow(pos[0], pos[2], size[0] * 1.65, size[2] * 1.65);

    // Lower space-grey titanium rack tray
    const lower = new THREE.Mesh(createRoundedSlabGeometry(size[0], size[1] * 0.56, size[2], 0.14), darkMetalMat);
    lower.position.y = -size[1] * 0.22;
    g.add(lower);

    // Recessed brushed silver waist seam between lower & upper milled halves
    const seam = new THREE.Mesh(
      createRoundedSlabGeometry(size[0] * 0.99, 0.032, size[2] * 0.99, 0.14),
      new THREE.MeshStandardMaterial({ color: 0x768399, metalness: 0.94, roughness: 0.26 })
    );
    seam.position.y = size[1] * 0.05;
    g.add(seam);

    // Upper brushed aluminum chassis lid
    const upperMat = new THREE.MeshStandardMaterial({
      color: 0x384152,
      metalness: 0.86,
      roughness: 0.36,
      bumpMap: brushedMetal.bumpMap,
      bumpScale: 0.012,
      roughnessMap: brushedMetal.roughnessMap
    });
    const upper = new THREE.Mesh(createRoundedSlabGeometry(size[0] * 0.98, size[1] * 0.42, size[2] * 0.98, 0.13), upperMat);
    upper.position.y = size[1] * 0.26;
    g.add(upper);

    // Perforated CNC micro-grille top panel
    const topTex = createServerTopTextures(accentHex, modelLabel);
    const topPanel = new THREE.Mesh(
      new THREE.PlaneGeometry(size[0] * 0.88, size[2] * 0.84),
      new THREE.MeshStandardMaterial({
        map: topTex.map,
        bumpMap: topTex.bumpMap,
        bumpScale: 0.022,
        roughness: 0.46,
        metalness: 0.58
      })
    );
    topPanel.rotation.x = -Math.PI / 2;
    topPanel.position.y = size[1] * 0.485;
    g.add(topPanel);

    // Precision recessed hairline LED slit (2mm industrial indicator)
    const ledSlit = new THREE.Mesh(
      new THREE.BoxGeometry(size[0] * 0.42, 0.024, 0.026),
      new THREE.MeshBasicMaterial({ color: accentHex })
    );
    ledSlit.position.set(-size[0] * 0.18, 0.01, size[2] / 2 + 0.012);
    g.add(ledSlit);

    // Tiny circular power/telemetry LED pin
    const ledPin = new THREE.Mesh(
      new THREE.CylinderGeometry(0.028, 0.028, 0.024, 16),
      new THREE.MeshBasicMaterial({ color: accentHex })
    );
    ledPin.rotation.x = Math.PI / 2;
    ledPin.position.set(size[0] * 0.32, 0.01, size[2] / 2 + 0.014);
    g.add(ledPin);

    addCornerBolts(g, size[0] * 0.42, size[1] * 0.49, size[2] * 0.4);
    scene.add(g);
    return g;
  }

  createMachinedBlade([5.6, 0.22, -1.55], [2.3, 0.52, 1.65], '#34d399', 'GPU01 · A100');
  createMachinedBlade([5.5, -1.35, 1.95], [2.15, 0.48, 1.55], '#60a5fa', 'GPU02 · H100');
  createMachinedBlade([-5.3, -0.95, -1.55], [2.15, 0.44, 1.48], '#fbbf24', 'STAP · RELAY');
  createMachinedBlade([-5.2, 1.35, 1.35], [2.2, 0.42, 1.45], '#e2e8f0', 'MCP · CLIENT');

  // Precision Metallic Lease Lock Halo orbiting gpu01 (lit during 'switch' mode)
  const leaseHaloMat = new THREE.MeshStandardMaterial({
    color: 0x34d399,
    emissive: 0x10b981,
    emissiveIntensity: 1.45,
    metalness: 0.7,
    roughness: 0.20,
    transparent: true,
    opacity: 0.0
  });
  const leaseHalo = new THREE.Mesh(new THREE.TorusGeometry(1.48, 0.028, 16, 80), leaseHaloMat);
  leaseHalo.rotation.x = Math.PI / 2;
  leaseHalo.position.set(5.6, 0.22, -1.55);
  scene.add(leaseHalo);

  // Twin Machined Sibling Shell Module spawned above gpu01 (scales cleanly during 'sibling' mode)
  const siblingGroup = new THREE.Group();
  siblingGroup.position.set(5.65, 1.72, -0.55);
  siblingGroup.scale.setScalar(0.001);
  scene.add(siblingGroup);

  const sibLower = new THREE.Mesh(
    createRoundedSlabGeometry(2.05, 0.24, 1.42, 0.14),
    new THREE.MeshStandardMaterial({
      color: 0x26344c,
      metalness: 0.88,
      roughness: 0.34,
      bumpMap: brushedMetal.bumpMap,
      bumpScale: 0.012
    })
  );
  sibLower.position.y = -0.02;
  siblingGroup.add(sibLower);

  // Subtle chamfered sapphire-titanium perimeter waist trim (seated cleanly beneath top grille)
  const sibSeam = new THREE.Mesh(
    new THREE.BoxGeometry(2.06, 0.024, 1.43),
    new THREE.MeshStandardMaterial({
      color: 0x5682ad,
      emissive: 0x1d4ed8,
      emissiveIntensity: 0.45,
      metalness: 0.88,
      roughness: 0.24
    })
  );
  sibSeam.position.y = 0.088;
  siblingGroup.add(sibSeam);

  const sibTopTex = createServerTopTextures('#7dd3fc', 'SIBLING #2');
  const sibTop = new THREE.Mesh(
    new THREE.PlaneGeometry(1.84, 1.22),
    new THREE.MeshStandardMaterial({
      map: sibTopTex.map,
      bumpMap: sibTopTex.bumpMap,
      bumpScale: 0.022,
      metalness: 0.58,
      roughness: 0.42
    })
  );
  sibTop.rotation.x = -Math.PI / 2;
  sibTop.position.y = 0.106;
  siblingGroup.add(sibTop);
  addCornerBolts(siblingGroup, 0.86, 0.112, 0.56);

  const sibLed = new THREE.Mesh(
    new THREE.BoxGeometry(1.0, 0.024, 0.026),
    new THREE.MeshBasicMaterial({ color: 0x7dd3fc })
  );
  sibLed.position.set(0, -0.02, 0.72);
  siblingGroup.add(sibLed);

  // =========================================================================
  // 6. BRAIDED OPTICAL FIBER CONDUITS + SOFT VOLUMETRIC LIGHT SPRITES
  // (Replaces chunky solid white billiard balls!)
  // =========================================================================
  const conduits = [];

  function addConduit(id, points, colorHex, count = 3, speed = 0.36, tubeRadius = 0.018) {
    const curve = new THREE.CatmullRomCurve3(points.map(p => new THREE.Vector3(p[0], p[1], p[2])));
    const tubeGeo = new THREE.TubeGeometry(curve, 52, tubeRadius, 10, false);
    const tubeMat = new THREE.MeshStandardMaterial({
      color: colorHex,
      emissive: colorHex,
      emissiveIntensity: 0.35,
      metalness: 0.5,
      roughness: 0.3,
      transparent: true,
      opacity: 0.38
    });
    const tube = new THREE.Mesh(tubeGeo, tubeMat);
    scene.add(tube);

    const spriteTex = createGlowSpriteTexture(colorHex);
    const beads = [];
    for (let i = 0; i < count; i++) {
      const spMat = new THREE.SpriteMaterial({
        map: spriteTex,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        opacity: 0.95
      });
      const sp = new THREE.Sprite(spMat);
      sp.scale.setScalar(0.32);
      scene.add(sp);
      beads.push({ mesh: sp, offset: i / count });
    }
    const rec = { id, curve, tube, tubeMat, beads, speed, reverse: false, active: true };
    conduits.push(rec);
    return rec;
  }

  const cBrowserHub = addConduit('browser_hub', [[0, 2.26, 0], [0, 1.35, 0], [0, 0.48, 0]], 0x93c5fd, 3, 0.54, 0.02);
  const cHubRust = addConduit('hub_rust', [[0, 0.16, 0], [0, -0.78, 0], [0, -1.62, 0]], 0xf59e61, 3, 0.60, 0.022);
  const cHubGpu1 = addConduit('hub_gpu1', [[2.28, 0.34, -0.4], [3.35, 0.80, -0.95], [4.46, 0.28, -1.45]], 0x34d399, 3, 0.40, 0.019);
  const cHubGpu2 = addConduit('hub_gpu2', [[2.28, 0.22, 0.55], [3.35, -0.30, 1.3], [4.42, -1.26, 1.85]], 0x60a5fa, 2, 0.34, 0.016);
  const cHubSibling = addConduit('hub_sibling', [[2.28, 0.42, -0.1], [3.85, 1.48, -0.32], [4.68, 1.72, -0.52]], 0x7dd3fc, 3, 0.58, 0.019);
  const cGpu1Sibling = addConduit('gpu1_sibling', [[5.6, 0.48, -1.55], [5.62, 1.12, -1.08], [5.65, 1.56, -0.55]], 0x38bdf8, 2, 0.48, 0.016);
  const cHubStap = addConduit('hub_stap', [[-2.28, 0.22, -0.4], [-3.75, -0.05, -1.0], [-4.22, -0.88, -1.45]], 0xfbbf24, 2, 0.32, 0.016);
  const cMcpHub = addConduit('mcp_hub', [[-4.10, 1.32, 1.2], [-3.1, 1.15, 0.85], [-2.28, 0.42, 0.45]], 0xe2e8f0, 3, 0.46, 0.018);

  // Subtle ambient floating studio dust particles for cinematic depth
  const dustCount = 70;
  const dustPos = new Float32Array(dustCount * 3);
  for (let i = 0; i < dustCount; i++) {
    dustPos[i * 3] = (Math.random() - 0.5) * 18;
    dustPos[i * 3 + 1] = -2.2 + Math.random() * 6.5;
    dustPos[i * 3 + 2] = (Math.random() - 0.5) * 12;
  }
  const dustGeo = new THREE.BufferGeometry();
  dustGeo.setAttribute('position', new THREE.BufferAttribute(dustPos, 3));
  const dustPoints = new THREE.Points(
    dustGeo,
    new THREE.PointsMaterial({ color: 0x94a3b8, size: 0.045, transparent: true, opacity: 0.26 })
  );
  scene.add(dustPoints);

  // =========================================================================
  // 7. PROJECTED FROSTED CALLOUT PINS
  // =========================================================================
  const PIN_SPECS = [
    { id: 'browser', pos: new THREE.Vector3(0, 2.86, 0), dot: '#f4f6f9', title: 'BROWSER COCKPIT', sub: '60 FPS · Uint8Array WS' },
    { id: 'hub', pos: new THREE.Vector3(0, 0.92, 0), dot: '#60a5fa', title: 'HUB + ORBITSWITCH', sub: 'orbitterm-router/1.0' },
    { id: 'rust', pos: new THREE.Vector3(0.42, -2.18, 1.38), dot: '#e8833a', title: 'RUST PTY CORE', sub: 'DETACHED · 1 MiB RING' },
    { id: 'gpu1', pos: new THREE.Vector3(5.6, 0.88, -1.55), dot: '#34d399', title: 'agent://gpu01/1', sub: 'A100 · READY · #pytorch' },
    { id: 'sibling', pos: new THREE.Vector3(5.65, 2.22, -0.55), dot: '#7dd3fc', title: 'SIBLING SHELL #2', sub: 'SAME CWD · torchrun' },
    { id: 'gpu2', pos: new THREE.Vector3(5.5, -0.78, 1.95), dot: '#60a5fa', title: 'agent://gpu02/1', sub: 'H100 · BUSY' },
    { id: 'stap', pos: new THREE.Vector3(-5.3, -0.35, -1.55), dot: '#fbbf24', title: 'agent://stap/rev', sub: 'STAP LINK · READY' },
    { id: 'mcp', pos: new THREE.Vector3(-5.2, 1.88, 1.35), dot: '#ffffff', title: 'CLAUDE / AGY MCP', sub: '13 NATIVE TOOLS' },
    { id: 'fw', pos: new THREE.Vector3(3.35, 2.28, 0.1), dot: '#f87171', title: 'NAT / FIREWALL', sub: 'OUTBOUND WS · NO SSH' }
  ];

  pinsLayer.innerHTML = '';
  const pinEls = {};
  for (const ps of PIN_SPECS) {
    const el = document.createElement('div');
    el.className = 'pin-3d';
    el.innerHTML = `
      <div class="pin-row"><span class="pin-dot" style="background:${ps.dot}"></span><span class="pin-t">${ps.title}</span></div>
      <div class="pin-sub">${ps.sub}</div>
    `;
    pinsLayer.appendChild(el);
    pinEls[ps.id] = { el, spec: ps, titleEl: el.querySelector('.pin-t'), subEl: el.querySelector('.pin-sub') };
  }

  // =========================================================================
  // 8. CAMERA PRESETS & ORBIT DRAG CONTROLLER (Shifted cleanly away from HUD)
  // =========================================================================
  const PRESETS = {
    overview: {
      theta: 0.18, phi: 0.36, radius: 15.2, lookAt: [-0.45, -0.25, 0],
      focus: ['browser', 'hub', 'rust', 'gpu1', 'gpu2', 'stap', 'mcp']
    },
    restart: {
      theta: -0.22, phi: 0.30, radius: 13.0, lookAt: [-0.65, -0.05, 0],
      focus: ['browser', 'hub', 'rust']
    },
    switch: {
      theta: 0.28, phi: 0.42, radius: 14.8, lookAt: [-0.35, -0.15, 0],
      focus: ['mcp', 'hub', 'gpu1', 'gpu2', 'stap']
    },
    sibling: {
      theta: -0.26, phi: 0.30, radius: 12.2, lookAt: [2.15, 0.28, -0.45],
      focus: ['hub', 'gpu1', 'sibling']
    },
    nat: {
      // Oblique 3/4 view showcasing the full etched crimson glass firewall curtain + portals
      theta: 0.64, phi: 0.28, radius: 13.8, lookAt: [1.55, -0.22, 0.1],
      focus: ['hub', 'fw', 'gpu1', 'gpu2']
    }
  };

  let activeScene = 'overview';
  let sceneAge = 0;
  let userDragged = false;
  let dragging = false;
  let lastX = 0, lastY = 0;

  const cur = { theta: 0.18, phi: 0.36, radius: 15.2, lx: -0.45, ly: -0.25, lz: 0 };
  const tgt = { theta: 0.18, phi: 0.36, radius: 15.2, lx: -0.45, ly: -0.25, lz: 0 };

  function setSceneMode(mode) {
    activeScene = mode;
    sceneAge = 0;
    userDragged = false;
    const p = PRESETS[mode] || PRESETS.overview;
    tgt.theta = p.theta;
    tgt.phi = p.phi;
    tgt.radius = p.radius;
    tgt.lx = p.lookAt[0];
    tgt.ly = p.lookAt[1];
    tgt.lz = p.lookAt[2];
  }

  function resetCamera() {
    setSceneMode(activeScene);
  }

  wrap.addEventListener('pointerdown', e => {
    if (e.target.closest('button')) return;
    dragging = true;
    userDragged = true;
    lastX = e.clientX;
    lastY = e.clientY;
    wrap.setPointerCapture(e.pointerId);
  });
  wrap.addEventListener('pointermove', e => {
    if (!dragging) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    tgt.theta -= dx * 0.0065;
    tgt.phi = Math.max(0.06, Math.min(1.05, tgt.phi + dy * 0.0055));
  });
  wrap.addEventListener('pointerup', () => { dragging = false; });
  wrap.addEventListener('pointercancel', () => { dragging = false; });

  function handleResize() {
    const rect = wrap.getBoundingClientRect();
    const w = Math.max(1, rect.width);
    const h = Math.max(1, rect.height);
    camera.aspect = w / h;
    camera.fov = camera.aspect < 1.15 ? 51 : 35;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
  }
  handleResize();
  window.addEventListener('resize', handleResize);

  const tmpVec = new THREE.Vector3();
  let prevMs = performance.now();

  function animate(nowMs) {
    const t = nowMs * 0.001;
    const dt = Math.min(0.12, Math.max(0.001, (nowMs - prevMs) * 0.001));
    prevMs = nowMs;
    sceneAge += dt;

    // Frame-rate independent smooth exponential damping (converges cleanly on 15fps..120fps)
    const camEase = 1 - Math.exp(-6.8 * dt);
    const fxEase = 1 - Math.exp(-8.5 * dt);

    const idleTheta = userDragged ? 0 : Math.sin(t * 0.24) * 0.055;
    cur.theta += (tgt.theta + idleTheta - cur.theta) * camEase;
    cur.phi += (tgt.phi - cur.phi) * camEase;
    cur.radius += (tgt.radius - cur.radius) * camEase;
    cur.lx += (tgt.lx - cur.lx) * camEase;
    cur.ly += (tgt.ly - cur.ly) * camEase;
    cur.lz += (tgt.lz - cur.lz) * camEase;

    const rHoriz = cur.radius * Math.cos(cur.phi);
    camera.position.set(
      cur.lx + rHoriz * Math.sin(cur.theta),
      cur.ly + cur.radius * Math.sin(cur.phi),
      cur.lz + rHoriz * Math.cos(cur.theta)
    );
    camera.lookAt(cur.lx, cur.ly, cur.lz);

    // Subtle mechanical watch-like rotation
    rotorOuter.rotation.z = t * 0.45;
    rotorInner.rotation.z = -t * 0.72;
    switchCore.rotation.y = -t * 0.35;
    dustPoints.rotation.y = t * 0.02;

    agentCores.forEach(({ core, stator }, idx) => {
      core.rotation.y = t * 0.9 + idx;
      core.position.y = 0.60 + Math.sin(t * 2.0 + idx * 1.8) * 0.042;
      stator.rotation.y = -t * 0.55 + idx * 1.1;
      stator.rotation.x = Math.sin(t * 0.8 + idx) * 0.3;
    });

    // Scene 02: Zero-Loss Restart Survival (Hub decouples & pulses refined anodized crimson-amber while Rust Core stays rock-solid)
    const rebootPhase = (sceneAge % 4.4) / 4.4;
    const isRebooting = activeScene === 'restart' && rebootPhase > 0.06 && rebootPhase < 0.72;
    if (isRebooting) {
      const pulse = 0.5 + 0.5 * Math.sin(t * 9);
      hubDeckMat.emissive.setHex(0x631117);
      hubDeckMat.emissiveIntensity = 0.35 + pulse * 0.42;
      rotorGlowMat.color.setHex(0xfb923c);
      rotorGlowMat.emissive.setHex(0xf97316);
      rotorGlowMat.emissiveIntensity = 1.65 + pulse * 0.6;
      switchCoreCap.material.emissive.setHex(0xef4444);
      hubEdge.material.color.setHex(0xf87171);
      hubGroup.position.y += (0.58 - hubGroup.position.y) * fxEase;
      cBrowserHub.active = false;
      cHubRust.active = false;
      pinEls.hub.titleEl.textContent = 'HUB REBOOTING (Ctrl+C)';
      pinEls.hub.subEl.textContent = 'DETACHED · ZERO KILL';
      pinEls.rust.subEl.textContent = 'SURVIVING · 3 AGENTS ALIVE';
    } else {
      hubDeckMat.emissive.setHex(0x0e192e);
      hubDeckMat.emissiveIntensity = activeScene === 'switch' ? 0.95 : 0.45;
      rotorGlowMat.color.setHex(0x7dd3fc);
      rotorGlowMat.emissive.setHex(0x38bdf8);
      rotorGlowMat.emissiveIntensity = 1.15;
      switchCoreCap.material.emissive.setHex(0x3b82f6);
      hubEdge.material.color.setHex(0x60a5fa);
      hubGroup.position.y += (0.32 - hubGroup.position.y) * fxEase;
      cBrowserHub.active = true;
      cHubRust.active = true;
      pinEls.hub.titleEl.textContent = 'HUB + ORBITSWITCH';
      pinEls.hub.subEl.textContent = 'orbitterm-router/1.0';
      pinEls.rust.subEl.textContent = 'DETACHED · 1 MiB RING';
    }

    // Scene 03: Lease Halo on gpu01
    const haloTarget = activeScene === 'switch' ? 0.95 : 0.0;
    leaseHaloMat.opacity += (haloTarget - leaseHaloMat.opacity) * fxEase;
    leaseHalo.rotation.z = t * 0.8;
    pinEls.gpu1.subEl.textContent =
      activeScene === 'switch' ? 'LEASED (409) · A100 READY' : 'A100 · READY · #pytorch';

    // Scene 04: Sibling Shell Module Spawn
    const sibScaleTarget = activeScene === 'sibling' ? 1.0 : 0.001;
    const nextSibScale = siblingGroup.scale.x + (sibScaleTarget - siblingGroup.scale.x) * fxEase;
    siblingGroup.scale.setScalar(nextSibScale);
    siblingGroup.visible = nextSibScale > 0.02;
    cHubSibling.active = activeScene === 'sibling';
    cGpu1Sibling.active = activeScene === 'sibling';

    // Scene 05: Firewall emphasis & outbound tunnel direction
    const fwTargetOpacity = activeScene === 'nat' ? 0.62 : 0.22;
    fwGlassMat.opacity += (fwTargetOpacity - fwGlassMat.opacity) * fxEase;
    portalMat1.opacity = activeScene === 'nat' ? 0.98 : 0.42;
    portalMat2.opacity = activeScene === 'nat' ? 0.88 : 0.30;
    cHubGpu1.reverse = activeScene === 'nat';
    cHubGpu2.reverse = activeScene === 'nat';
    cHubGpu1.speed = activeScene === 'switch' ? 0.65 : 0.40;

    for (const c of conduits) {
      c.tube.visible = c.active;
      for (const b of c.beads) {
        b.mesh.visible = c.active;
        if (!c.active) continue;
        let u = (t * c.speed + b.offset) % 1;
        if (c.reverse) u = 1 - u;
        c.curve.getPointAt(u, b.mesh.position);
      }
    }

    renderer.render(scene, camera);

    // Project 3D anchor points to crisp HTML callout pins
    const rect = wrap.getBoundingClientRect();
    const presetFocus = new Set((PRESETS[activeScene] || PRESETS.overview).focus);
    for (const ps of PIN_SPECS) {
      const rec = pinEls[ps.id];
      const shouldHide =
        (ps.id === 'sibling' && activeScene !== 'sibling') ||
        (ps.id === 'fw' && activeScene !== 'nat' && activeScene !== 'overview');
      if (shouldHide) {
        rec.el.style.display = 'none';
        continue;
      }
      tmpVec.copy(ps.pos).project(camera);
      if (tmpVec.z > 1) {
        rec.el.style.display = 'none';
        continue;
      }
      rec.el.style.display = '';
      const sx = (tmpVec.x * 0.5 + 0.5) * rect.width;
      const sy = (-tmpVec.y * 0.5 + 0.5) * rect.height;
      rec.el.style.transform = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0) translate(-50%, -100%)`;

      const inFocus = presetFocus.has(ps.id);
      rec.el.classList.toggle('is-focus', inFocus && activeScene !== 'overview');
      rec.el.classList.toggle('is-dim', !inFocus);
      rec.el.style.opacity = inFocus ? '1' : '0.26';
    }

    requestAnimationFrame(animate);
  }

  requestAnimationFrame(animate);
  return { setSceneMode, resetCamera };
}
