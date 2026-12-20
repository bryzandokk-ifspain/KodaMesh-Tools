import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { MTLLoader } from 'three/addons/loaders/MTLLoader.js';

/* ====== AJUSTES (OPEN SOURCE PASOS) ====== */
const MODEL_FLIP = true;    // tu modelo mira hacia -Z en el .glb, por eso se gira 180°
const NECK_PART  = 'torso'; // la cabeza gira desde la parte de arriba de esta pieza
const HEAD_NAME  = 'head';  // se busca sin importar mayúsculas (Head, head, Head.001...)
const MAX_YAW    = 0.9;     // límite de giro de cabeza (radianes)
const MAX_PITCH  = 0.5;     // límite arriba/abajo
const FOLLOW     = 0.08;    // suavidad (menor = más lento)
const BODY_FILL  = 0.5;     // 0 = más sombreado · 1 = textura plana sin luz
const PITCH_SIGN = MODEL_FLIP ? -1 : 1; // arriba/abajo según hacia dónde mire el modelo

/* ====== ESPADAS: cada una es un .glb distinto con su propia espada ====== */
// La primera es la que aparece seleccionada al entrar.
const SKINS = [
  { id: 'sword1', label: 'Sword 1', model: 'assets/models/character.glb',  icon: 'assets/swords/Meshpart2_diff.png' },
  { id: 'sword2', label: 'Sword 2', model: 'assets/models/character1.glb', icon: 'assets/swords/Meshpart3_diff.png' },
  { id: 'sword3', label: 'Sword 3', model: 'assets/models/character2.glb', icon: 'assets/swords/Meshpart1_diff.png' }
];

/* ====== ONDA al cambiar de espada ====== */
const WAVE_COLOR  = 0x5fd8ff; // celeste
const WAVE_TIME   = 0.95;     // segundos que dura la onda
const WAVE_RADIUS = 4.4;      // hasta dónde se expande (unidades del suelo)

/* ====== CLICK: levantar el brazo con la espada ====== */
const ARM_NAME       = 'rightarm'; // pieza del brazo (Right Arm)
const ARM_MIN_RAISE  = 55;         // grados que sube con 1 click
const ARM_MAX_RAISE  = 140;        // grados máximos con muchos clicks seguidos
const ARM_MAX_COMBO  = 12;         // clicks seguidos para llegar al máximo
const ARM_HOLD       = 0;          // pausa arriba antes de bajar (0 = baja apenas llega)
const ARM_DOWN_TIME  = 0.3;        // segundos que tarda en bajar
const COMBO_WINDOW   = 0.8;        // segundos sin click antes de que el combo empiece a bajar
const ARM_SIGN       = MODEL_FLIP ? 1 : -1; // si el brazo sube hacia atrás, cambia el signo

// Piezas que se muestran (el resto del archivo —cabezas extra, formas del rig— se descarta)
const KEEP_PARTS = new Set(['head', 'torso', 'rightarm', 'leftarm', 'rightleg', 'leftleg']);
const keyOf = (o) => o.name.toLowerCase().replace(/[\s_.]+/g, '');
const isSwordKey = (k) => /^sword\d*$/.test(k);   // Sword1, Sword2, Sword3...
const keepKey = (k) => KEEP_PARTS.has(k) || isSwordKey(k);

const canvas = typeof document !== 'undefined' ? document.getElementById('hero-canvas') : null;
if (canvas) init();

function createShadowTexture() {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(128, 128, 10, 128, 128, 120);
  g.addColorStop(0, 'rgba(0, 0, 0, 0.85)');
  g.addColorStop(0.45, 'rgba(0, 0, 0, 0.42)');
  g.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 256, 256);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createFloorGlowTexture() {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 512;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(256, 256, 16, 256, 256, 250);
  g.addColorStop(0, 'rgba(255, 240, 200, 0.14)');
  g.addColorStop(0.4, 'rgba(210, 195, 160, 0.06)');
  g.addColorStop(0.75, 'rgba(77, 141, 255, 0.03)');
  g.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 512, 512);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// Caja real del modelo a partir de los vértices.
// (Box3.setFromObject cuenta los shape keys de piernas/brazos y agranda la caja: el personaje "flotaba")
const _v = new THREE.Vector3();
function expandByRealVertices(box, root, deep = true) {
  root.updateMatrixWorld(true);
  const add = (o) => {
    if (!o.isMesh || !o.geometry || o.userData.noBounds) return;
    const pos = o.geometry.attributes.position;
    if (!pos) return;
    for (let i = 0; i < pos.count; i++) {
      _v.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld);
      box.expandByPoint(_v);
    }
  };
  if (deep) root.traverse(add); else add(root);   // deep=false: solo esa pieza, sin sus hijos
  return box;
}

