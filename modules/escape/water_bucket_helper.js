'use strict';

const { Vec3 } = require('vec3');
const { findInventoryItem, ensureItemHeld, findNearestLiquidSource } = require('../inventory_utils');
const { canSeeBlockFace, findVisiblePlacementRef } = require('../placement_los');

/**
 * Unified anti-cheat-safe Water Bucket FSM (`EQUIP_PLACE -> PICKUP_WAIT`)
 * shared by Cobweb Escape, Fire Extinguish, and Lava Escape.
 * - Aims at the solid floor block beneath cobwebs/feet & places via `activateBlock`/`activateItem` reliably
 * - Enforces 1-tick post-swap settle (`!eq.swapped && eq.held`) and aim alignment
 * - Nether dimension guard + place timeout so it never stalls forever
 */
class WaterBucketController {
  constructor(bot, aimer) {
    this.bot = bot;
    this.aimer = aimer;
    this.state = 'IDLE'; // 'IDLE' | 'EQUIP_PLACE' | 'PICKUP_WAIT'
    this.kind = null; // 'cobweb' | 'fire' | 'lava'
    this.targetPos = null;
    this.ticks = 0;
    this.elapsedTicks = 0;
    this.placeTicks = 0;
    this.retryCount = 0;
    this.lastPlacedAt = { cobweb: 0, fire: 0, lava: 0 };
    this.failedUntil = { cobweb: 0, fire: 0, lava: 0 };
  }

  isActive(kind = null) {
    if (this.state === 'IDLE') return false;
    return kind ? this.kind === kind : true;
  }

  cancel() {
    this.state = 'IDLE';
    this.kind = null;
    this.targetPos = null;
    this.ticks = 0;
    this.elapsedTicks = 0;
    this.placeTicks = 0;
    this.retryCount = 0;
  }

  isInNether() {
    const dim = String((this.bot && this.bot.game && this.bot.game.dimension) || '').toLowerCase();
    return dim.includes('nether');
  }

  canStart(kind, cooldownMs = 2500, now = Date.now()) {
    if (this.isInNether()) return false;
    if (this.state !== 'IDLE' && this.kind !== kind) return false;
    if (now < (this.failedUntil[kind] || 0)) return false;
    if ((now - (this.lastPlacedAt[kind] || 0)) < cooldownMs) return false;
    return Boolean(findInventoryItem(this.bot, 'water_bucket'));
  }

  findNearestWater(centerPos, maxRadius = 3) {
    const found = findNearestLiquidSource(this.bot, this.aimer, centerPos, 4.3, {
      liquidName: 'water',
      maxRadius
    });
    return found ? found.pos : null;
  }

