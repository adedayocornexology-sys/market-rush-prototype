// js/marina-config.js
// Layout, naming and play-space data for the Lagos Island / Marina blockout.
// World axes: +X east along the waterfront, +Z inland (south), the lagoon at -Z.
// Distances are metres. Everything here is authored, not derived from NYC geodata.

export const MARINA_POINTS = [
  { x: -820, z: 52 },
  { x: -640, z: 38 },
  { x: -460, z: 26 },
  { x: -280, z: 15 },
  { x: -100, z: 7 },
  { x: 80, z: 2 },
  { x: 260, z: -3 },
  { x: 440, z: -11 },
  { x: 620, z: -24 },
  { x: 800, z: -42 },
  { x: 980, z: -66 }
];

export const MARINA_WIDTH = 30; // six lanes + median
export const CROSS_STREETS = [-640, -480, -320, -160, 0, 160, 320, 480, 640];
export const BROAD = { z: 150, width: 22, x0: -760, x1: 940 };
export const MARKET_LANES = [232, 287, 342];
export const MARKET_LANE_WIDTH = 9;

// Block ranges between the cross streets, used to keep every building off the road.
export const BLOCK_RANGES = [
  [-780, -648], [-632, -488], [-472, -328], [-312, -168], [-152, -8],
  [8, 152], [168, 312], [328, 472], [488, 632], [648, 940]
];

export const BOUNDS = { minX: -790, maxX: 960, minZ: -70, maxZ: 470 };

export const SPAWN = { x: -330, z: marinaZ(-330), heading: -Math.PI / 2 };

export const TELEPORTS = {
  marina: { x: -330, z: marinaZ(-330), heading: -Math.PI / 2, name: 'Marina · CMS', sub: 'Waterfront · Lagos Island' },
  bridge: { x: -740, z: marinaZ(-740) - 22, heading: -Math.PI / 2, name: 'Third Mainland View', sub: 'Lagos Lagoon' },
  broad: { x: -80, z: 150, heading: Math.PI / 2, name: 'Broad Street', sub: 'Commercial spine' },
  balogun: { x: 60, z: 287, heading: Math.PI / 2, name: 'Balogun Market', sub: 'Market lanes' },
  idumota: { x: 420, z: 342, heading: -Math.PI / 2, name: 'Idumota', sub: 'Market quarter' },
  tinubu: { x: -160, z: 180, heading: 0, name: 'Tinubu Square', sub: 'Lagos Island CBD' },
  cathedral: { x: 160, z: 180, heading: 0, name: 'Cathedral', sub: 'Marina fringe' },
  palace: { x: 480, z: 250, heading: Math.PI / 2, name: "Oba's Palace", sub: 'Iga Idunganran' }
};

// Interpolated centreline of the Marina boulevard.
export function marinaZ(x) {
  const p = MARINA_POINTS;
  if (x <= p[0].x) return p[0].z;
  if (x >= p[p.length - 1].x) return p[p.length - 1].z;
  for (let i = 0; i < p.length - 1; i++) {
    if (x <= p[i + 1].x) {
      const t = (x - p[i].x) / (p[i + 1].x - p[i].x);
      return p[i].z + (p[i + 1].z - p[i].z) * t;
    }
  }
  return 0;
}

// The lagoon edge: the promenade runs from the road edge to here.
export function marinaEdge(x) {
  return marinaZ(x) - 38;
}

// Human-readable place names for the HUD street signs.
export function getLocationLabel(x, z) {
  if (z < -55) return 'Lagos Lagoon · Third Mainland Bridge';
  if (x > 700) return 'Marina · Falomo';
  if (x < -560) return 'Marina · CMS';
  if (z > 360) return 'Idumota · Lagos Island';
  if (z > 305) return 'Balogun Market · Lagos Island';
  if (z > 245) return (x > 360 ? "Oba's Palace" : 'Balogun Market') + ' · Lagos Island';
  if (z > 205) return 'Tinubu Square · Lagos Island';
  if (z > 158) return 'Broad Street · Lagos Island';
  if (z > 120) return 'Marina · Broad Street';
  if (z > -12) return 'Marina · Lagos Island';
  return 'Lagos Lagoon · Marina';
}
