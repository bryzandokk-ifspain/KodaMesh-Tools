import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

/* ====== AJUSTES (cámbialos si hace falta) ====== */
const MODEL_URL  = 'assets/models/character.glb';
const MODEL_FLIP = true;    // tu modelo mira hacia -Z en el .glb, por eso se gira 180°
const NECK_PART  = 'torso'; // la cabeza gira desde la parte de arriba de esta pieza
const HEAD_NAME  = 'head';  // se busca sin importar mayúsculas (Head, head, Head.001...)
const MAX_YAW    = 0.9;     // límite de giro de cabeza (radianes)
const MAX_PITCH  = 0.5;     // límite arriba/abajo
const FOLLOW     = 0.08;    // suavidad (menor = más lento)
const BODY_FILL  = 0.5;     // 0 = más sombreado · 1 = textura plana sin luz
const PITCH_SIGN = MODEL_FLIP ? -1 : 1; // arriba/abajo según hacia dónde mire el modelo

/* ====== CLICK: levantar el brazo con la espada ====== */
const ARM_NAME       = 'rightarm'; // pieza del brazo (Right Arm)
const SWORD_NAME     = 'sword1';   // la espada (Sword1) se une al brazo automáticamente
const ARM_MIN_RAISE  = 55;         // grados que sube con 1 click
const ARM_MAX_RAISE  = 140;        // grados máximos con muchos clicks seguidos
const ARM_MAX_COMBO  = 12;         // clicks seguidos para llegar al máximo
const ARM_HOLD       = 0;          // pausa arriba antes de bajar (0 = baja apenas llega)
const ARM_DOWN_TIME  = 0.3;        // segundos que tarda en bajar
const COMBO_WINDOW   = 0.8;        // segundos sin click antes de que el combo empiece a bajar
const ARM_SIGN       = MODEL_FLIP ? 1 : -1; // si el brazo sube hacia atrás, cambia el signo

// Piezas que se muestran (el resto del archivo —cabezas extra, formas del rig— se descarta)
const KEEP_PARTS = new Set(['head', 'torso', 'rightarm', 'leftarm', 'rightleg', 'leftleg', SWORD_NAME]);
const keyOf = (o) => o.name.toLowerCase().replace(/[\s_.]+/g, '');