  _isRayClearOfCobweb(aimPos) {
    if (!aimPos || !this.bot || !this.bot.entity || !this.bot.entity.position || typeof this.bot.blockAt !== 'function') {
      return true;
    }
    const eye = this.aimer && typeof this.aimer.getEyePosition === 'function'
      ? this.aimer.getEyePosition()
      : this.bot.entity.position.offset(0, 1.62, 0);
    const dx = aimPos.x - eye.x;
    const dy = aimPos.y - eye.y;
    const dz = aimPos.z - eye.z;
    const steps = 8;
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      const b = this.bot.blockAt(new Vec3(
        Math.floor(eye.x + dx * t),
        Math.floor(eye.y + dy * t),
        Math.floor(eye.z + dz * t)
      ));
      if (b && b.name === 'cobweb') return false;
    }
    return true;
  }

  /**
   * Finds the highest-priority visible solid surface to raycast-place water with `use_item`
   * so water either spawns directly inside `targetPos` (cobweb/fire) or immediately flows into it.
   *
   * IMPORTANT (Vanilla/Paper Cobweb Outline Mechanic):
   * `BucketItem.use()` raycasts against `ClipContext.Block.OUTLINE`, and cobwebs have a full 1x1x1
   * outline shape! Aiming straight down through a cobweb hits the cobweb itself rather than the floor.
   * For `kind === 'cobweb'`, we therefore prioritize a CLEAR adjacent floor block (1b beside the web,
   * ray unobstructed by cobweb) so water reliably spawns and flows straight into the cobweb to break it,
   * with fallbacks to bot feet floor, adjacent wall face, and direct floor beneath the web.
   */
  _findBestWaterPlacementPoint(targetPos, kind = null, retryCount = 0) {
    if (!this.bot || !this.bot.entity || !this.bot.entity.position || typeof this.bot.blockAt !== 'function') {
      return null;
    }
    const opts = { aimer: this.aimer, maxReach: 4.4 };
    const candidates = [];
    const addCandidate = (pt) => {
      if (!pt) return;
      for (let i = 0; i < candidates.length; i++) {
        if (candidates[i].distanceTo(pt) < 0.15) return;
      }
      candidates.push(pt);
    };

    if (kind === 'cobweb') {
      const botFeet = this.bot.entity.position.floored();
      const botFeetBlock = this.bot.blockAt(botFeet);

      // 1. Clear adjacent floor block 1b beside cobweb (raycast clear of cobweb -> water flows into web & breaks it!)
      if (targetPos) {
        const adjDirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
        const scoredAdj = [];
        for (const [dx, dz] of adjDirs) {
          const adjAirPos = targetPos.offset(dx, 0, dz);
          const adjAir = this.bot.blockAt(adjAirPos);
          if (adjAir && (adjAir.boundingBox === 'block' || adjAir.name === 'cobweb')) continue;
          const adjFloorPos = targetPos.offset(dx, -1, dz);
          const adjFloor = this.bot.blockAt(adjFloorPos);
          if (!adjFloor || adjFloor.boundingBox !== 'block') continue;
          const vis = canSeeBlockFace(this.bot, adjFloorPos, new Vec3(0, 1, 0), opts);
          if (!vis || !vis.aimPos) continue;
          const clear = this._isRayClearOfCobweb(vis.aimPos);
          const dist = vis.aimPos.distanceTo(this.bot.entity.position);
          scoredAdj.push({ aimPos: vis.aimPos, score: (clear ? 100 : 0) - dist });
        }
        scoredAdj.sort((a, b) => b.score - a.score);
        for (const s of scoredAdj) addCandidate(s.aimPos);
      }

      // 2. Floor beneath bot's own feet when bot feet are not inside a cobweb (edge-clipped cobweb)
      if (!botFeetBlock || botFeetBlock.name !== 'cobweb') {
        const botFloorPos = botFeet.offset(0, -1, 0);
        const botFloor = this.bot.blockAt(botFloorPos);
        if (botFloor && botFloor.boundingBox === 'block') {
          const vis = canSeeBlockFace(this.bot, botFloorPos, new Vec3(0, 1, 0), opts);
          if (vis && vis.aimPos && this._isRayClearOfCobweb(vis.aimPos)) {
            addCandidate(vis.aimPos);
          }
        }
      }

      // 3. Adjacent solid wall/ceiling face pointing into targetPos (works in 1x1 cobweb pits / head-level webs)
      if (targetPos) {
        const sideRef = findVisiblePlacementRef(this.bot, targetPos, opts);
        if (sideRef && sideRef.aimPos) addCandidate(sideRef.aimPos);

        // 4. Direct floor beneath cobweb (places on top of/into web when surrounded by cobwebs)
        const floorPos = targetPos.offset(0, -1, 0);
        const floorBlock = this.bot.blockAt(floorPos);
        if (floorBlock && floorBlock.boundingBox === 'block') {
          const vis = canSeeBlockFace(this.bot, floorPos, new Vec3(0, 1, 0), opts);
          if (vis && vis.aimPos) addCandidate(vis.aimPos);
        }
      }

      if (candidates.length === 0) return null;
      const idx = Math.min(Math.max(0, retryCount || 0), candidates.length - 1);
      return candidates[idx];
    }

    if (targetPos) {
      // 1. Direct floor beneath target (fire/lava)
      const floorPos = targetPos.offset(0, -1, 0);
      const floorBlock = this.bot.blockAt(floorPos);
      if (floorBlock && floorBlock.boundingBox === 'block') {
        const vis = canSeeBlockFace(this.bot, floorPos, new Vec3(0, 1, 0), opts);
        if (vis && vis.aimPos) addCandidate(vis.aimPos);
      }

      // 2. Any adjacent solid wall/ceiling face pointing into targetPos
      const sideRef = findVisiblePlacementRef(this.bot, targetPos, opts);
      if (sideRef && sideRef.aimPos) addCandidate(sideRef.aimPos);
    }

    // 3. Floor beneath bot's own feet
    const botFeet = this.bot.entity.position.floored();
    const botFloorPos = botFeet.offset(0, -1, 0);
    const botFloor = this.bot.blockAt(botFloorPos);
    if (botFloor && botFloor.boundingBox === 'block') {
      const vis = canSeeBlockFace(this.bot, botFloorPos, new Vec3(0, 1, 0), opts);
      if (vis && vis.aimPos) addCandidate(vis.aimPos);
    }

    // 4. Adjacent floor block around targetPos at same Y-1
    if (targetPos) {
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const adjFloorPos = targetPos.offset(dx, -1, dz);
        const adjFloor = this.bot.blockAt(adjFloorPos);
        if (!adjFloor || adjFloor.boundingBox !== 'block') continue;
        const vis = canSeeBlockFace(this.bot, adjFloorPos, new Vec3(0, 1, 0), opts);
        if (vis && vis.aimPos) addCandidate(vis.aimPos);
      }
    }

    if (candidates.length === 0) return null;
    const idx = Math.min(Math.max(0, retryCount || 0), candidates.length - 1);
    return candidates[idx];
  }

  /**
   * Advances or starts a water-bucket place-and-pickup cycle.
   * `options`: `{ kind, targetPos, aimPoint, pitchOverride, pickupTicks, checkStillNeeded }`
   */
  tick(options) {
    if (!this.bot || !this.bot.entity || !this.bot.entity.position || this.isInNether()) {
      this.cancel();
      return false;
    }

    const now = Date.now();
    const kind = options.kind;
    const pickupTicks = options.pickupTicks !== undefined ? options.pickupTicks : 5;

    if (this.state === 'PICKUP_WAIT' && this.kind === kind) {
      this.ticks--;
      this.elapsedTicks = (this.elapsedTicks || 0) + 1;
      const stillNeeded = typeof options.checkStillNeeded === 'function' ? options.checkStillNeeded() : false;
      const emptyBucket = findInventoryItem(this.bot, 'bucket');
      const waterSrc = this.findNearestWater(this.targetPos || this.bot.entity.position, 3);

      // If water didn't spawn after 3 ticks and we still have a full water_bucket, retry placement on next candidate!
      const maxRetries = kind === 'cobweb' ? 3 : 2;
      if (
        stillNeeded &&
        this.elapsedTicks >= 3 &&
        !waterSrc &&
        this.retryCount < maxRetries &&
        findInventoryItem(this.bot, 'water_bucket')
      ) {
        this.retryCount++;
        this.state = 'EQUIP_PLACE';
        this.placeTicks = 0;
        this.elapsedTicks = 0;
        return true;
      }

      // For cobwebs, water needs 4–9 ticks (200–450ms) to flow & wash the web away!
      // Scoop immediately once the cobweb/fire is gone (`!stillNeeded && elapsedTicks >= 2`),
      // OR only force-scoop while `stillNeeded` after `minHoldWhileNeeded` ticks (10 ticks for cobweb).
      const minFlowTicks = options.minFlowTicks !== undefined ? options.minFlowTicks : (kind === 'cobweb' ? 2 : 1);
      const minHoldWhileNeeded = options.minHoldWhileNeeded !== undefined
        ? options.minHoldWhileNeeded
        : (kind === 'cobweb' ? 10 : Math.max(2, pickupTicks - 2));
      const readyToScoop = (!stillNeeded && this.elapsedTicks >= minFlowTicks) ||
        (stillNeeded && this.elapsedTicks >= minHoldWhileNeeded);

      if (readyToScoop && emptyBucket && waterSrc) {
        const aim = this.aimer
          ? this.aimer.stepTowardsPoint(waterSrc.offset(0.5, 0.35, 0.5), {
              speedMultiplier: 2.6,
              toleranceRad: 0.22,
              force: true,
              requireServerSync: true
            })
          : { aligned: true };
        const eq = ensureItemHeld(this.bot, emptyBucket);
        if (!eq.swapped && eq.held && aim.aligned) {
          if (typeof this.bot.activateItem === 'function') {
            this.bot.activateItem(false);
          }
          this.cancel();
          return false;
        }
        return true;
      }

      if (this.ticks <= 0 || (!stillNeeded && !emptyBucket)) {
        if (stillNeeded) {
          this.failedUntil[kind] = now + (kind === 'cobweb' ? 200 : 2200);
        }
        this.cancel();
        return false;
      }
      return true;
    }

    // Start or continue EQUIP_PLACE
    const wb = findInventoryItem(this.bot, 'water_bucket');
    if (!wb) {
      this.cancel();
      return false;
    }

    if (this.state !== 'EQUIP_PLACE' || this.kind !== kind) {
      this.placeTicks = 0;
    }
    this.kind = kind;
    this.state = 'EQUIP_PLACE';
    this.placeTicks++;

    const maxPlaceTicks = kind === 'cobweb' ? 24 : 14;
    if (this.placeTicks > maxPlaceTicks) {
      this.failedUntil[kind] = now + (kind === 'cobweb' ? 200 : 2200);
      this.cancel();
      return false;
    }

    if (options.targetPos) {
      this.targetPos = options.targetPos.floored();
    } else if (!this.targetPos) {
      this.targetPos = this.bot.entity.position.floored();
    }

    // Find an exact visible solid face (for cobwebs: clear adjacent floor first so `use_item` raycast
    // does not collide with the cobweb's 1x1x1 outline shape; switches candidate on retryCount > 0!)
    const bestAimPoint = kind === 'cobweb'
      ? this._findBestWaterPlacementPoint(this.targetPos, 'cobweb', this.retryCount)
      : (this._findBestWaterPlacementPoint(this.targetPos, kind, this.retryCount) || options.aimPoint || null);

    let aim = { aligned: true };
    if (this.aimer) {
      if (bestAimPoint) {
        aim = this.aimer.stepTowardsPoint(bestAimPoint, {
          speedMultiplier: 3.0,
          toleranceRad: 0.15,
          force: true,
          requireServerSync: true
        });
      } else if (options.aimPoint) {
        aim = this.aimer.stepTowardsPoint(options.aimPoint, {
          speedMultiplier: 2.8,
          toleranceRad: 0.12,
          force: true,
          requireServerSync: true
        });
      } else {
        const pitch = options.pitchOverride !== undefined ? options.pitchOverride : -Math.PI / 2;
        aim = this.aimer.stepTowardsAngles(this.bot.entity.yaw, pitch, {
          speedMultiplier: 2.8,
          toleranceRad: 0.12,
          force: true,
          requireServerSync: true
        });
      }
    }

    const eq = ensureItemHeld(this.bot, wb);
    if (eq.swapped || !eq.held || !aim.aligned) {
      return true;
    }

    // Buckets in Minecraft use `use_item` (`activateItem(false)`) which server-side raycasts along the
    // server-synced look vector. Do NOT call `bot.placeBlock` (it waits 5s for blockUpdate on Paper/Vanilla!).
    if (typeof this.bot.activateItem === 'function') {
      this.bot.activateItem(false);
    }

    this.lastPlacedAt[kind] = now;
    this.state = 'PICKUP_WAIT';
    this.ticks = pickupTicks;
    this.elapsedTicks = 0;
    this.placeTicks = 0;
    return true;
  }
}

module.exports = { WaterBucketController };
