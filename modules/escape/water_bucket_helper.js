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

  /**
   * Finds the highest-priority visible solid surface to raycast-place water with `use_item`
   * so water either spawns directly inside `targetPos` (cobweb/fire) or immediately flows into it:
   * 1. Top face of solid block directly beneath `targetPos`
   * 2. Any adjacent solid block face pointing into `targetPos` (works for floating/head-level cobwebs!)
   * 3. Top face of solid block beneath the bot's own feet (flows horizontally into edge cobwebs!)
   * 4. Top face of any solid floor block 1 block horizontally adjacent to `targetPos`
   */
  _findBestWaterPlacementPoint(targetPos) {
    if (!this.bot || !this.bot.entity || !this.bot.entity.position || typeof this.bot.blockAt !== 'function') {
      return null;
    }
    const opts = { aimer: this.aimer, maxReach: 4.4 };

    if (targetPos) {
      // 1. Direct floor beneath cobweb/target
      const floorPos = targetPos.offset(0, -1, 0);
      const floorBlock = this.bot.blockAt(floorPos);
      if (floorBlock && floorBlock.boundingBox === 'block') {
        const vis = canSeeBlockFace(this.bot, floorPos, new Vec3(0, 1, 0), opts);
        if (vis && vis.aimPos) return vis.aimPos;
      }

      // 2. Any adjacent solid wall/ceiling face pointing into targetPos
      const sideRef = findVisiblePlacementRef(this.bot, targetPos, opts);
      if (sideRef && sideRef.aimPos) return sideRef.aimPos;
    }

    // 3. Floor beneath bot's own feet (water flows 1b horizontally into edge-clipped cobweb!)
    const botFeet = this.bot.entity.position.floored();
    const botFloorPos = botFeet.offset(0, -1, 0);
    const botFloor = this.bot.blockAt(botFloorPos);
    if (botFloor && botFloor.boundingBox === 'block') {
      const vis = canSeeBlockFace(this.bot, botFloorPos, new Vec3(0, 1, 0), opts);
      if (vis && vis.aimPos) return vis.aimPos;
    }

    // 4. Adjacent floor block around targetPos at same Y-1
    if (targetPos) {
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const adjFloorPos = targetPos.offset(dx, -1, dz);
        const adjFloor = this.bot.blockAt(adjFloorPos);
        if (!adjFloor || adjFloor.boundingBox !== 'block') continue;
        const vis = canSeeBlockFace(this.bot, adjFloorPos, new Vec3(0, 1, 0), opts);
        if (vis && vis.aimPos) return vis.aimPos;
      }
    }

    return null;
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

      // If water didn't spawn after 3 ticks and we still have a full water_bucket, retry placement once immediately!
      if (
        stillNeeded &&
        this.elapsedTicks >= 3 &&
        !waterSrc &&
        this.retryCount < 1 &&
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
          this.failedUntil[kind] = now + 2200;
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

    if (this.placeTicks > 14) {
      this.failedUntil[kind] = now + 2200;
      this.cancel();
      return false;
    }

    if (options.targetPos) {
      this.targetPos = options.targetPos.floored();
    } else if (!this.targetPos) {
      this.targetPos = this.bot.entity.position.floored();
    }

    // Find an exact visible solid face (cobweb floor -> adjacent wall -> bot's own feet floor -> adjacent floor)
    // so vanilla/Paper `use_item` raycast places water reliably even when barely clipping a cobweb edge!
    const bestAimPoint = kind === 'cobweb'
      ? this._findBestWaterPlacementPoint(this.targetPos)
      : (this._findBestWaterPlacementPoint(this.targetPos) || options.aimPoint || null);

    let aim = { aligned: true };
    if (this.aimer) {
      if (bestAimPoint) {
        aim = this.aimer.stepTowardsPoint(bestAimPoint, {
          speedMultiplier: 3.0,
          toleranceRad: 0.08,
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