// Prepara un personaje (.glb) listo para mostrar: limpia piezas, une la espada al brazo,
// materiales sólidos, tamaño, y pivotes del cuello y del hombro.
export function buildCharacter(gltf, maxAniso = 8) {
  const model = gltf.scene;
  if (MODEL_FLIP) model.rotation.y = Math.PI;
  model.updateMatrixWorld(true);

  // Quitar todo lo que no sea el personaje (Man Head, Woman Head, Head.001, formas del rig...)
  for (const child of [...model.children]) {
    if (!keepKey(keyOf(child))) model.remove(child);
  }
  // La espada se une al brazo (si no lo estuviera ya) y no cuenta para el tamaño del personaje
  let armNode = null, sword = null;
  model.traverse((o) => {
    const k = keyOf(o);
    if (!armNode && k === ARM_NAME) armNode = o;
    if (!sword && isSwordKey(k)) sword = o;
  });
  if (armNode && sword && sword.parent !== armNode) armNode.attach(sword);
  if (sword) sword.traverse((o) => (o.userData.noBounds = true));
  if (!sword) console.warn('[KodaMesh] No encontré la espada (Sword1/Sword2/Sword3...) en el .glb');

  // Materiales sólidos y limpios: sin brillos, sin auto-sombras, textura fiel
  const box = new THREE.Box3();
  model.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    o.castShadow = true;        // proyecta sombra al suelo...
    o.receiveShadow = false;    // ...pero NO sobre sí mismo (eso causaba las manchas)

    const isHead = keyOf(o) === HEAD_NAME || (o.parent && keyOf(o.parent) === HEAD_NAME);
    const isSword = sword && (o === sword || o.parent === sword);
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    mats.forEach((m) => {
      if (!m) return;
      m.transparent = false;
      m.opacity = 1;
      m.depthWrite = true;
      m.depthTest = true;
      m.alphaTest = 0.5;                                  // recorte limpio, sin semitransparencias
      m.side = (isHead || isSword) ? THREE.DoubleSide : THREE.FrontSide; // doble cara en pelo/lentes/espada
      if ('metalness' in m) m.metalness = 0;
      if ('roughness' in m) m.roughness = 1;               // sin brillos
      if ('specularIntensity' in m) m.specularIntensity = 0; // quita el KHR_materials_specular
      if (m.map) {
        m.map.anisotropy = maxAniso;
        m.emissive = new THREE.Color(0xffffff);            // la propia textura da el "relleno" de luz
        m.emissiveMap = m.map;
        m.emissiveIntensity = BODY_FILL;
      }
      m.needsUpdate = true;
    });
  });
  expandByRealVertices(box, model);

  const size = box.getSize(new THREE.Vector3());
  const scale = 2.05 / (size.y || 1);
  model.scale.multiplyScalar(scale);
  model.updateMatrixWorld(true);

  const scaledBox = expandByRealVertices(new THREE.Box3(), model);
  const c = scaledBox.getCenter(new THREE.Vector3());
  model.position.x -= c.x;
  model.position.z -= c.z;
  model.position.y -= (scaledBox.min.y + 0.006);   // pies justo sobre el suelo
  model.updateMatrixWorld(true);

  const out = { model, head: null, headBase: null, shoulder: null, shoulderBase: null };

  // Cabeza: pivote en el cuello (arriba del torso)
  let head = null, torso = null;
  model.traverse((o) => {
    if (!head && keyOf(o) === HEAD_NAME) head = o;
    if (!torso && o.name.toLowerCase().startsWith(NECK_PART)) torso = o;
  });
  if (!head) {
    console.warn('[KodaMesh] No encontré un objeto llamado "Head" en el .glb');
  } else if (!head.isBone) {
    const headBox = expandByRealVertices(new THREE.Box3(), head);
    const neckWorld = new THREE.Vector3();
    if (torso) {
      const tb = expandByRealVertices(new THREE.Box3(), torso);
      neckWorld.set((tb.min.x + tb.max.x) / 2, tb.max.y, (tb.min.z + tb.max.z) / 2);
    } else {
      neckWorld.set((headBox.min.x + headBox.max.x) / 2, headBox.min.y, (headBox.min.z + headBox.max.z) / 2);
    }
    const neckPivot = new THREE.Group();
    model.add(neckPivot);
    neckPivot.position.copy(model.worldToLocal(neckWorld));
    neckPivot.updateMatrixWorld(true);
    neckPivot.attach(head);
    head = neckPivot;
  }
  if (head) { out.head = head; out.headBase = head.quaternion.clone(); }

  // Hombro: el brazo (con la espada) gira desde arriba, no desde los pies
  if (armNode) {
    model.updateMatrixWorld(true);
    const ab = expandByRealVertices(new THREE.Box3(), armNode, false); // solo el brazo, sin la espada
    const shoulderWorld = new THREE.Vector3((ab.min.x + ab.max.x) / 2, ab.max.y - 0.02, (ab.min.z + ab.max.z) / 2);
    const shoulder = new THREE.Group();
    model.add(shoulder);
    shoulder.position.copy(model.worldToLocal(shoulderWorld));
    shoulder.updateMatrixWorld(true);
    shoulder.attach(armNode);
    out.shoulder = shoulder;
    out.shoulderBase = shoulder.quaternion.clone();
  } else {
    console.warn('[KodaMesh] No encontré "Right Arm" en el .glb');
  }
  out.sword = sword;
  return out;
}

function createWaveTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 512;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(256, 256, 0, 256, 256, 256);
  g.addColorStop(0.0, 'rgba(255,255,255,0)');
  g.addColorStop(0.66, 'rgba(255,255,255,0)');
  g.addColorStop(0.80, 'rgba(255,255,255,0.35)');
  g.addColorStop(0.88, 'rgba(255,255,255,1)');
  g.addColorStop(0.94, 'rgba(255,255,255,0.35)');
  g.addColorStop(1.0, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 512, 512);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// ---- Selector de espadas (se crea desde aquí: no hace falta tocar index.html ni style.css) ----
function injectPickerStyles() {
  if (document.getElementById('kodamesh-sword-picker-css')) return;
  const st = document.createElement('style');
  st.id = 'kodamesh-sword-picker-css';
  st.textContent = `
.sword-picker{position:absolute;left:50%;bottom:16px;transform:translateX(-50%);z-index:4;display:flex;align-items:center;gap:6px;padding:6px;border:1px solid rgba(255,255,255,.09);border-radius:999px;background:rgba(9,13,20,.72);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);box-shadow:0 10px 30px rgba(0,0,0,.5)}
.sword-btn{position:relative;width:48px;height:48px;padding:0;border:2px solid transparent;border-radius:50%;background:transparent;display:grid;place-items:center;cursor:pointer;transition:background .15s ease,border-color .15s ease,box-shadow .2s ease}
.sword-btn canvas,.sword-btn img{width:34px;height:34px;pointer-events:none;transition:transform .18s ease}
.sword-btn:hover{background:rgba(255,255,255,.07)}
.sword-btn:hover canvas,.sword-btn:hover img{transform:scale(1.14) rotate(-4deg)}
.sword-btn[aria-pressed="true"]{border-color:#f2f5fb;background:rgba(255,255,255,.09);box-shadow:0 0 18px rgba(95,216,255,.38)}
.sword-btn:focus-visible{outline:2px solid #5fd8ff;outline-offset:2px}
.sword-btn.loading{cursor:progress}
.sword-btn.loading canvas,.sword-btn.loading img{opacity:.35}
.sword-btn.loading::after{content:"";position:absolute;inset:6px;border-radius:50%;border:2px solid rgba(95,216,255,.9);border-top-color:transparent;animation:swordSpin .7s linear infinite}
@keyframes swordSpin{to{transform:rotate(360deg)}}
@media (max-width:820px){.sword-picker{bottom:60px}}
@media (prefers-reduced-motion:reduce){.sword-btn.loading::after{animation:none}}
.roblox-avatar-box{position:absolute;left:50%;bottom:82px;transform:translateX(-50%);z-index:5;display:flex;align-items:center;gap:6px;padding:6px 8px;border:1px solid rgba(255,255,255,.11);border-radius:999px;background:rgba(9,13,20,.76);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);box-shadow:0 8px 26px rgba(0,0,0,.45)}
.roblox-avatar-input{width:170px;padding:7px 10px;border:0;outline:0;background:transparent;color:#f2f5fb;font:inherit;font-size:12px}
.roblox-avatar-input::placeholder{color:rgba(242,245,251,.48)}
.roblox-avatar-btn{padding:7px 12px;border:0;border-radius:999px;background:#c9ba7a;color:#17140a;font:inherit;font-size:11px;font-weight:700;cursor:pointer;transition:background .15s ease,transform .15s ease}
.roblox-avatar-btn:hover:not(:disabled){background:#d8cc95;transform:translateY(-1px)}
.roblox-avatar-btn:disabled{opacity:.55;cursor:wait}
.roblox-avatar-status{position:absolute;left:50%;bottom:128px;transform:translateX(-50%);z-index:5;font-size:11px;color:#93a1b8;text-shadow:0 2px 6px rgba(0,0,0,.7);pointer-events:none;white-space:nowrap}
@media (max-width:820px){.roblox-avatar-box{bottom:122px}.roblox-avatar-input{width:138px}.roblox-avatar-status{bottom:168px}}`;
  document.head.appendChild(st);
}

