import * as THREE from './three.module.min.js';

function createRoundedSlabGeometry(width, height, depth, radius = 0.22) {
  const shape = new THREE.Shape();
  const hw = width / 2;
  const hd = depth / 2;
  const r = Math.min(radius, hw * 0.45, hd * 0.45);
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
    depth: Math.max(0.04, height - 0.06),
    bevelEnabled: true,
    bevelSegments: 4,
    steps: 1,
    bevelSize: 0.035,
    bevelThickness: 0.03
  });
  geo.rotateX(-Math.PI / 2);
  geo.center();
  return geo;
}

function createStudioEnvironment(renderer) {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0x06080c);

  const softboxMat1 = new THREE.MeshBasicMaterial({ color: 0xeef5ff });
  const softbox1 = new THREE.Mesh(new THREE.PlaneGeometry(18, 8), softboxMat1);
  softbox1.position.set(0, 10, 4);
  softbox1.lookAt(0, 0, 0);
  envScene.add(softbox1);

  const warmStrip = new THREE.Mesh(
    new THREE.PlaneGeometry(14, 4),
    new THREE.MeshBasicMaterial({ color: 0xffa86a })
  );
  warmStrip.position.set(-10, 2, -6);
  warmStrip.lookAt(0, 0, 0);
  envScene.add(warmStrip);

  const coolStrip = new THREE.Mesh(
    new THREE.PlaneGeometry(12, 5),
    new THREE.MeshBasicMaterial({ color: 0x6ea8ff })
  );
  coolStrip.position.set(11, 4, 6);
  coolStrip.lookAt(0, 0, 0);
  envScene.add(coolStrip);

  const emeraldStrip = new THREE.Mesh(
    new THREE.PlaneGeometry(8, 3),
    new THREE.MeshBasicMaterial({ color: 0x34d399 })
  );
  emeraldStrip.position.set(8, -2, -9);
  emeraldStrip.lookAt(0, 0, 0);
  envScene.add(emeraldStrip);

  const envRT = pmrem.fromScene(envScene, 0.04);
  pmrem.dispose();
  return envRT.texture;
}

