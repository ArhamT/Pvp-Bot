'use strict';

const { Vec3 } = require('vec3');
const { inspectColumnStep, HAZARD_BLOCKS, getBlockCollisionBounds } = require('./constants');

const CARDINAL_DIRS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1]
];

const DIAGONAL_DIRS = [
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1]
];

function nodeKey(x, y, z) {
  return `${x},${y},${z}`;
}

/**
 * Minimal binary min-heap for fast A* open-set pops (< 1ms per local solve).
 */
class MinHeap {
  constructor() {
    this.items = [];
  }

  get size() {
    return this.items.length;
  }

  push(node) {
    const arr = this.items;
    arr.push(node);
    let i = arr.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (arr[p].f <= arr[i].f) break;
      const tmp = arr[p];
      arr[p] = arr[i];
      arr[i] = tmp;
      i = p;
    }
  }

  pop() {
    const arr = this.items;
    if (arr.length === 0) return null;
    const top = arr[0];
    const last = arr.pop();
    if (arr.length > 0) {
      arr[0] = last;
      let i = 0;
      const n = arr.length;
      while (true) {
        const l = (i << 1) + 1;
        const r = l + 1;
        let smallest = i;
        if (l < n && arr[l].f < arr[smallest].f) smallest = l;
        if (r < n && arr[r].f < arr[smallest].f) smallest = r;
        if (smallest === i) break;
        const tmp = arr[i];
        arr[i] = arr[smallest];
        arr[smallest] = tmp;
        i = smallest;
      }
    }
    return top;
  }
}

/**
 * Checks whether a single voxel `(x, y, z)` is free of solid collision AND free of lethal/snare hazards.
 */
function isVoxelPassable(bot, x, y, z) {
  const b = bot.blockAt(new Vec3(x, y, z));
  if (!b) return true;
  if (HAZARD_BLOCKS.has(b.name)) return false;
  const bounds = getBlockCollisionBounds(b);
  return bounds === null;
}

/**
 * Checks whether a player can stand at integer voxel `(x, y, z)`:
 * - Solid non-hazard floor at `(x, y - 1, z)` (with top <= y + 0.05)
 * - No solid/hazard at feet `(x, y, z)` or head `(x, y + 1, z)`
 * - No tall fence/wall sticking up from `(x, y - 1, z)` into feet
 */
function canStandAt(bot, x, y, z, standCache) {
  const key = nodeKey(x, y, z);
  if (standCache.has(key)) return standCache.get(key);

  const below = bot.blockAt(new Vec3(x, y - 1, z));
  if (!below || HAZARD_BLOCKS.has(below.name)) {
    standCache.set(key, false);
    return false;
  }
  const belowBounds = getBlockCollisionBounds(below);
  if (!belowBounds || belowBounds.maxY > y + 0.05) {
    // Either no solid floor, OR a 1.5-tall fence/wall extending above y
    standCache.set(key, false);
    return false;
  }

  const ok = isVoxelPassable(bot, x, y, z) && isVoxelPassable(bot, x, y + 1, z);
  standCache.set(key, ok);
  return ok;
}

/**
 * Returns a small extra traversal cost if `(x, y, z)` is horizontally adjacent to cobweb/lava/fire,
 * biasing routes cleanly away from hazard edges without blocking narrow safe corridors.
 */
function hazardAdjacencyPenalty(bot, x, y, z) {
  let pen = 0;
  for (let i = 0; i < CARDINAL_DIRS.length; i++) {
    const [dx, dz] = CARDINAL_DIRS[i];
    const b = bot.blockAt(new Vec3(x + dx, y, z + dz));
    if (b && HAZARD_BLOCKS.has(b.name)) {
      pen += 0.65;
    }
  }
  return pen;
}

/**
 * Fast, bounded 3D jump-aware A* micro-navigator (`modules/local_nav.js`).
 * Solves short/mid-range obstacle detours around walls, pillars, fences, corners, cobwebs,
 * 1-block jump ledges, safe drops (<= 3b), and 1-block parkour gaps in < 1ms.
 */
