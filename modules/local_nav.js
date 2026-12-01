'use strict';

const { Vec3 } = require('vec3');
const { inspectColumnStep, HAZARD_BLOCKS, getBlockCollisionBounds, packBlockKey } = require('./constants');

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

// Reusable probe to eliminate Vec3 allocations inside hot A* loops
const _navProbe = new Vec3(0, 0, 0);

/**
 * Minimal binary min-heap for fast A* open-set pops (< 0.5ms per local solve).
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
 * Reads and caches a voxel's collision/hazard properties once per A* solve.
 * Returns `{ passable, hazard, maxY }` (`maxY === null` if non-solid).
 */
function sampleVoxel(bot, x, y, z, voxelCache) {
  const key = packBlockKey(x, y, z);
  let info = voxelCache ? voxelCache.get(key) : undefined;
  if (info !== undefined) return info;

  _navProbe.x = x;
  _navProbe.y = y;
  _navProbe.z = z;
  const b = bot.blockAt(_navProbe);
  if (!b) {
    info = { passable: true, hazard: false, maxY: null };
  } else {
    const hazard = HAZARD_BLOCKS.has(b.name);
    const bounds = getBlockCollisionBounds(b);
    info = {
      passable: !hazard && bounds === null,
      hazard,
      maxY: bounds ? bounds.maxY : null
    };
  }
  if (voxelCache) voxelCache.set(key, info);
  return info;
}

function isVoxelPassable(bot, x, y, z, voxelCache = null) {
  return sampleVoxel(bot, x, y, z, voxelCache).passable;
}

/**
 * Checks whether a player can stand at integer voxel `(x, y, z)`:
 * - Solid non-hazard floor at `(x, y - 1, z)` (with top <= y + 0.05; excludes 1.5b fences/walls)
 * - No solid/hazard at feet `(x, y, z)` or head `(x, y + 1, z)`
 */
function canStandAt(bot, x, y, z, standCache = null, voxelCache = null) {
  const key = packBlockKey(x, y, z);
  if (standCache && standCache.has(key)) return standCache.get(key);

  const below = sampleVoxel(bot, x, y - 1, z, voxelCache);
  if (below.hazard || below.maxY === null || below.maxY > y + 0.05) {
    if (standCache) standCache.set(key, false);
    return false;
  }

  const ok = isVoxelPassable(bot, x, y, z, voxelCache) && isVoxelPassable(bot, x, y + 1, z, voxelCache);
  if (standCache) standCache.set(key, ok);
  return ok;
}

/**
 * Soft traversal penalty when adjacent to cobweb/lava/fire so routes stay centered away from hazard edges.
 */
function hazardAdjacencyPenalty(bot, x, y, z, voxelCache) {
  let pen = 0;
  for (let i = 0; i < CARDINAL_DIRS.length; i++) {
    const [dx, dz] = CARDINAL_DIRS[i];
    if (sampleVoxel(bot, x + dx, y, z + dz, voxelCache).hazard) {
      pen += 0.65;
    }
  }
  return pen;
}

