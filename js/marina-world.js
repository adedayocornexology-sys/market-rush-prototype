// js/marina-world.js
// The Lagos Island / Marina blockout: authored roads, parcels, market frontage,
// danfo/keke traffic, pedestrians, lagoon, Third Mainland Bridge and the CBD edge.
// No NYC geodata is imported here. One district, ~2.4 km of waterfront.

import * as THREE from 'three/webgpu';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import {
  MARINA_POINTS, MARINA_WIDTH, CROSS_STREETS, BROAD, MARKET_LANES, MARKET_LANE_WIDTH,
  BLOCK_RANGES, BOUNDS, SPAWN, TELEPORTS, marinaZ, marinaEdge, getLocationLabel
} from './marina-config.js';

const TAU = Math.PI * 2;
const unit = (v) => Math.max(0, Math.min(1, v));

// Deterministic layout: two runs of the same build produce the same district.
function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(0x1a6051);
const pick = (arr) => arr[Math.floor(rand() * arr.length) % arr.length];

const LOW = [0xe6d6b8, 0xd9c49a, 0xc9a06a, 0xb87a52, 0xcfc6b4, 0xe0b878, 0xa86a4a, 0xd8c8a8];
const MARKET = [0xd9b48a, 0xc98f5a, 0xb56b45, 0xd8c8a8, 0xbfae96, 0xe0c070, 0xa95f43];
const MID = [0xe3d5bb, 0xd2bf9d, 0xc8a878, 0xb99a75, 0xd8cec0, 0xc7b39a];
const TOWER = [0xa9c2c0, 0x8fa8a8, 0xc9d4d0, 0xb8c8c8, 0xd8d0c0, 0x9fb6bb];

function ribbon(points, width, y, offset = 0) {
  const left = [];
  const right = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const a = points[Math.max(0, i - 1)];
    const b = points[Math.min(points.length - 1, i + 1)];
    let dx = b.x - a.x;
    let dz = b.z - a.z;
    const len = Math.hypot(dx, dz) || 1;
    const nx = -dz / len;
    const nz = dx / len;
    left.push([p.x + nx * (offset + width * 0.5), y, p.z + nz * (offset + width * 0.5)]);
    right.push([p.x + nx * (offset - width * 0.5), y, p.z + nz * (offset - width * 0.5)]);
  }
  const pos = [];
  for (let i = 0; i < points.length - 1; i++) {
    const l0 = left[i], r0 = right[i], l1 = left[i + 1], r1 = right[i + 1];
    // Counter-clockwise from above, so the surface normal points up and the road is
    // visible from the driver's seat (the first blockout wound these downward).
    pos.push(...l0, ...l1, ...r0);
    pos.push(...r0, ...l1, ...r1);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

function offsetPath(points, offset) {
  const out = [];
  for (let i = 0; i < points.length; i++) {
    const a = points[Math.max(0, i - 1)];
    const b = points[Math.min(points.length - 1, i + 1)];
    let dx = b.x - a.x;
    let dz = b.z - a.z;
    const len = Math.hypot(dx, dz) || 1;
    out.push({ x: points[i].x - dz / len * offset, z: points[i].z + dx / len * offset });
  }
  return out;
}

// A vertical face along a path: the waterfront seawall, visible from the road and the water.
function wallGeometry(points, offset, height, y0 = 0) {
  const path = offsetPath(points, offset);
  const pos = [];
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i];
    const b = path[i + 1];
    pos.push(a.x, y0, a.z, b.x, y0, b.z, a.x, y0 + height, a.z);
    pos.push(b.x, y0, b.z, b.x, y0 + height, b.z, a.x, y0 + height, a.z);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

function pathLength(points) {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += Math.hypot(points[i].x - points[i - 1].x, points[i].z - points[i - 1].z);
  return total;
}

function samplePath(points, length, t) {
  let d = ((t % length) + length) % length;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const seg = Math.hypot(b.x - a.x, b.z - a.z);
    if (d <= seg || i === points.length - 1) {
      const k = seg > 0.0001 ? Math.min(1, d / seg) : 0;
      return {
        x: a.x + (b.x - a.x) * k,
        z: a.z + (b.z - a.z) * k,
        dx: (b.x - a.x) / (seg || 1),
        dz: (b.z - a.z) / (seg || 1)
      };
    }
    d -= seg;
  }
  return { x: points[0].x, z: points[0].z, dx: 1, dz: 0 };
}

function canvasTexture(w, h, draw) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  draw(canvas.getContext('2d'), w, h);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function facadeTexture(rows, cols, glass = false) {
  return canvasTexture(128, 256, (ctx, w, h) => {
    ctx.fillStyle = glass ? '#9db3b6' : '#d3ccbd';
    ctx.fillRect(0, 0, w, h);
    if (glass) {
      ctx.fillStyle = '#b9cccc';
      for (let x = 0; x < w; x += 16) ctx.fillRect(x, 0, 7, h);
    }
    const cw = w / cols;
    const rh = h / rows;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const lit = rand() < 0.17;
        ctx.fillStyle = lit ? '#e7c184' : glass ? (rand() < 0.5 ? '#4e6a70' : '#3f5960') : '#4b4a44';
        const padX = cw * 0.24;
        const padY = rh * 0.28;
        ctx.fillRect(c * cw + padX, r * rh + padY, cw - padX * 2, rh - padY * 1.7);
      }
      ctx.fillStyle = glass ? 'rgba(70,95,100,0.45)' : 'rgba(120,105,88,0.30)';
      ctx.fillRect(0, r * rh + rh * 0.83, w, Math.max(1, rh * 0.12));
    }
  });
}

function signTexture(title, sub, bg, fg) {
  return canvasTexture(512, 160, (ctx, w, h) => {
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = fg;
    ctx.lineWidth = 8;
    ctx.strokeRect(8, 8, w - 16, h - 16);
    ctx.fillStyle = fg;
    ctx.font = '800 62px Inter, Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(title, w / 2, sub ? h * 0.43 : h * 0.52);
    if (sub) {
      ctx.font = '600 28px Inter, Arial, sans-serif';
      ctx.fillText(sub, w / 2, h * 0.76);
    }
  });
}

function instanced(geometry, material, count, name) {
  const mesh = new THREE.InstancedMesh(geometry, material, Math.max(1, count));
  mesh.name = name;
  mesh.count = count;
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.frustumCulled = false;
  return mesh;
}

const dummy = new THREE.Object3D();
const color = new THREE.Color();