class LocalNavigator {
  constructor(bot, aimer) {
    this.bot = bot;
    this.aimer = aimer;
    this.path = null;
    this.waypointIndex = 0;
    this.lastGoalPos = null;
    this.lastComputeAt = 0;
    this.lastStuckCheckPos = null;
    this.stuckTicks = 0;
  }

  reset() {
    this.path = null;
    this.waypointIndex = 0;
    this.lastGoalPos = null;
    this.lastComputeAt = 0;
    this.lastStuckCheckPos = null;
    this.stuckTicks = 0;
  }

  isActive() {
    return Boolean(this.path && this.waypointIndex < this.path.length);
  }

  /**
   * Computes a collision-free 3D grid path from the bot's current voxel to `goalPos`.
   * Returns an array of `{ x, y, z, jump }` waypoints, or `null` if no progress path exists.
   */
  computePath(goalPos, opts = {}) {
    if (!this.bot || !this.bot.entity || !this.bot.entity.position || !goalPos || typeof this.bot.blockAt !== 'function') {
      return null;
    }

    const maxNodes = opts.maxNodes || 180;
    const maxRadius = opts.maxRadius || 14;
    const goalTolerance = opts.goalTolerance !== undefined ? opts.goalTolerance : 1.35;
    const maxDrop = opts.maxDrop !== undefined ? opts.maxDrop : 3;
    const returnPartial = opts.returnPartial !== false;

    const startPos = this.bot.entity.position;
    const sx = Math.floor(startPos.x);
    const sy = Math.floor(startPos.y + 0.05);
    const sz = Math.floor(startPos.z);

    const gx = Math.floor(goalPos.x);
    const gy = Math.floor(goalPos.y + 0.05);
    const gz = Math.floor(goalPos.z);

    const hFunc = (x, y, z) => {
      const dx = Math.abs(x - gx);
      const dz = Math.abs(z - gz);
      const dy = Math.abs(y - gy);
      // Octile horizontal distance + vertical step cost
      return (dx + dz) + (Math.SQRT2 - 2) * Math.min(dx, dz) + dy * 1.35;
    };

    const open = new MinHeap();
    const gScore = new Map();
    const closed = new Set();
    const standCache = new Map();

    const startKey = nodeKey(sx, sy, sz);
    const startH = hFunc(sx, sy, sz);
    const startNode = { x: sx, y: sy, z: sz, g: 0, f: startH, h: startH, jump: false, parent: null };
    open.push(startNode);
    gScore.set(startKey, 0);

    let bestNode = startNode;
    let expanded = 0;

    const tryPush = (cur, nx, ny, nz, stepCost, jump) => {
      if (Math.abs(nx - sx) > maxRadius || Math.abs(nz - sz) > maxRadius || Math.abs(ny - sy) > 6) {
        return;
      }
      const k = nodeKey(nx, ny, nz);
      if (closed.has(k)) return;
      const ng = cur.g + stepCost + hazardAdjacencyPenalty(this.bot, nx, ny, nz);
      const prevG = gScore.get(k);
      if (prevG !== undefined && ng >= prevG) return;
      gScore.set(k, ng);
      const nh = hFunc(nx, ny, nz);
      open.push({ x: nx, y: ny, z: nz, g: ng, f: ng + nh * 1.15, h: nh, jump, parent: cur });
    };

    while (open.size > 0 && expanded < maxNodes) {
      const cur = open.pop();
      const ck = nodeKey(cur.x, cur.y, cur.z);
      if (closed.has(ck)) continue;
      closed.add(ck);
      expanded++;

      if (cur.h < bestNode.h) {
        bestNode = cur;
      }

      const distToGoal = Math.hypot((cur.x + 0.5) - goalPos.x, (cur.z + 0.5) - goalPos.z);
      if (distToGoal <= goalTolerance && Math.abs(cur.y - goalPos.y) <= 1.5) {
        bestNode = cur;
        break;
      }

      const curHasJumpHeadroom = isVoxelPassable(this.bot, cur.x, cur.y + 2, cur.z);

      // 1. Cardinal transitions: flat, 1-block jump-up, safe drop (1..maxDrop), and 1-block gap parkour
      for (let i = 0; i < CARDINAL_DIRS.length; i++) {
        const [dx, dz] = CARDINAL_DIRS[i];
        const nx = cur.x + dx;
        const nz = cur.z + dz;

        if (canStandAt(this.bot, nx, cur.y, nz, standCache)) {
          // Flat step
          tryPush(cur, nx, cur.y, nz, 1.0, false);
        } else if (curHasJumpHeadroom && canStandAt(this.bot, nx, cur.y + 1, nz, standCache)) {
          // 1-block ledge jump-up
          tryPush(cur, nx, cur.y + 1, nz, 1.45, true);
        } else if (isVoxelPassable(this.bot, nx, cur.y, nz) && isVoxelPassable(this.bot, nx, cur.y + 1, nz)) {
          // Safe drop-down 1..maxDrop blocks
          let landed = false;
          for (let drop = 1; drop <= maxDrop; drop++) {
            const ny = cur.y - drop;
            if (!isVoxelPassable(this.bot, nx, ny, nz)) break;
            if (canStandAt(this.bot, nx, ny, nz, standCache)) {
              tryPush(cur, nx, ny, nz, 1.0 + drop * 0.25, false);
              landed = true;
              break;
            }
          }

          // 1-block gap parkour jump-over (2 blocks forward in cardinal direction)
          if (!landed && curHasJumpHeadroom && isVoxelPassable(this.bot, nx, cur.y + 2, nz)) {
            const jx = cur.x + dx * 2;
            const jz = cur.z + dz * 2;
            if (canStandAt(this.bot, jx, cur.y, jz, standCache)) {
              tryPush(cur, jx, cur.y, jz, 2.35, true);
            }
          }
        }
      }

      // 2. Diagonal transitions (STRICT corner clearance on BOTH cardinal neighbors -> zero corner snagging!)
      for (let i = 0; i < DIAGONAL_DIRS.length; i++) {
        const [dx, dz] = DIAGONAL_DIRS[i];
        const nx = cur.x + dx;
        const nz = cur.z + dz;

        const c1Flat = isVoxelPassable(this.bot, cur.x + dx, cur.y, cur.z) &&
          isVoxelPassable(this.bot, cur.x + dx, cur.y + 1, cur.z);
        const c2Flat = isVoxelPassable(this.bot, cur.x, cur.y, cur.z + dz) &&
          isVoxelPassable(this.bot, cur.x, cur.y + 1, cur.z + dz);

        if (c1Flat && c2Flat && canStandAt(this.bot, nx, cur.y, nz, standCache)) {
          tryPush(cur, nx, cur.y, nz, Math.SQRT2, false);
          continue;
        }

        // Diagonal 1-block step-up only if both corners are clear at y+1 and y+2
        if (
          curHasJumpHeadroom &&
          isVoxelPassable(this.bot, cur.x + dx, cur.y + 1, cur.z) &&
          isVoxelPassable(this.bot, cur.x + dx, cur.y + 2, cur.z) &&
          isVoxelPassable(this.bot, cur.x, cur.y + 1, cur.z + dz) &&
          isVoxelPassable(this.bot, cur.x, cur.y + 2, cur.z + dz) &&
          canStandAt(this.bot, nx, cur.y + 1, nz, standCache)
        ) {
          tryPush(cur, nx, cur.y + 1, nz, 1.9, true);
        }
      }
    }

    if (bestNode === startNode) return null;
    if (!returnPartial) {
      const endDist = Math.hypot((bestNode.x + 0.5) - goalPos.x, (bestNode.z + 0.5) - goalPos.z);
      if (endDist > goalTolerance + 1.0) return null;
    }

    const waypoints = [];
    let cur = bestNode;
    while (cur && cur.parent) {
      waypoints.push({ x: cur.x, y: cur.y, z: cur.z, jump: cur.jump });
      cur = cur.parent;
    }
    waypoints.reverse();
    return waypoints.length > 0 ? waypoints : null;
  }

