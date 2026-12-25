import {
  AmbientLight,
  BoxGeometry,
  CanvasTexture,
  Clock,
  DirectionalLight,
  Group,
  MathUtils,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  PerspectiveCamera,
  PMREMGenerator,
  Scene,
  SRGBColorSpace,
  WebGLRenderer,
} from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

/** What he does while a section is on screen. Every number runs from 0 to 1. */
interface Mood {
  shades: number;
  brows: number;
  pile: number;
}

export interface Guide {
  mood(next: Partial<Mood>): void;
  lookAt(x: number, y: number): void;
  spin(dx: number, dy: number): void;
  release(): void;
  blink(side?: 'L' | 'R'): void;
  nod(): void;
}

const CARDS = 6;

/** A pull request card, like the ones that bury him in the trailer. */
function card(): Mesh {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 96;
  const c = canvas.getContext('2d')!;
  c.fillStyle = '#1c2b48';
  c.fillRect(0, 0, 256, 96);
  c.strokeStyle = '#3fbf78';
  c.lineWidth = 6;
  c.beginPath();
  c.arc(30, 30, 10, 0, Math.PI * 2);
  c.stroke();
  c.fillStyle = '#fff6e6';
  c.fillRect(54, 23, 130, 14);
  c.fillStyle = '#7f94ba';
  c.fillRect(20, 56, 200, 9);
  c.fillRect(20, 73, 150, 9);
  const map = new CanvasTexture(canvas);
  map.colorSpace = SRGBColorSpace;
  return new Mesh(new BoxGeometry(1.24, 0.46, 0.04), new MeshStandardMaterial({ map, roughness: 0.5 }));
}

/** Loads the model from the trailer and draws it. Nothing is drawn while he is still. */
export async function createGuide(canvas: HTMLCanvasElement): Promise<Guide> {
  const renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);

  const scene = new Scene();
  const env = new PMREMGenerator(renderer);
  scene.environment = env.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.42;
  env.dispose();
  const key = new DirectionalLight('#fff4e6', 1.25);
  key.position.set(-2.5, 3, 4);
  const rim = new DirectionalLight('#ff9a66', 1.8);
  rim.position.set(3, 1.5, -2);
  scene.add(key, rim, new AmbientLight('#ffffff', 0.12));

  const camera = new PerspectiveCamera(20, 1, 0.1, 30);
  camera.position.set(0, 0.02, 7.4);

  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const model = (await loader.loadAsync('/dad.glb')).scene;
  const dad = new Group();
  dad.add(model);
  scene.add(dad);
  const part = (name: string): Object3D => {
    const found = model.getObjectByName(name);
    if (!found) throw new Error(`dad.glb has no "${name}"`);
    return found;
  };
  const [look, brows, shades, lids] = [part('look'), part('brows'), part('shades'), part('lids')];
  const rest = { look: look.position.clone(), brows: brows.position.clone(), shades: shades.position.clone() };

  const cards = Array.from({ length: CARDS }, (_, i) => {
    const mesh = card();
    const side = i % 2 ? 1 : -1;
    mesh.userData = {
      x: side * (0.2 + 0.045 * i),
      y: -0.92 + i * 0.13,
      z: 1.15 + i * 0.06,
      tilt: side * (0.14 + 0.03 * i),
    };
    scene.add(mesh);
    return mesh;
  });

  const now = { yaw: 0, pitch: 0, eyeX: 0, eyeY: 0, shades: 0, brows: 0, pile: 0 };
  const goal = { ...now };
  const closed = { L: 0, R: 0 };
  let held = false;
  let nodding = 0;
  let running = false;
  const clock = new Clock(false);

  const draw = () => {
    const dt = Math.min(clock.getDelta(), 0.05);
    let moving = held || nodding > 0;
    for (const k of Object.keys(now) as (keyof typeof now)[]) {
      const speed = k === 'eyeX' || k === 'eyeY' ? 16 : k === 'pile' ? 2.4 : k === 'shades' ? 7 : 6;
      now[k] = MathUtils.damp(now[k], goal[k], speed, dt);
      if (Math.abs(now[k] - goal[k]) > 0.0008) moving = true;
      else now[k] = goal[k];
    }
    nodding = Math.max(0, nodding - dt * 1.8);
    dad.rotation.set(now.pitch + Math.sin(nodding * Math.PI * 2) * 0.16, now.yaw, 0);
    look.position.set(rest.look.x + now.eyeX * 0.07, rest.look.y + now.eyeY * 0.06, rest.look.z);
    brows.position.y = rest.brows.y + now.brows * 0.1;
    shades.visible = now.shades > 0.01;
    shades.position.y = rest.shades.y + (1 - now.shades) * 2.2;
    for (const side of ['L', 'R'] as const) {
      closed[side] = Math.max(0, closed[side] - dt);
      if (closed[side] > 0) moving = true;
    }
    for (const lid of lids.children) lid.visible = closed[lid.userData.side as 'L' | 'R'] > 0;
    cards.forEach((mesh, i) => {
      const k = MathUtils.clamp(now.pile * (CARDS + 1) - i, 0, 1);
      const { x, y, z, tilt } = mesh.userData;
      mesh.visible = k > 0;
      mesh.position.set(x, MathUtils.lerp(1.9, y, k * k), z);
      mesh.rotation.set(-0.12, 0, MathUtils.lerp(tilt * 4, tilt, k));
    });
    renderer.render(scene, camera);
    if (moving && !document.hidden) requestAnimationFrame(draw);
    else running = false;
  };
  const wake = () => {
    if (running) return;
    running = true;
    clock.start();
    requestAnimationFrame(draw);
  };
  new ResizeObserver(() => {
    renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
    wake();
  }).observe(canvas);
  document.addEventListener('visibilitychange', wake);
  wake();

  return {
    mood(next) {
      Object.assign(goal, next);
      wake();
    },
    lookAt(x, y) {
      goal.eyeX = x;
      goal.eyeY = y;
      if (!held) {
        goal.yaw = x * 0.42;
        goal.pitch = -y * 0.26;
      }
      wake();
    },
    spin(dx, dy) {
      held = true;
      goal.yaw += dx * 0.014;
      goal.pitch = MathUtils.clamp(goal.pitch + dy * 0.01, -0.7, 0.7);
      wake();
    },
    release() {
      held = false;
      // Whichever way round he was turned, he comes back the short way.
      now.yaw = MathUtils.euclideanModulo(now.yaw + Math.PI, Math.PI * 2) - Math.PI;
      goal.yaw = 0;
      goal.pitch = 0;
      wake();
    },
    blink(side) {
      if (side !== 'R') closed.L = 0.13;
      if (side !== 'L') closed.R = side ? 0.32 : 0.13;
      wake();
    },
    nod() {
      nodding = 1;
      wake();
    },
  };
}