function waterGeometry() {
  const y = -0.38;
  const far = -2600;
  const contour = [];
  contour.push(new THREE.Vector2(-2600, far));
  contour.push(new THREE.Vector2(2600, far));
  for (let x = 2600; x >= -2600; x -= 50) contour.push(new THREE.Vector2(x, marinaEdge(x)));
  const tris = THREE.ShapeUtils.triangulateShape(contour, []);
  const pos = [];
  for (const t of tris) {
    for (const i of t) pos.push(contour[i].x, y, contour[i].y);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

// The island's land runs from the coastline inland. A plain square would sit above the
// lagoon and hide it, which is exactly what the first blockout did.
function landGeometry() {
  const y = -0.06;
  const contour = [];
  for (let x = -2600; x <= 2600; x += 50) contour.push(new THREE.Vector2(x, marinaEdge(x)));
  contour.push(new THREE.Vector2(2600, 2600));
  contour.push(new THREE.Vector2(-2600, 2600));
  const tris = THREE.ShapeUtils.triangulateShape(contour, []);
  const pos = [];
  for (const t of tris) {
    for (const i of t) pos.push(contour[i].x, y, contour[i].y);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

export async function buildMarinaWorld(scene, renderer, lightingSystem) {
  const root = new THREE.Group();
  root.name = 'MarinaWorld';
  scene.add(root);

  const colliders = [];
  const buildings = [];
  const exclusions = [];
  const exclude = (x, z, r) => exclusions.push({ x, z, r });
  const blocked = (x, z, r = 0) => exclusions.some((e) => Math.hypot(e.x - x, e.z - z) < e.r + r);

  // Landmarks reserve their plots before the generic parcels fill in.
  exclude(-180, 222, 34);   // Tinubu Square
  exclude(190, 222, 36);    // Cathedral
  exclude(540, 250, 48);    // Oba's Palace
  exclude(-420, 80, 30);    // Marina Tower A
  exclude(40, 72, 32);      // Marina Tower B
  exclude(500, 90, 28);     // Marina Tower C

  const addBuilding = (x, z, w, d, h, tint, kind) => {
    if (blocked(x, z, Math.max(w, d) * 0.31)) return false;
    buildings.push({ x, z, w, d, h, tint, kind });
    colliders.push({
      minX: x - w / 2, maxX: x + w / 2,
      minZ: z - d / 2, maxZ: z + d / 2,
      minY: 0, maxY: h
    });
    return true;
  };

  // --- Parcel fabric -------------------------------------------------------
  const addRow = (x0, x1, zTop, depth, kind) => {
    let x = x0 + 4;
    while (x < x1 - 12) {
      const minW = kind === 'market' ? 9 : kind === 'cbd' ? 22 : 28;
      const maxW = kind === 'market' ? 18 : kind === 'cbd' ? 38 : 52;
      const w = Math.min(x1 - x - 5, minW + rand() * (maxW - minW));
      if (w < minW * 0.72) break;
      const gap = kind === 'market' ? 1.2 : 2.6;
      const cx = x + w / 2;
      const d = depth - 2 - rand() * 5;
      const front = kind === 'frontage' ? marinaZ(cx) + 22 : zTop;
      const cz = front + d / 2;
      if (kind === 'frontage') {
        const tower = (Math.floor((cx + 820) / 150) % 4 === 1) && rand() < 0.8;
        const podiumH = 10 + rand() * 7;
        const ww = w - 4;
        const dd = d - 4;
        if (!addBuilding(cx, cz, ww, dd, podiumH, pick(MID), 'mid')) {
          x += w + gap;
          continue;
        }
        if (tower) {
          const th = 44 + rand() * 46;
          addBuilding(cx + (rand() - 0.5) * 4, cz - d * 0.14, ww * 0.56, dd * 0.56, th, pick(TOWER), 'tower');
        }
      } else {
        const hMin = kind === 'market' ? 7 : kind === 'cbd' ? 15 : 6;
        const hMax = kind === 'market' ? 15 : kind === 'cbd' ? 30 : 13;
        const h = hMin + rand() * (hMax - hMin);
        const tint = pick(kind === 'market' ? MARKET : LOW);
        addBuilding(cx, cz, w - 2, d - 2, h, tint, kind === 'market' ? 'low' : 'mid');
      }
      x += w + gap;
    }
  };

  for (const [x0, x1] of BLOCK_RANGES) {
    addRow(x0, x1, 0, 88, 'frontage');
    addRow(x0, x1, 164, 46, 'cbd');
    addRow(x0, x1, 238, 40, 'market');
    addRow(x0, x1, 293, 40, 'market');
    addRow(x0, x1, 350, 70, 'south');
  }

  // --- Building instances, split by height so window rows stay believable ---
  const groups = { low: [], mid: [], tower: [] };
  for (const b of buildings) (b.h >= 42 ? groups.tower : b.h >= 16 ? groups.mid : groups.low).push(b);

  const buildingMeshes = [];
  const categories = [
    ['low', facadeTexture(4, 5), 0.88],
    ['mid', facadeTexture(10, 6), 0.84],
    ['tower', facadeTexture(24, 7, true), 0.32]
  ];
  for (const [key, tex, roughness] of categories) {
    const list = groups[key];
    if (!list.length) continue;
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    const mat = new THREE.MeshStandardNodeMaterial({ map: tex, color: 0xffffff, roughness, metalness: key === 'tower' ? 0.22 : 0.02 });
    const mesh = instanced(new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0), mat, list.length, `MarinaBuildings_${key}`);
    list.forEach((b, i) => {
      dummy.position.set(b.x, 0, b.z);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(b.w, b.h, b.d);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
      mesh.setColorAt(i, color.setHex(b.tint));
    });
    mesh.instanceColor.needsUpdate = true;
    mesh.castShadow = key !== 'tower';
    mesh.receiveShadow = true;
    root.add(mesh);
    buildingMeshes.push(mesh);
  }

  // Rooftop clutter: water tanks, plant rooms and stair heads.
  const roofs = buildings.filter((b) => b.h > 7 && rand() < 0.55);
  if (roofs.length) {
    const mat = new THREE.MeshStandardNodeMaterial({ color: 0x6f675c, roughness: 0.95, metalness: 0.02 });
    const mesh = instanced(new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0), mat, roofs.length, 'MarinaRoofs');
    roofs.forEach((b, i) => {
      const w = 1.4 + rand() * 3.2;
      const d = 1.2 + rand() * 3.0;
      dummy.position.set(b.x + (rand() - 0.5) * b.w * 0.5, b.h, b.z + (rand() - 0.5) * b.d * 0.5);
      dummy.rotation.set(0, rand() * TAU, 0);
      dummy.scale.set(w, 0.9 + rand() * 2.2, d);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    });
    root.add(mesh);
  }

  // --- Ground, water, promenade, roads ------------------------------------
  const groundMat = new THREE.MeshStandardNodeMaterial({ color: 0xb3a189, roughness: 0.96, metalness: 0.0, side: THREE.DoubleSide });
  const ground = new THREE.Mesh(landGeometry(), groundMat);
  ground.name = 'LagosIslandLand';
  ground.receiveShadow = true;
  root.add(ground);

  // Mainland across the lagoon: the far shore and the National Theatre sit on it.
  const mainland = new THREE.Mesh(new THREE.PlaneGeometry(5200, 1800).rotateX(-Math.PI / 2), groundMat);
  mainland.name = 'LagosMainland';
  mainland.position.set(0, -0.05, -1750);
  mainland.receiveShadow = true;
  root.add(mainland);

  const water = new THREE.Mesh(
    waterGeometry(),
    new THREE.MeshStandardNodeMaterial({ color: 0x1b4f57, roughness: 0.14, metalness: 0.18, side: THREE.DoubleSide })
  );
  water.name = 'LagosLagoon';
  root.add(water);

  const marinaPts = MARINA_POINTS.map((p) => ({ x: p.x, z: p.z }));
  const asphalt = new THREE.MeshStandardNodeMaterial({ color: 0x3f3c38, roughness: 0.93, metalness: 0.02 });
  const sidewalkMat = new THREE.MeshStandardNodeMaterial({ color: 0xc7b9a2, roughness: 0.9, metalness: 0.0 });
  const promenadeMat = new THREE.MeshStandardNodeMaterial({ color: 0xcabd9f, roughness: 0.88, metalness: 0.0 });

  // Collect the static ribbons and merge them by material: the district's whole road
  // network then costs four draws instead of one per street segment.
  const asphaltGeos = [];
  const sidewalkGeos = [];
  const promenadeGeos = [];
  const medianGeos = [];
  const medianMat = new THREE.MeshStandardNodeMaterial({ color: 0xa89678, roughness: 0.92 });

  asphaltGeos.push(ribbon(marinaPts, MARINA_WIDTH, 0.035));
  sidewalkGeos.push(ribbon(marinaPts, 5, 0.13, MARINA_WIDTH / 2 + 2.5));
  sidewalkGeos.push(ribbon(marinaPts, 5, 0.13, -(MARINA_WIDTH / 2 + 2.5)));
  // Promenade: road edge to the lagoon edge.
  promenadeGeos.push(ribbon(marinaPts, 23, 0.10, -(MARINA_WIDTH / 2 + 11.5)));
  // Raised median.
  medianGeos.push(ribbon(marinaPts, 2.6, 0.19, 0));

  const broadPts = [{ x: BROAD.x0, z: BROAD.z }, { x: BROAD.x1, z: BROAD.z }];
  asphaltGeos.push(ribbon(broadPts, BROAD.width, 0.03));
  sidewalkGeos.push(ribbon(broadPts, 5, 0.12, BROAD.width / 2 + 2.5));
  sidewalkGeos.push(ribbon(broadPts, 5, 0.12, -(BROAD.width / 2 + 2.5)));

  for (const x of CROSS_STREETS) {
    const z0 = marinaZ(x) + 12;
    const pts = [{ x, z: z0 }, { x, z: 430 }];
    asphaltGeos.push(ribbon(pts, 14, 0.025));
    sidewalkGeos.push(ribbon(pts, 4.4, 0.115, 9.2));
    sidewalkGeos.push(ribbon(pts, 4.4, 0.115, -9.2));
  }

  for (const z of MARKET_LANES) {
    asphaltGeos.push(ribbon([{ x: -720, z }, { x: 900, z }], MARKET_LANE_WIDTH, 0.028));
  }

  const addMerged = (geos, mat, name) => {
    if (!geos.length) return;
    const mesh = new THREE.Mesh(mergeGeometries(geos), mat);
    mesh.name = name;
    mesh.receiveShadow = true;
    root.add(mesh);
  };
  addMerged(asphaltGeos, asphalt, 'MarinaAsphalt');
  addMerged(sidewalkGeos, sidewalkMat, 'MarinaSidewalks');
  addMerged(promenadeGeos, promenadeMat, 'MarinaPromenade');
  addMerged(medianGeos, medianMat, 'MarinaMedian');

  // Seawall along the coastline, so the promenade reads as a waterfront edge.
  // The coast is marinaEdge() = centreline - 38 m, which is exactly the promenade's
  // outer edge; -53 m would have put the wall 15 m out in the lagoon.
  const seawall = new THREE.Mesh(
    wallGeometry(marinaPts, -(MARINA_WIDTH / 2 + 23), 1.1, 0.0),
    new THREE.MeshStandardNodeMaterial({ color: 0xd8cfbb, roughness: 0.9, side: THREE.DoubleSide })
  );
  seawall.name = 'MarinaSeawall';
  seawall.receiveShadow = true;
  root.add(seawall);

  // Lane dashes: one instanced draw for the whole district.
  const dashSpots = [];
  const addDashes = (points, lanes, step = 9) => {
    const len = pathLength(points);
    for (let d = 4; d < len; d += step) {
      const p = samplePath(points, len, d);
      for (const off of lanes) {
        const nx = -p.dz;
        const nz = p.dx;
        dashSpots.push({ x: p.x + nx * off, z: p.z + nz * off, yaw: Math.atan2(p.dx, p.dz) });
      }
    }
  };
  addDashes(marinaPts, [-5.2, 5.2, 0], 8);
  addDashes(broadPts, [-5.2, 5.2], 8);
  for (const z of MARKET_LANES) addDashes([{ x: -720, z }, { x: 900, z }], [0], 10);
  const dashMat = new THREE.MeshStandardNodeMaterial({ color: 0xded3b8, roughness: 0.86 });
  const dashes = instanced(new THREE.BoxGeometry(0.18, 0.02, 2.6), dashMat, dashSpots.length, 'MarinaLaneDashes');
  dashSpots.forEach((d, i) => {
    dummy.position.set(d.x, 0.05, d.z);
    dummy.rotation.set(0, d.yaw, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    dashes.setMatrixAt(i, dummy.matrix);
  });
  root.add(dashes);

  // --- Market stalls, umbrellas and signboards ----------------------------
  const stalls = [];
  const umbrellas = [];
  const boards = [];
  const stallColors = [0xd94b3f, 0x2e7d5b, 0xe0a52e, 0x2f6fa8, 0xc45a9a, 0xd9d1b8];
  for (const z of MARKET_LANES) {
    for (let x = -700; x < 890; x += 12.5) {
      if (CROSS_STREETS.some((cx) => Math.abs(cx - x) < 11)) continue;
      for (const side of [-1, 1]) {
        const sx = x + (rand() - 0.5) * 2.5;
        const sz = z + side * 3.6;
        stalls.push({ x: sx, z: sz, tint: pick(stallColors), rot: side > 0 ? 0 : Math.PI });
        if (rand() < 0.28) umbrellas.push({ x: sx + (rand() - 0.5) * 2, z: sz + side * 1.4, tint: pick(stallColors) });
        if (rand() < 0.55) boards.push({ x: sx, z: z + side * 5.4, tint: pick(stallColors), rot: side > 0 ? Math.PI : 0 });
      }
    }
  }
  // Hawkers on the promenade, facing the water.
  for (let x = -720; x < 900; x += 23) {
    if (rand() < 0.45) continue;
    const z = marinaZ(x) - 20;
    stalls.push({ x, z, tint: pick(stallColors), rot: 0 });
    if (rand() < 0.4) umbrellas.push({ x: x + 1.2, z: z - 1.8, tint: pick(stallColors) });
  }

  const stallMat = new THREE.MeshStandardNodeMaterial({ color: 0xffffff, roughness: 0.9 });
  const stallMesh = instanced(new THREE.BoxGeometry(2.6, 1.05, 2.1).translate(0, 0.53, 0), stallMat, stalls.length, 'MarinaStalls');
  const canopyMesh = instanced(new THREE.BoxGeometry(3.1, 0.14, 2.6).translate(0, 2.15, 0), stallMat, stalls.length, 'MarinaCanopies');
  stalls.forEach((s, i) => {
    dummy.position.set(s.x, 0, s.z);
    dummy.rotation.set(0, s.rot, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    stallMesh.setMatrixAt(i, dummy.matrix);
    stallMesh.setColorAt(i, color.setHex(0x8d6b4a));
    canopyMesh.setMatrixAt(i, dummy.matrix);
    canopyMesh.setColorAt(i, color.setHex(s.tint));
  });
  stallMesh.instanceColor.needsUpdate = true;
  canopyMesh.instanceColor.needsUpdate = true;
  root.add(stallMesh, canopyMesh);

  const umbrellaGeo = mergeGeometries([
    new THREE.CylinderGeometry(0.06, 0.06, 2.4, 5).translate(0, 1.2, 0),
    new THREE.ConeGeometry(1.5, 0.85, 8).translate(0, 2.5, 0)
  ]);
  const umbrellaMesh = instanced(umbrellaGeo, new THREE.MeshStandardNodeMaterial({ color: 0xffffff, roughness: 0.84 }), umbrellas.length, 'MarinaUmbrellas');
  umbrellas.forEach((u, i) => {
    dummy.position.set(u.x, 0, u.z);
    dummy.rotation.set(0, rand() * TAU, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    umbrellaMesh.setMatrixAt(i, dummy.matrix);
    umbrellaMesh.setColorAt(i, color.setHex(u.tint));
  });
  umbrellaMesh.instanceColor.needsUpdate = true;
  root.add(umbrellaMesh);

  const boardMesh = instanced(new THREE.BoxGeometry(3.2, 1.05, 0.18).translate(0, 3.1, 0), new THREE.MeshStandardNodeMaterial({ color: 0xffffff, roughness: 0.8 }), boards.length, 'MarinaSignboards');
  boards.forEach((b, i) => {
    dummy.position.set(b.x, 0, b.z);
    dummy.rotation.set(0, b.rot, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    boardMesh.setMatrixAt(i, dummy.matrix);
    boardMesh.setColorAt(i, color.setHex(b.tint));
  });
  boardMesh.instanceColor.needsUpdate = true;
  root.add(boardMesh);

  // --- Palms along the promenade and median -------------------------------
  const palmSpots = [];
  for (let x = -780; x < 940; x += 25) palmSpots.push({ x, z: marinaZ(x) - 22, h: 0.85 + rand() * 0.5 });
  for (let x = -760; x < 900; x += 52) palmSpots.push({ x, z: marinaZ(x), h: 0.9 + rand() * 0.35 });
  const trunkGeo = new THREE.CylinderGeometry(0.16, 0.3, 4.6, 6).translate(0, 2.3, 0);
  const frondParts = [];
  for (let i = 0; i < 7; i++) {
    const a = (i / 7) * TAU;
    const f = new THREE.BoxGeometry(0.16, 0.08, 3.0).translate(0, 4.6, 1.4);
    f.rotateY(a);
    f.rotateX(-0.34);
    frondParts.push(f);
  }
  const frondGeo = mergeGeometries(frondParts);
  const trunkMesh = instanced(trunkGeo, new THREE.MeshStandardNodeMaterial({ color: 0x7a6046, roughness: 0.95 }), palmSpots.length, 'MarinaPalmTrunks');
  const frondMesh = instanced(frondGeo, new THREE.MeshStandardNodeMaterial({ color: 0x3e6b45, roughness: 0.9 }), palmSpots.length, 'MarinaPalmFronds');
  palmSpots.forEach((p, i) => {
    dummy.position.set(p.x, 0.12, p.z);
    dummy.rotation.set(0, rand() * TAU, 0);
    dummy.scale.set(p.h, p.h, p.h);
    dummy.updateMatrix();
    trunkMesh.setMatrixAt(i, dummy.matrix);
    frondMesh.setMatrixAt(i, dummy.matrix);
  });
  root.add(trunkMesh, frondMesh);

  // --- Vehicular traffic ---------------------------------------------------
  const marinaEast = offsetPath(marinaPts, 5.4);
  const marinaWest = offsetPath(marinaPts, -5.4);
  const broadEast = [{ x: BROAD.x0, z: BROAD.z + 5.2 }, { x: BROAD.x1, z: BROAD.z + 5.2 }];
  const broadWest = [{ x: BROAD.x1, z: BROAD.z - 5.2 }, { x: BROAD.x0, z: BROAD.z - 5.2 }];
  const vehiclePaths = [marinaEast, marinaWest, broadEast, broadWest].map((p) => ({ points: p, length: pathLength(p) }));
  const vehicles = [];
  for (let i = 0; i < 44; i++) {
    const path = vehiclePaths[i % vehiclePaths.length];
    const type = i % 5 === 0 ? 'keke' : i % 3 === 0 ? 'car' : 'danfo';
    vehicles.push({
      path,
      t: rand() * path.length,
      type,
      speed: type === 'keke' ? 6.5 + rand() * 4 : type === 'car' ? 12 + rand() * 7 : 8.5 + rand() * 5,
      tint: type === 'car' ? pick([0xd8d8d8, 0x8a9ba8, 0x2b3d4a, 0xa33b32, 0xcfc3a8]) : 0xffffff,
      x: 0, z: 0, yaw: 0
    });
  }
  const danfoBody = instanced(new THREE.BoxGeometry(2.15, 1.85, 5.1).translate(0, 1.12, 0), new THREE.MeshStandardNodeMaterial({ color: 0xf2b705, roughness: 0.5, metalness: 0.12 }), vehicles.filter((v) => v.type === 'danfo').length, 'DanfoBodies');
  const danfoStripe = instanced(new THREE.BoxGeometry(2.2, 0.2, 5.16).translate(0, 1.55, 0), new THREE.MeshStandardNodeMaterial({ color: 0x171512, roughness: 0.6 }), vehicles.filter((v) => v.type === 'danfo').length, 'DanfoStripes');
  const kekeBody = instanced(new THREE.BoxGeometry(1.55, 1.35, 2.55).translate(0, 0.92, 0), new THREE.MeshStandardNodeMaterial({ color: 0x1d7a4c, roughness: 0.55 }), vehicles.filter((v) => v.type === 'keke').length, 'KekeBodies');
  const kekeRoof = instanced(new THREE.BoxGeometry(1.66, 0.12, 2.66).translate(0, 1.68, 0), new THREE.MeshStandardNodeMaterial({ color: 0xf2c033, roughness: 0.5 }), vehicles.filter((v) => v.type === 'keke').length, 'KekeRoofs');
  const carBodies = instanced(new THREE.BoxGeometry(1.9, 1.2, 4.2).translate(0, 0.78, 0), new THREE.MeshStandardNodeMaterial({ color: 0xffffff, roughness: 0.45, metalness: 0.2 }), vehicles.filter((v) => v.type === 'car').length, 'MarinaCars');
  let carTint = 0;
  vehicles.forEach((v) => { if (v.type === 'car') carBodies.setColorAt(carTint++, color.setHex(v.tint)); });
  carBodies.instanceColor.needsUpdate = true;
  root.add(danfoBody, danfoStripe, kekeBody, kekeRoof, carBodies);

  // --- Pedestrians ---------------------------------------------------------
  const pedestrianPaths = [];
  const fixedWalkZ = [
    (x) => marinaZ(x) + 20, (x) => marinaZ(x) - 20,
    () => BROAD.z + 14, () => BROAD.z - 14,
    () => MARKET_LANES[0] - 1.8, () => MARKET_LANES[0] + 1.8,
    () => MARKET_LANES[1] - 1.8, () => MARKET_LANES[1] + 1.8,
    () => MARKET_LANES[2] - 1.8, () => MARKET_LANES[2] + 1.8
  ];
  for (let x = -740; x < 920; x += 190) {
    pedestrianPaths.push({ x0: Math.max(-760, x), x1: Math.min(940, x + 190), mode: 'promenade' });
  }
  for (let i = 0; i < fixedWalkZ.length; i++) {
    pedestrianPaths.push({ x0: -720, x1: 900, mode: 'fixed', z: fixedWalkZ[i] });
  }
  const peds = [];
  const pedColors = [0x2f3e52, 0x8a3b32, 0x3f6b4a, 0xd0a24a, 0xd8d0c0, 0x5c3b5e, 0x2c6b74, 0x8e6a4f];
  for (let i = 0; i < 170; i++) {
    const path = pedestrianPaths[i % pedestrianPaths.length];
    const zFn = path.mode === 'promenade'
      ? (x) => marinaZ(x) - 28 + (i % 3) * 1.6
      : typeof path.z === 'function' ? path.z : () => path.z;
    const x = path.x0 + rand() * (path.x1 - path.x0);
    const still = rand() < 0.18;
    peds.push({
      x0: path.x0, x1: path.x1, zFn,
      x, dir: rand() < 0.5 ? -1 : 1,
      speed: still ? 0 : 0.55 + rand() * 0.9,
      phase: rand(),
      seed: i * 0.37,
      tint: pick(pedColors),
      rig: {
        seed: i * 0.37, phase: rand(),
        feet: [{ px: x, py: 0.05, pz: 0 }, { px: x, py: 0.05, pz: 0 }]
      }
    });
  }
  const pedGeo = mergeGeometries([
    new THREE.CapsuleGeometry(0.26, 0.92, 4, 6).translate(0, 0.95, 0),
    new THREE.SphereGeometry(0.2, 7, 6).translate(0, 1.76, 0)
  ]);
  const pedMesh = instanced(pedGeo, new THREE.MeshStandardNodeMaterial({ color: 0xffffff, roughness: 0.86 }), peds.length, 'MarinaPedestrians');
  peds.forEach((p, i) => pedMesh.setColorAt(i, color.setHex(p.tint)));
  pedMesh.instanceColor.needsUpdate = true;
  root.add(pedMesh);

  // --- Boats --------------------------------------------------------------
  const boats = [
    { x: -980, z: -330, yaw: 0.4, tint: 0xe8e2d4 },
    { x: -420, z: -210, yaw: -0.7, tint: 0x2f6fa8 },
    { x: 180, z: -260, yaw: 0.9, tint: 0xd94b3f },
    { x: 620, z: -340, yaw: -0.2, tint: 0xe0a52e },
    { x: 60, z: -520, yaw: 1.7, tint: 0xe8e2d4 }
  ];
  const hullMesh = instanced(new THREE.BoxGeometry(11, 1.5, 3.4).translate(0, 0.75, 0), new THREE.MeshStandardNodeMaterial({ color: 0xffffff, roughness: 0.55 }), boats.length, 'LagoonBoats');
  const cabinMesh = instanced(new THREE.BoxGeometry(3.4, 1.5, 2.5).translate(0, 2.2, 0), new THREE.MeshStandardNodeMaterial({ color: 0xf2efe6, roughness: 0.45 }), boats.length, 'LagoonBoatCabins');
  boats.forEach((b, i) => {
    dummy.position.set(b.x, 0, b.z);
    dummy.rotation.set(0, b.yaw, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    hullMesh.setMatrixAt(i, dummy.matrix);
    hullMesh.setColorAt(i, color.setHex(b.tint));
    cabinMesh.setMatrixAt(i, dummy.matrix);
  });
  hullMesh.instanceColor.needsUpdate = true;
  root.add(hullMesh, cabinMesh);

  // --- Third Mainland Bridge ----------------------------------------------
  // From the island coast (Marina) across the lagoon to the mainland shore.
  const bridgePts = [{ x: -1500, z: -900 }, { x: -250, z: -30 }];
  const bridgeLen = pathLength(bridgePts);
  const concrete = new THREE.MeshStandardNodeMaterial({ color: 0xbdb5a6, roughness: 0.9, metalness: 0.02 });
  root.add(new THREE.Mesh(ribbon(bridgePts, 26, 12.5), concrete));
  root.add(new THREE.Mesh(ribbon(bridgePts, 26, 12.15), new THREE.MeshStandardNodeMaterial({ color: 0x8f8779, roughness: 0.95, side: THREE.DoubleSide })));
  root.add(new THREE.Mesh(ribbon(bridgePts, 0.55, 14.0, 13.1), new THREE.MeshStandardNodeMaterial({ color: 0xd8d2c4, roughness: 0.8 })));
  root.add(new THREE.Mesh(ribbon(bridgePts, 0.55, 14.0, -13.1), new THREE.MeshStandardNodeMaterial({ color: 0xd8d2c4, roughness: 0.8 })));
  const piers = [];
  for (let d = 30; d < bridgeLen; d += 62) piers.push(samplePath(bridgePts, bridgeLen, d));
  const pierMesh = instanced(new THREE.BoxGeometry(5.4, 12.5, 5.4).translate(0, 6.25, 0), concrete, piers.length, 'ThirdMainlandPiers');
  piers.forEach((p, i) => {
    dummy.position.set(p.x, 0, p.z);
    dummy.rotation.set(0, Math.atan2(p.dx, p.dz), 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    pierMesh.setMatrixAt(i, dummy.matrix);
  });
  root.add(pierMesh);
  const bridgeLamps = [];
  for (let d = 20; d < bridgeLen; d += 34) bridgeLamps.push(samplePath(bridgePts, bridgeLen, d));
  const lampMesh = instanced(new THREE.CylinderGeometry(0.08, 0.11, 5.2, 5).translate(0, 16.6, 0), new THREE.MeshStandardNodeMaterial({ color: 0x3c3a36, roughness: 0.6 }), bridgeLamps.length, 'ThirdMainlandLamps');
  bridgeLamps.forEach((p, i) => {
    dummy.position.set(p.x + 12.2, 0, p.z);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    lampMesh.setMatrixAt(i, dummy.matrix);
  });
  root.add(lampMesh);

  // --- Far shore and National Theatre -------------------------------------
  const shore = [];
  for (let i = 0; i < 28; i++) {
    const x = -1900 + i * 118 + (rand() - 0.5) * 40;
    const z = -980 - rand() * 260;
    shore.push({ x, z, w: 26 + rand() * 44, d: 26 + rand() * 40, h: 14 + rand() * 55, tint: pick([0x9aa9ad, 0xb0b6b0, 0xc0b7a6, 0x8f9ea3]) });
  }
  const shoreMesh = instanced(new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0), new THREE.MeshStandardNodeMaterial({ color: 0xffffff, roughness: 0.9 }), shore.length, 'MainlandShore');
  shore.forEach((b, i) => {
    dummy.position.set(b.x, 0, b.z);
    dummy.rotation.set(0, rand() * 0.4, 0);
    dummy.scale.set(b.w, b.h, b.d);
    dummy.updateMatrix();
    shoreMesh.setMatrixAt(i, dummy.matrix);
    shoreMesh.setColorAt(i, color.setHex(b.tint));
  });
  shoreMesh.instanceColor.needsUpdate = true;
  root.add(shoreMesh);

  const theatre = new THREE.Group();
  const theatreMat = new THREE.MeshStandardNodeMaterial({ color: 0xcfc4ad, roughness: 0.86 });
  const base = new THREE.Mesh(new THREE.CylinderGeometry(48, 54, 20, 18), theatreMat);
  base.position.set(-1080, 10, -960);
  const roof = new THREE.Mesh(new THREE.CylinderGeometry(56, 56, 3.2, 18), new THREE.MeshStandardNodeMaterial({ color: 0xb9a98d, roughness: 0.8 }));
  roof.position.set(-1080, 21.5, -960);
  const drum = new THREE.Mesh(new THREE.CylinderGeometry(18, 22, 10, 14), theatreMat);
  drum.position.set(-1080, 28, -960);
  theatre.add(base, roof, drum);
  root.add(theatre);

  // --- Three names on the waterfront --------------------------------------
  const makeBillboard = (title, sub, bg, fg, x, z, y, rotY) => {
    const tex = signTexture(title, sub, bg, fg);
    const mat = new THREE.MeshBasicNodeMaterial({ map: tex });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(18, 5.6), mat);
    mesh.position.set(x, y, z);
    mesh.rotation.y = rotY;
    root.add(mesh);
    return mesh;
  };
  makeBillboard('LAGOS ISLAND', 'MARINA · LAGOS STATE', '#f2b705', '#171512', -390, -26, 7.4, Math.PI / 2);
  makeBillboard('BALOGUN', 'MARKET · LAGOS ISLAND', '#8d2e24', '#f4e4c1', 70, 224, 7.0, Math.PI);
  makeBillboard('IDUMOTA', 'MARKET QUARTER', '#1f5f4a', '#f1e6c8', 430, 280, 7.0, Math.PI);

  // --- Civic anchors ------------------------------------------------------
  const plazaMat = new THREE.MeshStandardNodeMaterial({ color: 0xd8cdb4, roughness: 0.9 });
  const stoneMat = new THREE.MeshStandardNodeMaterial({ color: 0xcabfa8, roughness: 0.86 });
  const tinubu = new THREE.Group();
  const plaza = new THREE.Mesh(new THREE.BoxGeometry(58, 0.22, 40), plazaMat);
  plaza.position.set(-180, 0.12, 222);
  const obelisk = new THREE.Mesh(new THREE.CylinderGeometry(1.3, 2.2, 11, 4), stoneMat);
  obelisk.position.set(-180, 5.7, 222);
  const plinth = new THREE.Mesh(new THREE.BoxGeometry(6, 1.4, 6), stoneMat);
  plinth.position.set(-180, 0.82, 222);
  tinubu.add(plaza, obelisk, plinth);
  root.add(tinubu);

  const cathedral = new THREE.Group();
  const churchBody = new THREE.Mesh(new THREE.BoxGeometry(22, 12, 32), new THREE.MeshStandardNodeMaterial({ color: 0xe3d9c6, roughness: 0.82 }));
  churchBody.position.set(190, 6, 222);
  const tower = new THREE.Mesh(new THREE.BoxGeometry(7, 25, 7), new THREE.MeshStandardNodeMaterial({ color: 0xd8cdb8, roughness: 0.82 }));
  tower.position.set(190, 12.5, 204);
  const spire = new THREE.Mesh(new THREE.ConeGeometry(4.4, 12, 4), new THREE.MeshStandardNodeMaterial({ color: 0x6f7e78, roughness: 0.6 }));
  spire.position.set(190, 31, 204);
  cathedral.add(churchBody, tower, spire);
  root.add(cathedral);

  const palace = new THREE.Group();
  const palaceMat = new THREE.MeshStandardNodeMaterial({ color: 0xc9a06a, roughness: 0.9 });
  const wallN = new THREE.Mesh(new THREE.BoxGeometry(56, 3.2, 2.4), palaceMat);
  wallN.position.set(540, 1.6, 232);
  const wallS = wallN.clone(); wallS.position.z = 268;
  const wallW = new THREE.Mesh(new THREE.BoxGeometry(2.4, 3.2, 38), palaceMat);
  wallW.position.set(512, 1.6, 250);
  const wallE = wallW.clone(); wallE.position.x = 568;
  const hall = new THREE.Mesh(new THREE.BoxGeometry(34, 9, 18), new THREE.MeshStandardNodeMaterial({ color: 0xd8c3a0, roughness: 0.88 }));
  hall.position.set(540, 4.5, 256);
  palace.add(wallN, wallS, wallW, wallE, hall);
  root.add(palace);
  colliders.push({ minX: 168, maxX: 212, minZ: 206, maxZ: 238, minY: 0, maxY: 37 }); // cathedral
  colliders.push({ minX: 181, maxX: 199, minZ: 196, maxZ: 212, minY: 0, maxY: 37 });
  colliders.push({ minX: 508, maxX: 572, minZ: 231, maxZ: 269, minY: 0, maxY: 9 });  // palace
  colliders.push({ minX: -182, maxX: -178, minZ: 220, maxZ: 224, minY: 0, maxY: 11 }); // monument

  // --- Authored Marina towers --------------------------------------------
  const towerAt = (x, z, w, d, h, tint, crown) => {
    const g = new THREE.Group();
    const tex = facadeTexture(26, 8, true);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    const body = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshStandardNodeMaterial({ map: tex, color: tint, roughness: 0.28, metalness: 0.32 }));
    body.position.set(x, h / 2, z);
    g.add(body);
    if (crown) {
      const cap = new THREE.Mesh(new THREE.BoxGeometry(w * 0.55, 5, d * 0.55), new THREE.MeshStandardNodeMaterial({ color: 0xd8d0c0, roughness: 0.5 }));
      cap.position.set(x, h + 2.5, z);
      g.add(cap);
    }
    colliders.push({ minX: x - w / 2, maxX: x + w / 2, minZ: z - d / 2, maxZ: z + d / 2, minY: 0, maxY: h });
    root.add(g);
  };
  towerAt(-420, 78, 30, 26, 72, 0xd8d0c0, true);
  towerAt(40, 70, 34, 28, 88, 0x9fb6bb, true);
  towerAt(500, 88, 26, 24, 66, 0xc9a06a, true);

  // --- Player-facing runtime ---------------------------------------------
  const paths = vehiclePaths;
  const counters = { danfo: 0, keke: 0, car: 0 };
  const cars = vehicles;
  const pedsAudio = [];

  function updateTraffic(dt) {
    counters.danfo = counters.keke = counters.car = 0;
    for (const v of vehicles) {
      v.t += v.speed * dt;
      const s = samplePath(v.path.points, v.path.length, v.t);
      v.x = s.x;
      v.z = s.z;
      v.yaw = Math.atan2(s.dx, s.dz) + (v.path === broadWest || v.path === marinaWest ? Math.PI : 0);
      const yaw = Math.atan2(s.dx, s.dz);
      // `dummy` is shared with the parcel/prop builders: never inherit their scale.
      dummy.scale.set(1, 1, 1);
      if (v.type === 'danfo') {
        const i = counters.danfo++;
        dummy.position.set(v.x, 0, v.z);
        dummy.rotation.set(0, yaw, 0);
        dummy.updateMatrix();
        danfoBody.setMatrixAt(i, dummy.matrix);
        danfoStripe.setMatrixAt(i, dummy.matrix);
        v.edge = v.edge || { to: {} };
        v.wait = 0; v.gap = 99; v.leaderSpeed = 1; v.conn = false; v.yielding = false;
        v.acc = 0; v.driver = v.driver || { a: 1 }; v.isPolice = false; v.isSUV = false; v.bus = false;
        v.yawOffset = 0;
      } else if (v.type === 'keke') {
        const i = counters.keke++;
        dummy.position.set(v.x, 0, v.z);
        dummy.rotation.set(0, yaw, 0);
        dummy.updateMatrix();
        kekeBody.setMatrixAt(i, dummy.matrix);
        kekeRoof.setMatrixAt(i, dummy.matrix);
      } else {
        const i = counters.car++;
        dummy.position.set(v.x, 0, v.z);
        dummy.rotation.set(0, yaw, 0);
        dummy.updateMatrix();
        carBodies.setMatrixAt(i, dummy.matrix);
      }
    }
    danfoBody.instanceMatrix.needsUpdate = true;
    danfoStripe.instanceMatrix.needsUpdate = true;
    kekeBody.instanceMatrix.needsUpdate = true;
    kekeRoof.instanceMatrix.needsUpdate = true;
    carBodies.instanceMatrix.needsUpdate = true;
  }
  updateTraffic(0);

  function updatePedestrians(dt, elapsed) {
    for (let i = 0; i < peds.length; i++) {
      const p = peds[i];
      if (p.speed > 0) {
        p.x += p.dir * p.speed * dt;
        if (p.x > p.x1) { p.x = p.x1; p.dir = -1; }
        if (p.x < p.x0) { p.x = p.x0; p.dir = 1; }
      }
      const z = p.zFn(p.x);
      p.phase = (p.phase + dt * p.speed * 1.8) % 1;
      const swing = Math.sin((p.phase + elapsed * 0.15) * TAU) * 0.24;
      p.rig.phase = p.phase;
      p.rig.feet[0].px = p.x + swing;
      p.rig.feet[0].pz = z;
      p.rig.feet[1].px = p.x - swing;
      p.rig.feet[1].pz = z;
      dummy.position.set(p.x, 0, z);
      dummy.rotation.set(0, p.dir > 0 ? Math.PI / 2 : -Math.PI / 2, 0);
      dummy.scale.set(1, p.speed > 0 ? 1 : 1.02, 1);
      dummy.updateMatrix();
      pedMesh.setMatrixAt(i, dummy.matrix);
    }
    pedMesh.instanceMatrix.needsUpdate = true;
  }
  updatePedestrians(0, 0);
  for (let i = 0; i < peds.length; i++) {
    const p = peds[i];
    if (p.speed <= 0) continue;
    pedsAudio.push({
      placed: true, x: p.x, z: p.zFn(p.x), ax: p.x0, az: p.zFn((p.x0 + p.x1) / 2),
      ux: 1, uz: 0, len: Math.abs(p.x1 - p.x0), node: true, v: p.speed, rig: p.rig
    });
  }

  function update(dt, elapsed) {
    updateTraffic(dt);
    updatePedestrians(dt, elapsed);
    // Refresh the audio-side ped snapshot from the render-side agents.
    let k = 0;
    for (let i = 0; i < peds.length; i++) {
      const p = peds[i];
      if (p.speed <= 0) continue;
      const a = pedsAudio[k++];
      a.x = p.x;
      a.z = p.zFn(p.x);
    }
  }

  // Bounds / edge clamp used by the phone build and by anyone driving to the edge.
  function edge(controllerManager, touchControls, gamepadControls, cameraSystem) {
    const ent = controllerManager.getActiveEntity();
    if (!ent) return;
    const p = ent.position;
    const x = Math.max(BOUNDS.minX + 30, Math.min(BOUNDS.maxX - 30, p.x));
    // Keep the car on the promenade side of the seawall: the coast is curved, not a rectangle.
    const coast = marinaEdge(x) + 1.5;
    const z = Math.max(Math.max(BOUNDS.minZ + 25, coast), Math.min(BOUNDS.maxZ - 25, p.z));
    if (x === p.x && z === p.z) return;
    controllerManager.teleportActiveTo(x, z, ent.heading, p.y);
    touchControls?.reset?.();
    gamepadControls?.reset?.();
    cameraSystem?.resetForTeleport?.();
  }

  return {
    root,
    colliders,
    bounds: BOUNDS,
    spawn: SPAWN,
    teleports: TELEPORTS,
    getLocationLabel,
    update,
    edge,
    cityGrid: { sidewalks: [], footprints: [], highwayLanes: [], colliders: [] },
    boroughs: { update() {} },
    cityBlocks: { allBlocks: buildings, colliders: [], update() {}, updateLights() {} },
    streetDetails: { signalClock: { value: 0 }, signalIntersections: [], audioSignals: [], footprints: [], update() {} },
    trafficSystem: {
      cars, buses: [], peds: pedsAudio,
      network: null,
      setCollisionListener() {},
      update() {}
    },
    highwayTraffic: { cars: [], update() {} }
  };
}

// The player's car is an NYC medallion taxi in the shared controller. For the Lagos
// world we hide it and drive a danfo built from primitives instead.
export function applyPlayerDanfo(controllerManager, scene) {
  const car = controllerManager.entities.car;
  if (!car) return;
  const root = new THREE.Group();
  root.name = 'PlayerDanfo';
  const yellow = new THREE.MeshStandardNodeMaterial({ color: 0xf2b705, roughness: 0.46, metalness: 0.14 });
  const black = new THREE.MeshStandardNodeMaterial({ color: 0x15130f, roughness: 0.55 });
  const glass = new THREE.MeshStandardNodeMaterial({ color: 0x243238, roughness: 0.2, metalness: 0.4 });
  const tyre = new THREE.MeshStandardNodeMaterial({ color: 0x1b1b1b, roughness: 0.95 });

  const body = new THREE.Mesh(new THREE.BoxGeometry(2.15, 1.35, 5.0), yellow);
  body.position.y = 1.0;
  const roof = new THREE.Mesh(new THREE.BoxGeometry(2.0, 0.55, 4.35), yellow);
  roof.position.y = 1.9;
  const stripe = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.22, 5.06), black);
  stripe.position.y = 1.42;
  // The shared controller drives local +Z forward, so the windscreen and front
  // wheels belong at +Z (the first blockout had them reversed).
  const frontGlass = new THREE.Mesh(new THREE.BoxGeometry(1.85, 0.5, 0.12), glass);
  frontGlass.position.set(0, 1.72, 2.18);
  const rearGlass = frontGlass.clone(); rearGlass.position.z = -2.18;
  const sideGlassL = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.52, 3.2), glass);
  sideGlassL.position.set(-1.06, 1.72, 0);
  const sideGlassR = sideGlassL.clone(); sideGlassR.position.x = 1.06;

  // Suspension (pitch/roll/heave) is applied to the body only; the wheels stay on the road.
  const chassisPivot = new THREE.Group();
  chassisPivot.add(body, roof, stripe, frontGlass, rearGlass, sideGlassL, sideGlassR);
  root.add(chassisPivot);
  body.castShadow = true;
  roof.castShadow = true;
  body.receiveShadow = true;

  const wheelGeo = new THREE.CylinderGeometry(0.4, 0.4, 0.28, 10).rotateZ(Math.PI / 2);
  const wheels = [];
  for (const [sx, sz, front] of [[-1.02, 1.65, true], [1.02, 1.65, true], [-1.02, -1.65, false], [1.02, -1.65, false]]) {
    const steerPivot = new THREE.Group();
    steerPivot.position.set(sx, 0.4, sz);
    const tire = new THREE.Mesh(wheelGeo, tyre);
    steerPivot.add(tire);
    root.add(steerPivot);
    wheels.push({ steerPivot, tire, isFront: front });
  }

  car.mesh.visible = false;
  car.mesh = root;
  car.chassisPivot = chassisPivot;
  car.wheels = wheels;
  car.label = 'Danfo';
  car.chaseHeight = Math.max(car.chaseHeight, 3.2);
  car.chaseDistance = Math.max(car.chaseDistance, 9.5);
  root.position.copy(car.position);
  root.rotation.y = car.heading;
  scene.add(root);
  return root;
}

// Swap the NYC-specific HUD/menus for the Marina set. Call once, before the UI is queried.
export function applyMarinaUi(world) {
  const subtitle = document.querySelector('.brand-subtitle');
  if (subtitle && subtitle.firstChild) subtitle.firstChild.nodeValue = 'Lagos Island · Marina · ';
  document.getElementById('minimap-card')?.remove();
  document.getElementById('btn-open-map')?.remove();

  const golden = document.getElementById('time-golden');
  if (golden) {
    golden.dataset.time = 'lagos';
    golden.title = 'Marina Sunset';
  }

  for (const btn of document.querySelectorAll('[data-camera]')) {
    if (!['chase', 'action', 'pov'].includes(btn.dataset.camera)) btn.remove();
  }

  const modeCar = document.getElementById('mode-car');
  if (modeCar) modeCar.title = 'Danfo [2]';
  const modeCycle = document.getElementById('mode-cyclist');
  if (modeCycle) modeCycle.title = 'Okada [3]';

  const pop = document.getElementById('teleport-popover');
  if (pop) {
    const title = document.createElement('div');
    title.className = 'pop-title';
    title.textContent = 'Teleport to';
    pop.replaceChildren(title);
    for (const [key, loc] of Object.entries(world.teleports)) {
      const btn = document.createElement('button');
      btn.className = 'pop-item tp-btn';
      btn.type = 'button';
      btn.dataset.teleport = key;
      const name = document.createElement('span');
      name.className = 'pop-name';
      name.textContent = loc.name;
      const sub = document.createElement('span');
      sub.className = 'pop-sub';
      sub.textContent = loc.sub;
      btn.append(name, sub);
      pop.append(btn);
    }
  }
}
