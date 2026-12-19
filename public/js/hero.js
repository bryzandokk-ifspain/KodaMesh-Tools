import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

/* ====== AJUSTES (cámbialos si hace falta) ====== */
const MODEL_URL  = 'assets/models/character.glb';
const MODEL_FLIP = true;    // tu modelo mira hacia -Z en el .glb, por eso se gira 180°
const NECK_PART  = 'torso'; // la cabeza gira desde la parte de arriba de esta pieza
const HEAD_NAME  = 'head'; // se busca sin importar mayúsculas (Head, head, Head.001...)
const MAX_YAW    = 0.9;     // límite de giro de cabeza (radianes)
const MAX_PITCH  = 0.5;     // límite arriba/abajo
const FOLLOW     = 0.08;    // suavidad (menor = más lento)
const PITCH_SIGN = MODEL_FLIP ? -1 : 1; // arriba/abajo según hacia dónde mire el modelo

const canvas = document.getElementById('hero-canvas');
if (canvas) init();

function init() {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(28, 1, 0.1, 100);

  // Luces: foco cálido arriba + borde azul + ambiente frío
  scene.add(new THREE.HemisphereLight(0x9db8ff, 0x0a0d12, 0.9));
  const spot = new THREE.SpotLight(0xfff0d0, 90, 30, 0.5, 0.7);
  spot.position.set(0, 7, 2.5);
  scene.add(spot, spot.target);
  const rim = new THREE.PointLight(0x4d8dff, 25, 14);
  rim.position.set(-2.5, 2, -2.5);
  scene.add(rim);

  // Plataforma con anillo
  const ringGroup = new THREE.Group();
  ringGroup.add(
    new THREE.Mesh(new THREE.RingGeometry(1.05, 1.08, 96), new THREE.MeshBasicMaterial({ color: 0xc9b97d, side: THREE.DoubleSide, transparent: true, opacity: 0.9 })),
    new THREE.Mesh(new THREE.RingGeometry(1.6, 1.62, 96), new THREE.MeshBasicMaterial({ color: 0x4d8dff, side: THREE.DoubleSide, transparent: true, opacity: 0.35 }))
  );
  ringGroup.rotation.x = -Math.PI / 2;
  scene.add(ringGroup);

  const pivot = new THREE.Group(); // gira todo el cuerpo al arrastrar
  scene.add(pivot);

  let head = null, headBase = null, neckPivot = null;
  const mouse = { x: 0, y: 0 };
  let spin = 0, targetSpin = 0, dragging = false;
  const angleEl = document.getElementById('hero-angle');

  new GLTFLoader().load(MODEL_URL, (gltf) => {
    const model = gltf.scene;
    if (MODEL_FLIP) model.rotation.y = Math.PI;

    // Centrar y escalar automáticamente (da igual el tamaño que tenga en Blender)
    const box = new THREE.Box3().setFromObject(model);
    const size = box.getSize(new THREE.Vector3());
    const scale = 2.2 / size.y;
    model.scale.multiplyScalar(scale);
    box.setFromObject(model);
    const c = box.getCenter(new THREE.Vector3());
    model.position.x -= c.x; model.position.z -= c.z; model.position.y -= box.min.y;
    pivot.add(model);

    // Buscar la cabeza (y el torso) por nombre (pieza o hueso)
    let torso = null;
    model.traverse((o) => {
      const n = o.name.toLowerCase();
      if (!head && n.startsWith(HEAD_NAME)) head = o;
      if (!torso && n.startsWith(NECK_PART)) torso = o;
    });
    if (!head) {
      console.warn('[KodaMesh] No encontré un objeto llamado "Head" en el .glb');
    } else if (!head.isBone) {
      // Tu cabeza tiene el origen en los pies (0,0,0): la movemos a un pivote en el cuello
      model.updateMatrixWorld(true);
      const headBox = new THREE.Box3().setFromObject(head);
      const neckWorld = new THREE.Vector3();
      if (torso) {
        const tb = new THREE.Box3().setFromObject(torso);
        neckWorld.set((tb.min.x + tb.max.x) / 2, tb.max.y, (tb.min.z + tb.max.z) / 2);
      } else {
        neckWorld.set((headBox.min.x + headBox.max.x) / 2, headBox.min.y, (headBox.min.z + headBox.max.z) / 2);
      }
      neckPivot = new THREE.Group();
      model.add(neckPivot);
      neckPivot.position.copy(model.worldToLocal(neckWorld));
      neckPivot.updateMatrixWorld(true);
      neckPivot.attach(head);   // mantiene la posición, solo cambia el eje de giro
      head = neckPivot;
    }
    if (head) headBase = head.quaternion.clone();

    // Cámara y suelo según el tamaño del modelo
    camera.position.set(0, 2.3, 9);
    camera.lookAt(0, 2.0, 0);
    ringGroup.position.y = 0.01;
    spot.target.position.set(0, 1.2, 0);
    canvas.dataset.ready = '1';
  }, undefined, (err) => console.warn('[KodaMesh] No se pudo cargar el modelo:', err));

  addEventListener('pointermove', (e) => {
    const r = canvas.getBoundingClientRect();
    mouse.x = ((e.clientX - (r.left + r.width / 2)) / (innerWidth / 2));
    mouse.y = ((e.clientY - (r.top + r.height * 0.35)) / (innerHeight / 2));
    if (dragging) targetSpin += e.movementX * 0.01;
  });
  canvas.addEventListener('pointerdown', () => (dragging = true));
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

  const qYaw = new THREE.Quaternion(), qPitch = new THREE.Quaternion();
  const AX_Y = new THREE.Vector3(0, 1, 0), AX_X = new THREE.Vector3(1, 0, 0);
  let yaw = 0, pitch = 0;

  renderer.setAnimationLoop(() => {
    // no gastar GPU si la landing está oculta
    if (!canvas.clientWidth) return;
    spin += (targetSpin - spin) * 0.1;
    pivot.rotation.y = spin;
    if (angleEl) angleEl.textContent = String(Math.round(((THREE.MathUtils.radToDeg(spin) % 360) + 360) % 360)).padStart(3, '0') + '°';

    if (head && headBase) {
      const ty = THREE.MathUtils.clamp(mouse.x * 1.2, -MAX_YAW, MAX_YAW);
      const tp = THREE.MathUtils.clamp(mouse.y * 0.8, -MAX_PITCH, MAX_PITCH);
      yaw += (ty - yaw) * FOLLOW;
      pitch += (tp - pitch) * FOLLOW;
      qYaw.setFromAxisAngle(AX_Y, yaw);
      qPitch.setFromAxisAngle(AX_X, pitch * PITCH_SIGN);
      head.quaternion.copy(qYaw).multiply(qPitch).multiply(headBase);
    }
    renderer.render(scene, camera);
  });
}