function createTerminalScreenTexture() {
  const c = document.createElement('canvas');
  c.width = 1024;
  c.height = 640;
  const ctx = c.getContext('2d');

  // Deep OLED slate terminal surface
  ctx.fillStyle = '#090c12';
  ctx.fillRect(0, 0, 1024, 640);

  // Subtle top chrome bar
  ctx.fillStyle = '#111622';
  ctx.fillRect(0, 0, 1024, 52);
  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  ctx.fillRect(0, 52, 1024, 2);

  // Window dots
  ['#ef4444', '#f59e0b', '#10b981'].forEach((col, i) => {
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.arc(30 + i * 24, 26, 7, 0, Math.PI * 2);
    ctx.fill();
  });

  ctx.font = '600 20px "JetBrains Mono", monospace';
  ctx.fillStyle = '#94a3b8';
  ctx.fillText('OrbitTerm · Rust Binary WS · 60 FPS', 120, 33);

  // Split divider
  ctx.fillStyle = 'rgba(255,255,255,0.09)';
  ctx.fillRect(512, 54, 2, 586);

  // Left pane: Claude Code awaiting approval
  ctx.fillStyle = 'rgba(245, 158, 11, 0.14)';
  ctx.fillRect(24, 78, 464, 42);
  ctx.fillStyle = '#fbbf24';
  ctx.font = '600 20px "JetBrains Mono", monospace';
  ctx.fillText('● claude-code   WAITING APPROVAL', 40, 106);

  const leftLines = [
    ['#34d399', '✓ Updated agent_router_handler.py'],
    ['#34d399', '✓ 51/51 Jest + 7/7 E2E passing'],
    ['#94a3b8', '  20.85 MB/s · 58× fewer WS frames'],
    ['#fbbf24', '▲ Permission Required:'],
    ['#e2e8f0', '  Run: jlab deploy gpu01 --daemon'],
    ['#60a5fa', '  > 1. Yes, allow once  [⌥⌘A]']
  ];
  ctx.font = '500 20px "JetBrains Mono", monospace';
  leftLines.forEach(([col, txt], i) => {
    ctx.fillStyle = col;
    ctx.fillText(txt, 32, 168 + i * 54);
  });

  // Right pane: agy streaming
  ctx.fillStyle = 'rgba(52, 211, 153, 0.14)';
  ctx.fillRect(536, 78, 464, 42);
  ctx.fillStyle = '#34d399';
  ctx.font = '600 20px "JetBrains Mono", monospace';
  ctx.fillText('◆ agy   STREAMING · DEC 2026', 552, 106);

  const rightLines = [
    ['#60a5fa', '▸ OrbitSwitch ready routes: 4'],
    ['#e2e8f0', '  agent://gpu01/1  [A100 READY]'],
    ['#e2e8f0', '  agent://local/1  [CLAUDE READY]'],
    ['#34d399', '  Binary fast-path: /lab/api/pty-ws'],
    ['#e8833a', '  1 MiB UTF-8 ring synced across restart'],
    ['#94a3b8', '  GPU01 4.2/80G · 0 ms idle keystroke']
  ];
  ctx.font = '500 20px "JetBrains Mono", monospace';
  rightLines.forEach(([col, txt], i) => {
    ctx.fillStyle = col;
    ctx.fillText(txt, 544, 168 + i * 54);
  });

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

function createServerGrilleTexture(accentHex) {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 512;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#12161e';
  ctx.fillRect(0, 0, 512, 512);

  // Machined subtle micro-vent pattern
  ctx.fillStyle = '#1b212d';
  for (let y = 36; y < 440; y += 26) {
    for (let x = 36; x < 476; x += 28) {
      ctx.fillRect(x, y, 16, 10);
    }
  }
  // Glowing status accent strip along front edge
  ctx.fillStyle = accentHex;
  ctx.fillRect(28, 462, 456, 16);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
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
  renderer.toneMappingExposure = 1.25;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

  const scene = new THREE.Scene();
  scene.environment = createStudioEnvironment(renderer);

  const camera = new THREE.PerspectiveCamera(36, 16 / 9, 0.1, 100);

  // Studio 3-point lighting rig
  scene.add(new THREE.AmbientLight(0xcbd5e1, 0.35));

  const keyLight = new THREE.DirectionalLight(0xeef5ff, 2.3);
  keyLight.position.set(6, 12, 9);
  scene.add(keyLight);

  const fillLight = new THREE.DirectionalLight(0x7ca6e8, 0.9);
  fillLight.position.set(-9, 6, 4);
  scene.add(fillLight);

  const copperLight = new THREE.PointLight(0xff8438, 16, 14, 1.8);
  copperLight.position.set(0, -1.6, 1.4);
  scene.add(copperLight);

  const gpuLight = new THREE.PointLight(0x34d399, 10, 12, 1.8);
  gpuLight.position.set(5.4, 0.8, -1.5);
  scene.add(gpuLight);

  // Subtle architectural orbital floor plane
  const floorGroup = new THREE.Group();
  floorGroup.position.y = -2.85;
  scene.add(floorGroup);

  const gridHelper = new THREE.GridHelper(22, 22, 0x2a3140, 0x161a23);
  gridHelper.material.transparent = true;
  gridHelper.material.opacity = 0.42;
  floorGroup.add(gridHelper);

  const outerRingGeo = new THREE.RingGeometry(5.85, 5.91, 96);
  outerRingGeo.rotateX(-Math.PI / 2);
  const outerRing = new THREE.Mesh(
    outerRingGeo,
    new THREE.MeshBasicMaterial({
      color: 0xe8833a,
      transparent: true,
      opacity: 0.25,
      side: THREE.DoubleSide
    })
  );
  outerRing.position.y = 0.02;
  floorGroup.add(outerRing);

  const innerRingGeo = new THREE.RingGeometry(2.75, 2.79, 72);
  innerRingGeo.rotateX(-Math.PI / 2);
  const innerRing = new THREE.Mesh(
    innerRingGeo,
    new THREE.MeshBasicMaterial({
      color: 0x60a5fa,
      transparent: true,
      opacity: 0.2,
      side: THREE.DoubleSide
    })
  );
  innerRing.position.y = 0.02;
  floorGroup.add(innerRing);

  // =========================================================================
  // CORE STACK (Center X = 0, Z = 0)
  // =========================================================================

  // 1. Bottom: Detached Rust PTY Core (forged copper-titanium heatsink)
  const rustGroup = new THREE.Group();
  rustGroup.position.set(0, -1.95, 0);
  scene.add(rustGroup);

  const rustMat = new THREE.MeshStandardMaterial({
    color: 0x8b4622,
    metalness: 0.86,
    roughness: 0.24,
    emissive: 0x3a1707,
    emissiveIntensity: 0.65
  });
  const rustChassis = new THREE.Mesh(createRoundedSlabGeometry(4.0, 0.44, 2.5, 0.24), rustMat);
  rustGroup.add(rustChassis);

  // Machined heatsink copper trim bar along front
  const rustTrim = new THREE.Mesh(
    new THREE.BoxGeometry(3.4, 0.07, 0.06),
    new THREE.MeshStandardMaterial({
      color: 0xff9f5a,
      emissive: 0xe8833a,
      emissiveIntensity: 1.4,
      metalness: 0.4,
      roughness: 0.2
    })
  );
  rustTrim.position.set(0, 0.04, 1.26);
  rustGroup.add(rustTrim);

  // 3 Persistent Luminous Agent Process Cores (claude, agy, codex)
  const agentCores = [];
  const coreSpecs = [
    { x: -1.15, color: 0x34d399 },
    { x: 0, color: 0x60a5fa },
    { x: 1.15, color: 0xfbbf24 }
  ];
  for (const spec of coreSpecs) {
    const core = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.24, 0),
      new THREE.MeshStandardMaterial({
        color: spec.color,
        emissive: spec.color,
        emissiveIntensity: 1.25,
        metalness: 0.35,
        roughness: 0.18
      })
    );
    core.position.set(spec.x, 0.56, 0.22);
    rustGroup.add(core);

    const capsule = new THREE.Mesh(
      new THREE.CylinderGeometry(0.34, 0.34, 0.66, 24, 1, true),
      new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.16,
        roughness: 0.1,
        metalness: 0.1,
        side: THREE.DoubleSide
      })
    );
    capsule.position.set(spec.x, 0.54, 0.22);
    rustGroup.add(capsule);
    agentCores.push(core);
  }

  // 2. Middle: OrbitTerm Hub + OrbitSwitch Router Glass Slab
  const hubGroup = new THREE.Group();
  hubGroup.position.set(0, 0.25, 0);
  scene.add(hubGroup);

  const hubGlassMat = new THREE.MeshPhysicalMaterial({
    color: 0x22324d,
    metalness: 0.22,
    roughness: 0.12,
    transmission: 0.48,
    transparent: true,
    opacity: 0.9,
    clearcoat: 1.0,
    clearcoatRoughness: 0.12,
    emissive: 0x102242,
    emissiveIntensity: 0.5
  });
  const hubSlab = new THREE.Mesh(createRoundedSlabGeometry(4.45, 0.28, 2.75, 0.26), hubGlassMat);
  hubGroup.add(hubSlab);

  // Machined OrbitSwitch Torus Ring floating cleanly on top of Hub
  const switchRingMat = new THREE.MeshStandardMaterial({
    color: 0x93c5fd,
    emissive: 0x3b82f6,
    emissiveIntensity: 1.15,
    metalness: 0.85,
    roughness: 0.18
  });
  const switchRing = new THREE.Mesh(new THREE.TorusGeometry(0.76, 0.055, 18, 64), switchRingMat);
  switchRing.rotation.x = Math.PI / 2;
  switchRing.position.y = 0.24;
  hubGroup.add(switchRing);

  const switchHex = new THREE.Mesh(
    new THREE.CylinderGeometry(0.36, 0.36, 0.18, 6),
    new THREE.MeshStandardMaterial({
      color: 0xdbeafe,
      emissive: 0x60a5fa,
      emissiveIntensity: 0.9,
      metalness: 0.8,
      roughness: 0.2
    })
  );
  switchHex.position.y = 0.24;
  hubGroup.add(switchHex);

  // 3. Top: Browser Cockpit Anodized Aluminum Slab + Live OLED Terminal Screen
  const browserGroup = new THREE.Group();
  browserGroup.position.set(0, 2.35, 0);
  scene.add(browserGroup);

  const titaniumMat = new THREE.MeshStandardMaterial({
    color: 0x232833,
    metalness: 0.82,
    roughness: 0.24
  });
  const browserBody = new THREE.Mesh(createRoundedSlabGeometry(4.05, 0.22, 2.5, 0.22), titaniumMat);
  browserGroup.add(browserBody);

  const screenMat = new THREE.MeshStandardMaterial({
    map: createTerminalScreenTexture(),
    emissiveMap: createTerminalScreenTexture(),
    emissive: 0xffffff,
    emissiveIntensity: 0.62,
    roughness: 0.18,
    metalness: 0.1
  });
  const screenPlane = new THREE.Mesh(new THREE.PlaneGeometry(3.62, 2.18), screenMat);
  screenPlane.rotation.x = -Math.PI / 2;
  screenPlane.position.y = 0.125;
  browserGroup.add(screenPlane);

  // =========================================================================
  // TRANSLUCENT NAT / FIREWALL GLASS BARRIER (X = +3.35)
  // =========================================================================
  const fwGroup = new THREE.Group();
  fwGroup.position.set(3.35, -0.15, 0.1);
  scene.add(fwGroup);

  const fwGlassMat = new THREE.MeshPhysicalMaterial({
    color: 0xef4444,
    transparent: true,
    opacity: 0.12,
    roughness: 0.15,
    metalness: 0.1,
    side: THREE.DoubleSide
  });
  const fwPane = new THREE.Mesh(new THREE.BoxGeometry(0.06, 4.5, 5.4), fwGlassMat);
  fwGroup.add(fwPane);

  const fwEdgeMat = new THREE.LineBasicMaterial({ color: 0xf87171, transparent: true, opacity: 0.45 });
  const fwEdges = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(0.06, 4.5, 5.4)), fwEdgeMat);
  fwGroup.add(fwEdges);

  // =========================================================================
  // SATELLITE GPU SERVERS & FEDERATED PEERS
  // =========================================================================
  function createBladeNode(pos, size, accentHex) {
    const g = new THREE.Group();
    g.position.set(pos[0], pos[1], pos[2]);
    const mat = new THREE.MeshStandardMaterial({
      color: 0x1d232e,
      metalness: 0.78,
      roughness: 0.28
    });
    const body = new THREE.Mesh(createRoundedSlabGeometry(size[0], size[1], size[2], 0.16), mat);
    g.add(body);

    const topPanel = new THREE.Mesh(
      new THREE.PlaneGeometry(size[0] * 0.86, size[2] * 0.82),
      new THREE.MeshStandardMaterial({
        map: createServerGrilleTexture(accentHex),
        roughness: 0.35,
        metalness: 0.55
      })
    );
    topPanel.rotation.x = -Math.PI / 2;
    topPanel.position.y = size[1] / 2 + 0.015;
    g.add(topPanel);

    const ledBar = new THREE.Mesh(
      new THREE.BoxGeometry(size[0] * 0.72, 0.06, 0.06),
      new THREE.MeshStandardMaterial({
        color: accentHex,
        emissive: accentHex,
        emissiveIntensity: 1.5,
        roughness: 0.2
      })
    );
    ledBar.position.set(0, 0, size[2] / 2 + 0.02);
    g.add(ledBar);

    scene.add(g);
    return g;
  }

  const gpu01Node = createBladeNode([5.6, 0.25, -1.55], [2.25, 0.52, 1.65], '#34d399');
  const gpu02Node = createBladeNode([5.5, -1.35, 1.95], [2.1, 0.48, 1.55], '#60a5fa');
  const stapNode = createBladeNode([-5.3, -0.95, -1.55], [2.1, 0.44, 1.48], '#fbbf24');
  const mcpNode = createBladeNode([-5.2, 1.35, 1.35], [2.15, 0.42, 1.45], '#f4f6f9');

  // Lease Lock Halo Ring orbiting gpu01 (lit during 'switch' mode)
  const leaseHaloMat = new THREE.MeshStandardMaterial({
    color: 0x34d399,
    emissive: 0x34d399,
    emissiveIntensity: 1.5,
    transparent: true,
    opacity: 0.0
  });
  const leaseHalo = new THREE.Mesh(new THREE.TorusGeometry(1.42, 0.032, 14, 64), leaseHaloMat);
  leaseHalo.rotation.x = Math.PI / 2;
  leaseHalo.position.set(5.6, 0.25, -1.55);
  scene.add(leaseHalo);

  // Twin Sibling Shell Crystal (scales up cleanly during 'sibling' mode)
  const siblingGroup = new THREE.Group();
  siblingGroup.position.set(5.75, 1.85, 0.65);
  siblingGroup.scale.setScalar(0.001);
  scene.add(siblingGroup);

  const siblingSlab = new THREE.Mesh(
    createRoundedSlabGeometry(1.95, 0.34, 1.35, 0.16),
    new THREE.MeshPhysicalMaterial({
      color: 0x3b82f6,
      emissive: 0x1d4ed8,
      emissiveIntensity: 0.75,
      metalness: 0.25,
      roughness: 0.12,
      transmission: 0.45,
      transparent: true,
      opacity: 0.92,
      clearcoat: 1.0
    })
  );
  siblingGroup.add(siblingSlab);

  // =========================================================================
  // 3D LUMINOUS FIBER-OPTIC TUBE CONDUITS + STREAMING LIGHT BEADS
  // =========================================================================
  const conduits = [];

  function addConduit(id, points, colorHex, count = 3, speed = 0.36, tubeRadius = 0.026) {
    const curve = new THREE.CatmullRomCurve3(points.map(p => new THREE.Vector3(p[0], p[1], p[2])));
    const tubeGeo = new THREE.TubeGeometry(curve, 44, tubeRadius, 10, false);
    const tubeMat = new THREE.MeshBasicMaterial({
      color: colorHex,
      transparent: true,
      opacity: 0.26
    });
    const tube = new THREE.Mesh(tubeGeo, tubeMat);
    scene.add(tube);

    const beads = [];
    const beadGeo = new THREE.SphereGeometry(tubeRadius * 2.5, 12, 12);
    const beadMat = new THREE.MeshBasicMaterial({ color: colorHex });
    for (let i = 0; i < count; i++) {
      const m = new THREE.Mesh(beadGeo, beadMat);
      scene.add(m);
      beads.push({ mesh: m, offset: i / count });
    }
    const rec = { id, curve, tube, tubeMat, beads, speed, reverse: false, active: true };
    conduits.push(rec);
    return rec;
  }

  const cBrowserHub = addConduit('browser_hub', [[0, 2.2, 0], [0, 1.3, 0], [0, 0.45, 0]], 0x93c5fd, 3, 0.55, 0.03);
  const cHubRust = addConduit('hub_rust', [[0, 0.08, 0], [0, -0.85, 0], [0, -1.72, 0]], 0xff9f5a, 3, 0.62, 0.032);
  const cHubGpu1 = addConduit('hub_gpu1', [[2.2, 0.28, -0.4], [3.35, 0.95, -0.95], [4.55, 0.32, -1.45]], 0x34d399, 3, 0.42, 0.028);
  const cHubGpu2 = addConduit('hub_gpu2', [[2.2, 0.15, 0.6], [3.35, -0.25, 1.3], [4.5, -1.25, 1.85]], 0x60a5fa, 2, 0.34, 0.024);
  const cHubSibling = addConduit('hub_sibling', [[2.2, 0.4, 0.2], [3.85, 1.65, 0.45], [4.85, 1.85, 0.62]], 0x60a5fa, 3, 0.58, 0.028);
  const cHubStap = addConduit('hub_stap', [[-2.2, 0.18, -0.4], [-3.75, -0.05, -1.0], [-4.3, -0.88, -1.45]], 0xfbbf24, 2, 0.34, 0.024);
  const cMcpHub = addConduit('mcp_hub', [[-4.15, 1.32, 1.2], [-3.1, 1.15, 0.85], [-2.2, 0.38, 0.45]], 0xf4f6f9, 3, 0.48, 0.026);

  // =========================================================================
  // PROJECTED FROSTED HTML CALLOUT PINS (ZERO OVERLAP + FOCUS DIMMING)
  // =========================================================================
  const PIN_SPECS = [
    { id: 'browser', pos: new THREE.Vector3(0, 2.75, 0), dot: '#f4f6f9', title: 'BROWSER COCKPIT', sub: '60 FPS · Uint8Array WS' },
    { id: 'hub', pos: new THREE.Vector3(0, 0.82, 0), dot: '#60a5fa', title: 'HUB + ORBITSWITCH', sub: 'orbitterm-router/1.0' },
    { id: 'rust', pos: new THREE.Vector3(0, -2.55, 1.1), dot: '#e8833a', title: 'RUST PTY CORE', sub: 'DETACHED · 1 MiB RING' },
    { id: 'gpu1', pos: new THREE.Vector3(5.6, 0.88, -1.55), dot: '#34d399', title: 'agent://gpu01/1', sub: 'A100 · READY · #pytorch' },
    { id: 'sibling', pos: new THREE.Vector3(5.75, 2.38, 0.65), dot: '#60a5fa', title: 'SIBLING SHELL #2', sub: 'SAME CWD · torchrun' },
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
  // CAMERA PRESETS & ORBIT DRAG CONTROLLER
  // =========================================================================
  const PRESETS = {
    overview: {
      theta: 0.18, phi: 0.34, radius: 15.2, lookAt: [0.1, 0.1, 0],
      focus: ['browser', 'hub', 'rust', 'gpu1', 'gpu2', 'stap', 'mcp']
    },
    restart: {
      theta: -0.22, phi: 0.22, radius: 10.6, lookAt: [0, -0.45, 0],
      focus: ['browser', 'hub', 'rust']
    },
    switch: {
      theta: 0.28, phi: 0.42, radius: 14.6, lookAt: [0.3, 0.2, 0],
      focus: ['mcp', 'hub', 'gpu1', 'gpu2', 'stap']
    },
    sibling: {
      theta: -0.26, phi: 0.28, radius: 11.4, lookAt: [3.2, 0.75, -0.35],
      focus: ['hub', 'gpu1', 'sibling']
    },
    nat: {
      theta: 0.48, phi: 0.25, radius: 13.4, lookAt: [2.4, -0.1, 0.15],
      focus: ['hub', 'fw', 'gpu1', 'gpu2']
    }
  };

  let activeScene = 'overview';
  let sceneAge = 0;
  let userDragged = false;
  let dragging = false;
  let lastX = 0, lastY = 0;

  const cur = { theta: 0.18, phi: 0.34, radius: 15.2, lx: 0.1, ly: 0.1, lz: 0 };
  const tgt = { theta: 0.18, phi: 0.34, radius: 15.2, lx: 0.1, ly: 0.1, lz: 0 };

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
    camera.fov = camera.aspect < 1.15 ? 46 : 36;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
  }
  handleResize();
  window.addEventListener('resize', handleResize);

  const tmpVec = new THREE.Vector3();
  let prevMs = performance.now();

  function animate(nowMs) {
    const t = nowMs * 0.001;
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - prevMs) * 0.001));
    prevMs = nowMs;
    sceneAge += dt;

    // Smoothly interpolate spherical camera orbit
    const idleTheta = userDragged ? 0 : Math.sin(t * 0.25) * 0.07;
    cur.theta += (tgt.theta + idleTheta - cur.theta) * 0.07;
    cur.phi += (tgt.phi - cur.phi) * 0.07;
    cur.radius += (tgt.radius - cur.radius) * 0.07;
    cur.lx += (tgt.lx - cur.lx) * 0.07;
    cur.ly += (tgt.ly - cur.ly) * 0.07;
    cur.lz += (tgt.lz - cur.lz) * 0.07;

    const rHoriz = cur.radius * Math.cos(cur.phi);
    camera.position.set(
      cur.lx + rHoriz * Math.sin(cur.theta),
      cur.ly + cur.radius * Math.sin(cur.phi),
      cur.lz + rHoriz * Math.cos(cur.theta)
    );
    camera.lookAt(cur.lx, cur.ly, cur.lz);

    // Subtle organic hardware motion
    switchRing.rotation.z = t * 0.65;
    switchHex.rotation.y = -t * 0.5;
    agentCores.forEach((c, idx) => {
      c.rotation.y = t * 1.1 + idx;
      c.position.y = 0.56 + Math.sin(t * 2.2 + idx * 1.7) * 0.06;
    });

    // Scene 02: Zero-Loss Restart Survival animation (starts immediately on click)
    const rebootPhase = (sceneAge % 4.6) / 4.6;
    const isRebooting = activeScene === 'restart' && rebootPhase > 0.1 && rebootPhase < 0.65;
    if (isRebooting) {
      const pulse = 0.5 + 0.5 * Math.sin(t * 10);
      hubGlassMat.color.setHex(0x521d24);
      hubGlassMat.emissive.setHex(0xb91c1c);
      hubGlassMat.emissiveIntensity = 0.45 + pulse * 0.55;
      switchRingMat.emissive.setHex(0xf59e0b);
      hubGroup.position.y = 0.25 + 0.14;
      cBrowserHub.active = false;
      cHubRust.active = false;
      pinEls.hub.titleEl.textContent = 'HUB REBOOTING (Ctrl+C)';
      pinEls.hub.subEl.textContent = 'DETACHED · ZERO KILL';
      pinEls.rust.subEl.textContent = 'SURVIVING · 3 AGENTS ALIVE';
    } else {
      hubGlassMat.color.setHex(0x22324d);
      hubGlassMat.emissive.setHex(0x102242);
      hubGlassMat.emissiveIntensity = activeScene === 'switch' ? 0.95 : 0.48;
      switchRingMat.emissive.setHex(0x3b82f6);
      hubGroup.position.y += (0.25 - hubGroup.position.y) * 0.1;
      cBrowserHub.active = true;
      cHubRust.active = true;
      pinEls.hub.titleEl.textContent = 'HUB + ORBITSWITCH';
      pinEls.hub.subEl.textContent = 'orbitterm-router/1.0';
      pinEls.rust.subEl.textContent = 'DETACHED · 1 MiB RING';
    }

    // Scene 03: Lease Halo on gpu01
    const haloTarget = activeScene === 'switch' ? 0.85 : 0.0;
    leaseHaloMat.opacity += (haloTarget - leaseHaloMat.opacity) * 0.09;
    leaseHalo.rotation.z = t * 0.9;
    pinEls.gpu1.subEl.textContent =
      activeScene === 'switch' ? 'LEASED (409) · A100 READY' : 'A100 · READY · #pytorch';

    // Scene 04: Sibling Shell Crystal Spawn
    const sibScaleTarget = activeScene === 'sibling' ? 1.0 : 0.001;
    const nextSibScale = siblingGroup.scale.x + (sibScaleTarget - siblingGroup.scale.x) * 0.1;
    siblingGroup.scale.setScalar(nextSibScale);
    siblingGroup.visible = nextSibScale > 0.02;
    cHubSibling.active = activeScene === 'sibling';

    // Scene 05: NAT / Firewall emphasis & outbound packet direction
    const fwTargetOpacity = activeScene === 'nat' ? 0.24 : 0.07;
    fwGlassMat.opacity += (fwTargetOpacity - fwGlassMat.opacity) * 0.09;
    fwEdgeMat.opacity = activeScene === 'nat' ? 0.85 : 0.25;
    cHubGpu1.reverse = activeScene === 'nat';
    cHubGpu2.reverse = activeScene === 'nat';
    cHubGpu1.speed = activeScene === 'switch' ? 0.68 : 0.42;

    // Update all fiber-optic conduits & streaming light beads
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
      if (ps.id === 'sibling' && activeScene !== 'sibling') {
        rec.el.style.opacity = '0';
        continue;
      }
      if (ps.id === 'fw' && activeScene !== 'nat' && activeScene !== 'overview') {
        rec.el.style.opacity = '0';
        continue;
      }
      tmpVec.copy(ps.pos).project(camera);
      if (tmpVec.z > 1) {
        rec.el.style.opacity = '0';
        continue;
      }
      const sx = (tmpVec.x * 0.5 + 0.5) * rect.width;
      const sy = (-tmpVec.y * 0.5 + 0.5) * rect.height;
      rec.el.style.transform = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0) translate(-50%, -100%)`;

      const inFocus = presetFocus.has(ps.id);
      rec.el.classList.toggle('is-focus', inFocus && activeScene !== 'overview');
      rec.el.classList.toggle('is-dim', !inFocus);
      rec.el.style.opacity = inFocus ? '1' : '0.28';
    }

    requestAnimationFrame(animate);
  }

  requestAnimationFrame(animate);
  return { setSceneMode, resetCamera };
}