// Dibuja el icono recortando el espacio vacío de la textura (la espada ocupa poco del PNG de 1024px)
function makeSwordIcon(url, label) {
  const holder = document.createElement('canvas');
  holder.width = holder.height = 72;
  holder.setAttribute('role', 'img');
  holder.setAttribute('aria-label', label);
  const img = new Image();
  img.onload = () => {
    try {
      const w = img.naturalWidth, h = img.naturalHeight;
      const tmp = document.createElement('canvas');
      tmp.width = w; tmp.height = h;
      const tctx = tmp.getContext('2d', { willReadFrequently: true });
      tctx.drawImage(img, 0, 0);
      const data = tctx.getImageData(0, 0, w, h).data;
      let x0 = w, y0 = h, x1 = 0, y1 = 0;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        if (data[(y * w + x) * 4 + 3] > 24) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      }
      if (x1 <= x0 || y1 <= y0) { x0 = 0; y0 = 0; x1 = w; y1 = h; }
      const side = Math.max(x1 - x0, y1 - y0) * 1.1;
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
      const ctx = holder.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.clearRect(0, 0, 72, 72);
      ctx.drawImage(img, cx - side / 2, cy - side / 2, side, side, 0, 0, 72, 72);
    } catch (e) {
      holder.getContext('2d').drawImage(img, 0, 0, 72, 72);
    }
  };
  img.onerror = () => console.warn('[KodaMesh] No se pudo cargar el icono:', url);
  img.src = url;
  return holder;
}