const canvas = document.getElementById('hero-canvas');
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

  let head = null, headBase = null, neckPivot = null;
  let shoulder = null, shoulderBase = null;
  const mouse = { x: 0, y: 0 };
  let spin = 0, targetSpin = 0, dragging = false;
  let lightAngle = 0, lightY = 5.2;
  const angleEl = document.getElementById('hero-angle');
  const hintEl = angleEl && angleEl.parentElement;
  if (hintEl && !/Click/i.test(hintEl.textContent)) hintEl.insertBefore(document.createTextNode('Click to swing · '), hintEl.firstChild);

  new GLTFLoader().load(MODEL_URL, (gltf) => {
    const model = gltf.scene;
    if (MODEL_FLIP) model.rotation.y = Math.PI;
    model.updateMatrixWorld(true);

    // Quitar todo lo que no sea el personaje (Man Head, Woman Head, Head.001, formas del rig...)
    for (const child of [...model.children]) {
      if (!KEEP_PARTS.has(keyOf(child))) model.remove(child);
    }
    // La espada va unida al brazo (si no lo estuviera ya) y no cuenta para el tamaño del personaje
    let armNode = null, sword = null;
    model.traverse((o) => {
      const k = keyOf(o);
      if (!armNode && k === ARM_NAME) armNode = o;
      if (!sword && k === SWORD_NAME) sword = o;
    });
    if (armNode && sword && sword.parent !== armNode) armNode.attach(sword);
    if (sword) sword.traverse((o) => (o.userData.noBounds = true));

    // Materiales sólidos y limpios: sin brillos, sin auto-sombras, textura fiel
    const maxAniso = renderer.capabilities.getMaxAnisotropy();
    const box = new THREE.Box3();
    model.traverse((o) => {
      if (o.isMesh && o.geometry) {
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

      }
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
    // Baja ligeramente el modelo (-0.018) para que asiente firme sobre el círculo sin verse flotando
    model.position.y -= (scaledBox.min.y + 0.006);
    pivot.add(model);

    // Buscar la cabeza (y el torso) por nombre
    let torso = null;
    model.traverse((o) => {
      const n = o.name.toLowerCase();
      if (!head && keyOf(o) === HEAD_NAME) head = o;
      if (!torso && n.startsWith(NECK_PART)) torso = o;
    });

    if (!head) {
      console.warn('[KodaMesh] No encontré un objeto llamado "Head" en el .glb');
    } else if (!head.isBone) {
      model.updateMatrixWorld(true);
      const headBox = expandByRealVertices(new THREE.Box3(), head);
      const neckWorld = new THREE.Vector3();
      if (torso) {
        const tb = expandByRealVertices(new THREE.Box3(), torso);
        neckWorld.set((tb.min.x + tb.max.x) / 2, tb.max.y, (tb.min.z + tb.max.z) / 2);
      } else {
        neckWorld.set((headBox.min.x + headBox.max.x) / 2, headBox.min.y, (headBox.min.z + headBox.max.z) / 2);
      }
      neckPivot = new THREE.Group();
      model.add(neckPivot);
      neckPivot.position.copy(model.worldToLocal(neckWorld));
      neckPivot.updateMatrixWorld(true);
      neckPivot.attach(head);
      head = neckPivot;
    }
    if (head) headBase = head.quaternion.clone();

    // Pivote en el hombro: el brazo (con la espada) gira desde arriba, no desde los pies
    if (armNode) {
      model.updateMatrixWorld(true);
      const ab = expandByRealVertices(new THREE.Box3(), armNode, false); // solo el brazo, sin la espada
      const shoulderWorld = new THREE.Vector3((ab.min.x + ab.max.x) / 2, ab.max.y - 0.02, (ab.min.z + ab.max.z) / 2);
      shoulder = new THREE.Group();
      model.add(shoulder);
      shoulder.position.copy(model.worldToLocal(shoulderWorld));
      shoulder.updateMatrixWorld(true);
      shoulder.attach(armNode);
      shoulderBase = shoulder.quaternion.clone();
    } else {
      console.warn('[KodaMesh] No encontré "Right Arm" en el .glb');
    }

    // Encuadre ligeramente más nivelado para que se note mejor el apoyo en el suelo
    camera.position.set(0, 2.0, 9.2);
    camera.lookAt(0, 1.55, 0); // más alto = personaje más abajo en pantalla
    canvas.dataset.ready = '1';
  }, undefined, (err) => console.warn('[KodaMesh] No se pudo cargar el modelo:', err));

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
      const u = Math.min(downT / ARM_DOWN_TIME, 1);                // baja en exactamente ARM_DOWN_TIME segundos
      armAngle = downFrom * (1 - u * u * (3 - 2 * u));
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
    if (angleEl) {
      angleEl.textContent = String(Math.round(((THREE.MathUtils.radToDeg(spin) % 360) + 360) % 360)).padStart(3, '0') + '°';
    }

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

    if (head && headBase) {
      const ty = THREE.MathUtils.clamp(mouse.x * 1.2, -MAX_YAW, MAX_YAW);
      const tp = THREE.MathUtils.clamp(mouse.y * 0.8, -MAX_PITCH, MAX_PITCH);
      yaw += (ty - yaw) * FOLLOW;
      pitch += (tp - pitch) * FOLLOW;
      qYaw.setFromAxisAngle(AX_Y, yaw);
      qPitch.setFromAxisAngle(AX_X, pitch * PITCH_SIGN);
      head.quaternion.copy(qYaw).multiply(qPitch).multiply(headBase);
    }
    if (shoulder && shoulderBase) {
      updateArm(dt);
      qArm.setFromAxisAngle(AX_X, armAngle * ARM_SIGN);
      shoulder.quaternion.copy(qArm).multiply(shoulderBase);
    }
    renderer.render(scene, camera);
  });
}
