// Coalition colours and the mapping from object kind to render bucket.

import { KIND } from "./parser/acmi.js";

export const COLORS = {
  Red: 0xff5555,
  Blue: 0x4d9bff,
  Green: 0x3ddc84,
  Grey: 0xb3bcc6,
  Violet: 0xb478ff,
  Orange: 0xff9a3d,
  Yellow: 0xffd84d,
  Cyan: 0x4fe3e3,
  White: 0xffffff,
};

export const DEFAULT_COLOR = COLORS.Grey;

export function colorOf(name) {
  const c = COLORS[name];
  return c === undefined ? DEFAULT_COLOR : c;
}

// Render buckets. Solid instanced geometry for anything you want to read the
// attitude of; a single point cloud for the swarm of shells, flares and chaff.
export const BUCKET = {
  AIR: 0,
  WEAPON: 1,
  GROUND: 2,
  SHIP: 3,
  POINT: 4,
};
export const BUCKET_COUNT = 5;

const KIND_TO_BUCKET = new Uint8Array(16).fill(BUCKET.POINT);
KIND_TO_BUCKET[KIND.PLANE] = BUCKET.AIR;
KIND_TO_BUCKET[KIND.HELI] = BUCKET.AIR;
KIND_TO_BUCKET[KIND.MISSILE] = BUCKET.WEAPON;
KIND_TO_BUCKET[KIND.BOMB] = BUCKET.WEAPON;
KIND_TO_BUCKET[KIND.SHIP] = BUCKET.SHIP;
KIND_TO_BUCKET[KIND.VEHICLE] = BUCKET.GROUND;
KIND_TO_BUCKET[KIND.STATIC] = BUCKET.GROUND;
KIND_TO_BUCKET[KIND.HUMAN] = BUCKET.GROUND;

export function bucketOf(kind) {
  return KIND_TO_BUCKET[kind];
}

// Nominal world size (metres) and the apparent size floor (pixels) per bucket.
export const BUCKET_SIZE = [26, 10, 14, 90, 0];
export const BUCKET_MIN_PIXELS = [13, 8, 7, 13, 0];