function init() {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.NoToneMapping; // colores iguales a la textura (ACES oscurecía y ensuciaba)

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(28, 1, 0.1, 100);

  // Ambiente suave y equilibrado
  scene.add(new THREE.HemisphereLight(0xc9d8ff, 0x20283a, 0.9));

  // Luz principal más suave y difusa (orbita alrededor del personaje siguiendo el ratón)
  const keySpot = new THREE.SpotLight(0xfff1d6, 12, 30, Math.PI * 0.28, 0.92, 1.35);
  keySpot.position.set(0, 5.2, 3.2);
  keySpot.castShadow = true;
  keySpot.shadow.mapSize.set(2048, 2048);
  keySpot.shadow.bias = -0.0004;
  keySpot.shadow.normalBias = 0.02;
  keySpot.shadow.radius = 5;
  keySpot.target.position.set(0, 0.9, 0);
  scene.add(keySpot, keySpot.target);

  // Luz de contorno sutil (rim) para separar al personaje del fondo oscuro
  const rim = new THREE.PointLight(0x6ea3ff, 8, 14);
  rim.position.set(-2.5, 2.4, -2.8);
  scene.add(rim);

  // Suelo invisible que recibe la sombra real del personaje
  const shadowFloor = new THREE.Mesh(
    new THREE.CircleGeometry(3.2, 64),
    new THREE.ShadowMaterial({ opacity: 0.32 })
  );
  shadowFloor.rotation.x = -Math.PI / 2;
  shadowFloor.position.y = 0;
  shadowFloor.receiveShadow = true;
  scene.add(shadowFloor);

  // Halo de luz cálida en el suelo (más sutil)
  const floorGlow = new THREE.Mesh(
    new THREE.PlaneGeometry(4.2, 4.2),
    new THREE.MeshBasicMaterial({
      map: createFloorGlowTexture(),
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending
    })
  );
  floorGlow.rotation.x = -Math.PI / 2;
  floorGlow.position.y = 0.002;
  scene.add(floorGlow);

  // Plataforma con anillos
  const ringGroup = new THREE.Group();
  ringGroup.add(
    new THREE.Mesh(
      new THREE.RingGeometry(1.05, 1.08, 96),
      new THREE.MeshBasicMaterial({ color: 0xc9b97d, side: THREE.DoubleSide, transparent: true, opacity: 0.9 })
    ),
    new THREE.Mesh(
      new THREE.RingGeometry(1.6, 1.62, 96),
      new THREE.MeshBasicMaterial({ color: 0x4d8dff, side: THREE.DoubleSide, transparent: true, opacity: 0.35 })
    )
  );
  ringGroup.rotation.x = -Math.PI / 2;
  ringGroup.position.y = 0.004;
  scene.add(ringGroup);

  // Sombra de contacto firme justo debajo de las suelas
  const contactShadow = new THREE.Mesh(
    new THREE.PlaneGeometry(1.0, 1.0),
    new THREE.MeshBasicMaterial({
      map: createShadowTexture(),
      transparent: true,
      depthWrite: false,
      opacity: 0.6
    })
  );
  contactShadow.rotation.x = -Math.PI / 2;
  contactShadow.position.y = 0.001;
  scene.add(contactShadow);

  const pivot = new THREE.Group(); // gira todo el cuerpo al arrastrar
  scene.add(pivot);

  let active = null; // personaje que se está mostrando ahora (cabeza, hombro, modelo)
  const mouse = { x: 0, y: 0 };
  let spin = 0, targetSpin = 0, dragging = false;
  let lightAngle = 0, lightY = 5.2;

  // Encuadre: personaje abajo, con los pies sobre el anillo
  camera.position.set(0, 2.0, 9.2);
  camera.lookAt(0, 1.55, 0); // más alto = personaje más abajo en pantalla

  // ---- Carga de personajes: cada .glb se carga y se prepara una sola vez ----
  const maxAniso = renderer.capabilities.getMaxAnisotropy();
  const loader = new GLTFLoader();
  const characters = new Map(); // id -> Promise del personaje listo
  function getCharacter(skin) {
    if (!characters.has(skin.id)) {
      const p = new Promise((resolve, reject) => {
        loader.load(skin.model, (gltf) => resolve(buildCharacter(gltf, maxAniso)), undefined, reject);
      });
      p.catch((err) => { console.warn('[KodaMesh] No se pudo cargar', skin.model, err); characters.delete(skin.id); });
      characters.set(skin.id, p);
    }
    return characters.get(skin.id);
  }
  function mount(ch) {
    if (active) pivot.remove(active.model);
    pivot.add(ch.model);
    active = ch;
    canvas.dataset.ready = '1';
  }

  // ---- Onda celeste al cambiar de espada ----
  const waveTex = createWaveTexture();
  const waveGeo = new THREE.PlaneGeometry(2, 2);
  const waves = [];
  const waveLight = new THREE.PointLight(WAVE_COLOR, 0, 7, 2); // destello celeste sobre el personaje
  waveLight.position.set(0, 0.5, 1.3);
  scene.add(waveLight);
  let waveLightT = 99;
  function spawnWave() {
    [0, 0.13].forEach((delay, i) => {                         // dos anillos seguidos
      const mat = new THREE.MeshBasicMaterial({
        map: waveTex, color: WAVE_COLOR, transparent: true, opacity: 0, depthWrite: false,
        blending: THREE.AdditiveBlending, side: THREE.DoubleSide, toneMapped: false
      });
      const mesh = new THREE.Mesh(waveGeo, mat);
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.y = 0.012;
      mesh.scale.setScalar(0.45);
      mesh.visible = false;
      scene.add(mesh);
      waves.push({ mesh, t: -delay, strength: i === 0 ? 1 : 0.55 });
    });
    waveLightT = 0;
  }
  function updateWaves(dt) {
    for (let i = waves.length - 1; i >= 0; i--) {
      const w = waves[i];
      w.t += dt;
      if (w.t < 0) continue;
      const u = Math.min(w.t / WAVE_TIME, 1);
      const e = 1 - Math.pow(1 - u, 3);                       // arranca rápido y frena
      w.mesh.visible = true;
      w.mesh.scale.setScalar(THREE.MathUtils.lerp(0.45, WAVE_RADIUS, e));
      w.mesh.material.opacity = Math.pow(1 - u, 1.4) * w.strength;
      if (u >= 1) { scene.remove(w.mesh); w.mesh.material.dispose(); waves.splice(i, 1); }
    }
    waveLightT += dt;
    waveLight.intensity = waveLightT < 0.8 ? 14 * Math.exp(-waveLightT * 5) : 0;
  }

  // ---- Selector de espadas (debajo del personaje) ----
  injectPickerStyles();
  const host = document.getElementById('landing-layout') || canvas.parentElement;
  const picker = document.createElement('div');
  picker.className = 'sword-picker';
  picker.setAttribute('role', 'group');
  picker.setAttribute('aria-label', 'Sword');
  const buttons = [];
  let shown = -1, wanted = -1, selectToken = 0;
  const setPressed = (i) => buttons.forEach((b, k) => b.setAttribute('aria-pressed', String(k === i)));

  async function selectSkin(index, first = false) {
    if (index === wanted) return;
    wanted = index;
    const token = ++selectToken;
    const btn = buttons[index];
    setPressed(index);
    btn.classList.add('loading');
    let ch = null;
    try { ch = await getCharacter(SKINS[index]); } catch (e) { ch = null; }
    btn.classList.remove('loading');
    if (token !== selectToken) return;               // el usuario ya eligió otra espada mientras cargaba
    if (!ch) { wanted = shown; setPressed(shown); return; }
    mount(ch);
    shown = index;
    if (!first) spawnWave();                          // onda celeste en cada cambio
    if (first) {
      const idle = window.requestIdleCallback || ((f) => setTimeout(f, 600));
      idle(() => SKINS.forEach((sk) => getCharacter(sk).catch(() => {}))); // precarga las demás
    }
  }

  SKINS.forEach((skin, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sword-btn';
    b.title = skin.label;
    b.setAttribute('aria-label', skin.label);
    b.setAttribute('aria-pressed', 'false');
    b.appendChild(makeSwordIcon(skin.icon, skin.label));
    b.addEventListener('click', () => selectSkin(i));
    picker.appendChild(b);
    buttons.push(b);
  });
  host.appendChild(picker);
  selectSkin(0, true);

  // ---- Casilla de usuario / ID de Roblox (R6 o R15) ----
  const apiBase = String((window.KODAMESH_CONFIG && window.KODAMESH_CONFIG.API_BASE_URL) || '').replace(/\/$/, '');
  const avatarBox = document.createElement('form');
  avatarBox.className = 'roblox-avatar-box';
  avatarBox.setAttribute('aria-label', 'Load Roblox Avatar');

  const avatarInput = document.createElement('input');
  avatarInput.type = 'text';
  avatarInput.className = 'roblox-avatar-input';
  avatarInput.placeholder = 'Roblox user o ID';
  avatarInput.autocomplete = 'off';

  const avatarBtn = document.createElement('button');
  avatarBtn.type = 'submit';
  avatarBtn.className = 'roblox-avatar-btn';
  avatarBtn.textContent = 'Load';

  const avatarStatus = document.createElement('div');
  avatarStatus.className = 'roblox-avatar-status';

  avatarBox.append(avatarInput, avatarBtn);
  host.append(avatarBox, avatarStatus);

  let customAvatarLoaded = false;

  async function loadRobloxAvatar(query) {
    const q = String(query || '').trim();
    if (!q) return;
    avatarBtn.disabled = true;
    avatarStatus.textContent = 'Buscando avatar de Roblox...';

    try {
      const endpoint = `${apiBase}/api/roblox-avatar?q=${encodeURIComponent(q)}`;
      const res = await fetch(endpoint);
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'No se pudo cargar el usuario.');
      }
      if (!data.model || !data.model.obj) {
        let appliedFallback = false;
        if (data.headshotUrl && active && active.model) {
          try {
            const texLoader = new THREE.TextureLoader();
            texLoader.setCrossOrigin('anonymous');
            const tex = await texLoader.loadAsync(data.headshotUrl);
            tex.colorSpace = THREE.SRGBColorSpace;
            tex.anisotropy = maxAniso;
            active.model.traverse((o) => {
              if (!o.isMesh) return;
              const k = keyOf(o);
              const isHeadMesh = k === HEAD_NAME || (o.parent && keyOf(o.parent) === HEAD_NAME);
              if (!isHeadMesh) return;
              const mats = Array.isArray(o.material) ? o.material : [o.material];
              mats.forEach((m) => {
                if (!m) return;
                m.map = tex;
                m.emissive = new THREE.Color(0xffffff);
                m.emissiveMap = tex;
                m.emissiveIntensity = BODY_FILL;
                m.needsUpdate = true;
              });
            });
            appliedFallback = true;
          } catch (_) {
            appliedFallback = false;
          }
        }
        if (data.headshotUrl && avatarBox.parentElement) {
          let preview = document.getElementById('roblox-avatar-preview');
          if (!preview) {
            preview = document.createElement('img');
            preview.id = 'roblox-avatar-preview';
            preview.style.cssText = 'position:absolute;left:50%;bottom:154px;transform:translateX(-50%);width:64px;height:64px;border-radius:14px;border:1px solid rgba(201,186,122,.5);box-shadow:0 8px 24px rgba(0,0,0,.55);z-index:5;object-fit:cover;background:#0d1219';
            host.appendChild(preview);
          }
          preview.src = data.headshotUrl;
          preview.alt = data.displayName || q;
        }
        spawnWave();
        avatarStatus.textContent = appliedFallback
          ? `${data.displayName || q} (modo 2D/3D base — 403 en Roblox 3D)`
          : (data.notice || 'Roblox 3D bloqueado (403).');
        setTimeout(() => { avatarStatus.textContent = ''; }, 3500);
        return;
      }

      avatarStatus.textContent = `Cargando 3D de ${data.displayName || q}...`;

      const mtlLoader = new MTLLoader();
      mtlLoader.setResourcePath(`${apiBase}/api/roblox-cdn/`);
      const materials = data.model.mtl
        ? await mtlLoader.loadAsync(`${apiBase}/api/roblox-cdn/${data.model.mtl}`)
        : null;
      if (materials) materials.preload();

      const objLoader = new OBJLoader();
      if (materials) objLoader.setMaterials(materials);
      const obj = await objLoader.loadAsync(`${apiBase}/api/roblox-cdn/${data.model.obj}`);

      // Normalize materials and size to match the KodaMesh stage
      obj.traverse((o) => {
        if (!o.isMesh) return;
        o.castShadow = true;
        o.receiveShadow = false;
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        mats.forEach((m) => {
          if (!m) return;
          m.side = THREE.DoubleSide;
          if ('metalness' in m) m.metalness = 0;
          if ('roughness' in m) m.roughness = 1;
          if (m.map) {
            m.map.anisotropy = maxAniso;
            m.emissive = new THREE.Color(0xffffff);
            m.emissiveMap = m.map;
            m.emissiveIntensity = BODY_FILL;
          }
          m.needsUpdate = true;
        });
      });

      const box = new THREE.Box3().setFromObject(obj);
      const size = box.getSize(new THREE.Vector3());
      const scale = 2.05 / (size.y || 1);
      obj.scale.multiplyScalar(scale);
      obj.updateMatrixWorld(true);

      const scaledBox = new THREE.Box3().setFromObject(obj);
      const c = scaledBox.getCenter(new THREE.Vector3());
      obj.position.x -= c.x;
      obj.position.z -= c.z;
      obj.position.y -= (scaledBox.min.y + 0.006);

      // Attach current sword to Right Arm (or fallback to right side pivot)
      const currentSword = active && active.sword ? active.sword.clone() : null;
      if (currentSword) {
        currentSword.position.set(0.65, 0.95, 0.35);
        obj.add(currentSword);
      }

      // Build shoulder pivot for click swing animation
      const shoulder = new THREE.Group();
      shoulder.position.set(0, 1.35, 0);
      obj.add(shoulder);

      mount({
        model: obj,
        head: null,
        headBase: null,
        shoulder,
        shoulderBase: shoulder.quaternion.clone(),
        sword: currentSword
      });
      customAvatarLoaded = true;
      spawnWave();
      avatarStatus.textContent = `${data.displayName || q} listo`;
      setTimeout(() => { if (customAvatarLoaded) avatarStatus.textContent = ''; }, 2500);
    } catch (err) {
      avatarStatus.textContent = err.message || 'Error cargando avatar.';
    } finally {
      avatarBtn.disabled = false;
    }
  }

  avatarBox.addEventListener('submit', (e) => {
    e.preventDefault();
    loadRobloxAvatar(avatarInput.value);
  });


  addEventListener('pointermove', (e) => {
    const r = canvas.getBoundingClientRect();
    mouse.x = THREE.MathUtils.clamp(((e.clientX - (r.left + r.width / 2)) / (innerWidth / 2)), -1, 1);
    mouse.y = THREE.MathUtils.clamp(((e.clientY - (r.top + r.height * 0.45)) / (innerHeight / 2)), -1, 1);
    if (dragging) targetSpin += e.movementX * 0.01;
  });
  // Click izquierdo: sube el brazo. Más clicks seguidos = más rápido y más alto
  let armAngle = 0, armTarget = 0, combo = 0, comboIdle = 0;
  let armPhase = 'idle', armTopTime = 0, downFrom = 0, downT = 0;  // idle | up | down
  const lerp = THREE.MathUtils.lerp;
  function swingClick() {
    combo = Math.min(combo + 1, ARM_MAX_COMBO);
    comboIdle = 0;
    const k = (combo - 1) / (ARM_MAX_COMBO - 1);                 // 0 con el primer click, 1 con el combo máximo
    armTarget = THREE.MathUtils.degToRad(lerp(ARM_MIN_RAISE, ARM_MAX_RAISE, k));
    armPhase = 'up';                                               // sube (aunque esté bajando: continúa desde donde está)
    armTopTime = 0;
  }
  function updateArm(dt) {
    comboIdle += dt;
    if (comboIdle > COMBO_WINDOW) combo = Math.max(0, combo - dt * 6);

    if (armPhase === 'up') {
      const k = combo / ARM_MAX_COMBO;
      const rate = lerp(12, 36, k);                                // subida: más rápida con el combo
      armAngle += (armTarget - armAngle) * (1 - Math.exp(-rate * dt));
      if (armAngle >= armTarget * 0.9) {                           // ya llegó arriba
        armTopTime += dt;
        if (armTopTime >= ARM_HOLD) {
          armPhase = 'down'; downFrom = armAngle; downT = 0;       // y baja enseguida
        }
      }
    } else if (armPhase === 'down') {
      downT += dt;
      const u = Math.min(downT / ARM_DOWN_TIME, 1);                // baja con rebote hacia abajo
      const easeOutBounce = (t) => {
        const n1 = 7.5625, d1 = 2.75;
        if (t < 1 / d1) return n1 * t * t;
        if (t < 2 / d1) return n1 * (t -= 1.5 / d1) * t + 0.75;
        if (t < 2.5 / d1) return n1 * (t -= 2.25 / d1) * t + 0.9375;
        return n1 * (t -= 2.625 / d1) * t + 0.984375;
      };
      armAngle = downFrom * (1 - easeOutBounce(u));
      if (u >= 1) { armAngle = 0; armPhase = 'idle'; }
    }
  }
  canvas.addEventListener('pointerdown', (e) => {
    dragging = true;
    if (e.button === 0) swingClick();                              // 0 = click izquierdo (o toque)
  });
  addEventListener('pointerup', () => (dragging = false));
  addEventListener('pointercancel', () => (dragging = false));

  function resize() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  addEventListener('resize', resize);
  new ResizeObserver(resize).observe(canvas);
  resize();

  const qYaw = new THREE.Quaternion(), qPitch = new THREE.Quaternion(), qArm = new THREE.Quaternion();
  const AX_Y = new THREE.Vector3(0, 1, 0), AX_X = new THREE.Vector3(1, 0, 0);
  let yaw = 0, pitch = 0;
  let lastT = performance.now();

  renderer.setAnimationLoop(() => {
    if (!canvas.clientWidth) return;
    const now = performance.now();
    const dt = Math.min((now - lastT) / 1000, 0.05);
    lastT = now;
    spin += (targetSpin - spin) * 0.1;
    pivot.rotation.y = spin;

    // Luz que orbita alrededor del personaje siguiendo el ratón
    const targetLightAngle = mouse.x * 1.15;
    const targetLightY = 5.2 - mouse.y * 0.85;
    lightAngle += (targetLightAngle - lightAngle) * FOLLOW;
    lightY += (targetLightY - lightY) * FOLLOW;
    const orbitRadius = 3.6;
    keySpot.position.set(
      Math.sin(lightAngle) * orbitRadius,
      Math.max(3.6, lightY),
      Math.cos(lightAngle) * orbitRadius
    );
    keySpot.target.position.set(0, 0.9, 0);

    // El halo del suelo acompaña suavemente la dirección del foco
    floorGlow.position.x = Math.sin(lightAngle) * 0.35;
    floorGlow.position.z = Math.cos(lightAngle) * 0.25;

    const head = active && active.head, headBase = active && active.headBase;
    if (head && headBase) {
      const ty = THREE.MathUtils.clamp(mouse.x * 1.2, -MAX_YAW, MAX_YAW);
      const tp = THREE.MathUtils.clamp(mouse.y * 0.8, -MAX_PITCH, MAX_PITCH);
      yaw += (ty - yaw) * FOLLOW;
      pitch += (tp - pitch) * FOLLOW;
      qYaw.setFromAxisAngle(AX_Y, yaw);
      qPitch.setFromAxisAngle(AX_X, pitch * PITCH_SIGN);
      head.quaternion.copy(qYaw).multiply(qPitch).multiply(headBase);
    }
    const shoulder = active && active.shoulder, shoulderBase = active && active.shoulderBase;
    if (shoulder && shoulderBase) {
      updateArm(dt);
      qArm.setFromAxisAngle(AX_X, armAngle * ARM_SIGN);
      shoulder.quaternion.copy(qArm).multiply(shoulderBase);
    }
    updateWaves(dt);
    renderer.render(scene, camera);
  });
}