/**
 * Fast, bounded 3D jump-aware A* micro-navigator (`modules/local_nav.js`).
 * Solves short/mid-range obstacle detours around walls, pillars, fences, corners, cobwebs,
 * 1-block jump ledges, safe drops (<= 3b), and 1-block parkour gaps with zero string/Vec3 churn.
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
      return (dx + dz) + (Math.SQRT2 - 2) * Math.min(dx, dz) + dy * 1.35;
    };

    const open = new MinHeap();
    const gScore = new Map();
    const closed = new Set();
    const standCache = new Map();
    const voxelCache = new Map();

    const startKey = packBlockKey(sx, sy, sz);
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
      const k = packBlockKey(nx, ny, nz);
      if (closed.has(k)) return;
      const ng = cur.g + stepCost + hazardAdjacencyPenalty(this.bot, nx, ny, nz, voxelCache);
      const prevG = gScore.get(k);
      if (prevG !== undefined && ng >= prevG) return;
      gScore.set(k, ng);
      const nh = hFunc(nx, ny, nz);
      open.push({ x: nx, y: ny, z: nz, g: ng, f: ng + nh * 1.15, h: nh, jump, parent: cur });
    };

    while (open.size > 0 && expanded < maxNodes) {
      const cur = open.pop();
      const ck = packBlockKey(cur.x, cur.y, cur.z);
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

      const curHasJumpHeadroom = isVoxelPassable(this.bot, cur.x, cur.y + 2, cur.z, voxelCache);

      // 1. Cardinal transitions: flat, 1-block jump-up, safe drop (1..maxDrop), and 1-block gap parkour
      for (let i = 0; i < CARDINAL_DIRS.length; i++) {
        const [dx, dz] = CARDINAL_DIRS[i];
        const nx = cur.x + dx;
        const nz = cur.z + dz;

        if (canStandAt(this.bot, nx, cur.y, nz, standCache, voxelCache)) {
          tryPush(cur, nx, cur.y, nz, 1.0, false);
        } else if (curHasJumpHeadroom && canStandAt(this.bot, nx, cur.y + 1, nz, standCache, voxelCache)) {
          tryPush(cur, nx, cur.y + 1, nz, 1.45, true);
        } else if (isVoxelPassable(this.bot, nx, cur.y, nz, voxelCache) && isVoxelPassable(this.bot, nx, cur.y + 1, nz, voxelCache)) {
          let landed = false;
          for (let drop = 1; drop <= maxDrop; drop++) {
            const ny = cur.y - drop;
            if (!isVoxelPassable(this.bot, nx, ny, nz, voxelCache)) break;
            if (canStandAt(this.bot, nx, ny, nz, standCache, voxelCache)) {
              tryPush(cur, nx, ny, nz, 1.0 + drop * 0.25, false);
              landed = true;
              break;
            }
          }

          if (!landed && curHasJumpHeadroom && isVoxelPassable(this.bot, nx, cur.y + 2, nz, voxelCache)) {
            const jx = cur.x + dx * 2;
            const jz = cur.z + dz * 2;
            if (canStandAt(this.bot, jx, cur.y, jz, standCache, voxelCache)) {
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

        const c1Flat = isVoxelPassable(this.bot, cur.x + dx, cur.y, cur.z, voxelCache) &&
          isVoxelPassable(this.bot, cur.x + dx, cur.y + 1, cur.z, voxelCache);
        const c2Flat = isVoxelPassable(this.bot, cur.x, cur.y, cur.z + dz, voxelCache) &&
          isVoxelPassable(this.bot, cur.x, cur.y + 1, cur.z + dz, voxelCache);

        if (c1Flat && c2Flat && canStandAt(this.bot, nx, cur.y, nz, standCache, voxelCache)) {
          tryPush(cur, nx, cur.y, nz, Math.SQRT2, false);
          continue;
        }

        if (
          curHasJumpHeadroom &&
          isVoxelPassable(this.bot, cur.x + dx, cur.y + 1, cur.z, voxelCache) &&
          isVoxelPassable(this.bot, cur.x + dx, cur.y + 2, cur.z, voxelCache) &&
          isVoxelPassable(this.bot, cur.x, cur.y + 1, cur.z + dz, voxelCache) &&
          isVoxelPassable(this.bot, cur.x, cur.y + 2, cur.z + dz, voxelCache) &&
          canStandAt(this.bot, nx, cur.y + 1, nz, standCache, voxelCache)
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
   * Includes 1-step flat lookahead smoothing and horizontal corner-snag unhook.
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

    // 1-step flat lookahead smoothing: if next waypoint is flat, non-jump, and midpoint is clear, aim at it
    const nextWp = this.path[this.waypointIndex + 1];
    let steerWp = wp;
    if (
      nextWp &&
      !wp.jump &&
      !nextWp.jump &&
      wp.y === nextWp.y &&
      Math.abs(wp.y - pos.y) <= 0.35
    ) {
      const midX = (pos.x + (nextWp.x + 0.5)) * 0.5;
      const midZ = (pos.z + (nextWp.z + 0.5)) * 0.5;
      const midCol = inspectColumnStep(this.bot, midX, pos.y, midZ);
      if (!midCol.blocked && !midCol.needsJump && !midCol.hasHazard && midCol.hasFloor) {
        steerWp = nextWp;
      }
    }

    const tx = steerWp.x + 0.5;
    const tz = steerWp.z + 0.5;
    const dx = tx - pos.x;
    const dz = tz - pos.z;
    const hDist = Math.hypot(dx, dz);
    const desiredYaw = Math.atan2(-dx, -dz);

    if (this.aimer) {
      this.aimer.stepTowardsAngles(desiredYaw, 0.0, { speedMultiplier: 2.0, toleranceRad: 0.22 });
    }

    const fx = -Math.sin(desiredYaw);
    const fz = -Math.cos(desiredYaw);
    const stepAhead = inspectColumnStep(this.bot, pos.x + fx * 0.65, pos.y, pos.z + fz * 0.65);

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

    // Corner-snag unhook: if scraping a 2-high corner while following path, nudge laterally toward open side
    let strafeLeft = false;
    let strafeRight = false;
    if (this.bot.entity.isCollidedHorizontally && stepAhead.blocked) {
      const rx = Math.cos(desiredYaw);
      const rz = -Math.sin(desiredYaw);
      const lCol = inspectColumnStep(this.bot, pos.x - rx * 0.55, pos.y, pos.z - rz * 0.55);
      const rCol = inspectColumnStep(this.bot, pos.x + rx * 0.55, pos.y, pos.z + rz * 0.55);
      if (!lCol.blocked && rCol.blocked) strafeLeft = true;
      else if (!rCol.blocked && lCol.blocked) strafeRight = true;
    }

    if (typeof this.bot.setControlState === 'function') {
      this.bot.setControlState('sneak', false);
      this.bot.setControlState('forward', true);
      this.bot.setControlState('back', false);
      this.bot.setControlState('left', strafeLeft);
      this.bot.setControlState('right', strafeRight);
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