  /**
   * Drives one tick of movement along the computed 3D path toward `goalPos`.
   * Returns `true` while actively steering along a valid local detour, `false` if reached or unavailable.
   */
  stepTowardsGoal(goalPos, opts = {}) {
    if (!this.bot || !this.bot.entity || !this.bot.entity.position || !goalPos) {
      this.reset();
      return false;
    }

    const now = Date.now();
    const pos = this.bot.entity.position;
    const replanMs = opts.replanMs !== undefined ? opts.replanMs : 250;
    const goalMoved = !this.lastGoalPos || this.lastGoalPos.distanceTo(goalPos) > 1.5;

    // Advance past any already-reached waypoints
    while (this.path && this.waypointIndex < this.path.length) {
      const wp = this.path[this.waypointIndex];
      const hDist = Math.hypot((wp.x + 0.5) - pos.x, (wp.z + 0.5) - pos.z);
      const yDiff = Math.abs(wp.y - pos.y);
      if (hDist <= 0.52 && yDiff <= 0.75) {
        this.waypointIndex++;
      } else {
        break;
      }
    }

    const offPath = Boolean(
      this.path &&
      this.waypointIndex < this.path.length &&
      Math.hypot((this.path[this.waypointIndex].x + 0.5) - pos.x, (this.path[this.waypointIndex].z + 0.5) - pos.z) > 3.2
    );

    // Track stall on current path to trigger immediate replan
    if (this.lastStuckCheckPos && pos.distanceTo(this.lastStuckCheckPos) < 0.06) {
      this.stuckTicks++;
    } else {
      this.stuckTicks = 0;
    }
    this.lastStuckCheckPos = pos.clone();

    const needReplan = !this.path ||
      this.waypointIndex >= this.path.length ||
      offPath ||
      this.stuckTicks >= 5 ||
      (goalMoved && (now - this.lastComputeAt) >= replanMs) ||
      (now - this.lastComputeAt) >= 650;

    if (needReplan) {
      const nextPath = this.computePath(goalPos, opts);
      this.lastComputeAt = now;
      this.lastGoalPos = goalPos.clone();
      this.stuckTicks = 0;
      if (!nextPath || nextPath.length === 0) {
        this.reset();
        return false;
      }
      this.path = nextPath;
      this.waypointIndex = 0;
    }

    const wp = this.path[this.waypointIndex];
    if (!wp) {
      this.reset();
      return false;
    }

    const tx = wp.x + 0.5;
    const tz = wp.z + 0.5;
    const dx = tx - pos.x;
    const dz = tz - pos.z;
    const hDist = Math.hypot(dx, dz);
    const desiredYaw = Math.atan2(-dx, -dz);

    if (this.aimer) {
      this.aimer.stepTowardsAngles(desiredYaw, 0.0, { speedMultiplier: 2.0, toleranceRad: 0.22 });
    }

    // Determine whether to jump right now (planned jump waypoint OR live 1-high ledge ahead)
    const fx = -Math.sin(desiredYaw);
    const fz = -Math.cos(desiredYaw);
    const stepAhead = inspectColumnStep(this.bot, pos.x + fx * 0.65, pos.y, pos.z + fz * 0.65);
    const nextWp = this.path[this.waypointIndex + 1];
    const shouldJump = Boolean(
      this.bot.entity.isInWater ||
      (
        this.bot.entity.onGround &&
        (
          (wp.jump && hDist <= 1.55) ||
          (wp.y > pos.y + 0.5 && hDist <= 1.45) ||
          (nextWp && nextWp.jump && hDist <= 0.85) ||
          stepAhead.needsJump ||
          (this.bot.entity.isCollidedHorizontally && !stepAhead.blocked)
        )
      )
    );

    if (typeof this.bot.setControlState === 'function') {
      this.bot.setControlState('sneak', false);
      this.bot.setControlState('forward', true);
      this.bot.setControlState('back', false);
      this.bot.setControlState('left', false);
      this.bot.setControlState('right', false);
      this.bot.setControlState('sprint', this.bot.food > 6 && !this.bot.entity.isInWater && hDist > 0.65);
      this.bot.setControlState('jump', shouldJump);
    }
    return true;
  }
}

module.exports = {
  LocalNavigator,
  canStandAt,
  isVoxelPassable
};
