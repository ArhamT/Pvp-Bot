'use strict';

const { DEG_TO_RAD } = require('../aim');
const { findNearestLiquidSource } = require('../inventory_utils');
const { canThrowPearl, markPearlThrown, simulatePearlFlight, isSafePearlLanding } = require('../pearl_ballistics');
const { DEFAULT_REACH, AERIAL_MODES } = require('./constants');

const CLUTCH_ITEM_PRIORITY = [
  'water_bucket',
  'wind_charge',
  'cobweb',
  'powder_snow_bucket',
  'slime_block',
  'hay_block',
  'ender_pearl'
];

/**
 * High-tier Aerial Defense & Multi-Tool Fall Clutch (`modules/aerial/defense_clutch.js`):
 * - Fixes missing `DEFAULT_REACH` import crash
 * - Supports Water Bucket (with post-landing MLG pickup!), Wind Charge, Cobweb, Powder Snow, Slime, Hay, & Pearl fallbacks
 * - Aim-aligned Dive Bomb Dodge with shared `pearl_ballistics` cooldown
 */
const defenseClutchMethods = {
  _findClutchTool() {
    for (let i = 0; i < CLUTCH_ITEM_PRIORITY.length; i++) {
      const name = CLUTCH_ITEM_PRIORITY[i];
      if (name === 'ender_pearl' && !canThrowPearl(this.bot, { emergency: true, cooldownMs: 800 })) {
        continue;
      }
      const sel = this._findItemByName(name);
      if (sel) return sel;
    }
    return null;
  },

  _shouldTriggerClutch(target, allowNearTargetMiss = false) {
    const { onGround, inWater, inLava, inCobweb } = this._getEnvironmentFlags();
    if (onGround || inWater || inLava || inCobweb) return false;

    const velY = this.bot.entity.velocity ? this.bot.entity.velocity.y : 0;
    if (velY >= -0.05) return false;

    const minFall = this.aerialCfg.clutchMinFallDistance !== undefined
      ? this.aerialCfg.clutchMinFallDistance
      : 4.0;
    if (this.fallDistance < minFall) return false;

    const heightAboveGround = this._getHeightAboveGround();
    if (heightAboveGround > 3.8) return false;

    if (!this._findClutchTool()) return false;

    if (target && target.isValid && this._findMace()) {
      const reach = this.combatCfg.reach || DEFAULT_REACH;
      const reachDist = this._getReachDistance(target);
      if (!allowNearTargetMiss && reachDist <= reach) {
        return false;
      }
      // Never abort an active Mace smash into CLUTCH while still on-target above urgent ground floor!
      if (allowNearTargetMiss && reachDist <= reach + 0.35 && heightAboveGround > 2.1) {
        return false;
      }
    }

    return true;
  },

  _enterClutch() {
    this.mode = AERIAL_MODES.CLUTCH;
    this.stage = 'CLUTCH_EXECUTE';
    this.stageTicks = 0;
    this._clutchUsedWater = false;
  },

  _tickClutch() {
    this.stageTicks++;

    const { onGround, inWater, inCobweb } = this._getEnvironmentFlags();

    // Post-landing MLG water pickup (1–3 ticks after touching water)
    if (this.stage === 'CLUTCH_PICKUP') {
      const emptyBucket = this._findItemByName('bucket');
      const waterSrc = findNearestLiquidSource(this.bot, this.aimer, this.bot.entity.position, 4.2, {
        liquidName: 'water',
        maxRadius: 3
      });
      if (emptyBucket && waterSrc && this.stageTicks <= 5) {
        const aim = this.aimer.stepTowardsPoint(waterSrc.pos.offset(0.5, 0.35, 0.5), {
          speedMultiplier: 2.0,
          toleranceRad: 0.25
        });
        const eq = this._equipHand(emptyBucket);
        if (eq.ready && !eq.swapped && aim.aligned && typeof this.bot.activateItem === 'function') {
          this.bot.activateItem(false);
          if (this.elytraSwappedIn || this.pendingChestplateRestore) this._restoreChestplate();
          this._resetState();
          return true;
        }
        return true;
      }
      if (this.elytraSwappedIn || this.pendingChestplateRestore) this._restoreChestplate();
      this._resetState();
      return true;
    }

    if (onGround || inWater || inCobweb) {
      if (this._clutchUsedWater && (inWater || this._findItemByName('bucket'))) {
        this.stage = 'CLUTCH_PICKUP';
        this.stageTicks = 0;
        return true;
      }
      if (this.elytraSwappedIn || this.pendingChestplateRestore) {
        this._restoreChestplate();
      }
      const swordSel = this._findSword();
      if (swordSel && !this.swappedThisTick) {
        this._equipHand(swordSel);
      }
      this._resetState();
      return true;
    }

    if (this.stage === 'CLUTCH_RECOVER' || this.stageTicks > 25) {
      if (this.elytraSwappedIn || this.pendingChestplateRestore) {
        this._restoreChestplate();
      }
      this._resetState();
      return true;
    }

    const clutchSel = this._findClutchTool();
    if (!clutchSel) {
      this._resetState();
      return false;
    }

    const eq = this._equipHand(clutchSel);
    const aimStatus = this.aimer.stepTowardsAngles(this.bot.entity.yaw, -Math.PI / 2, {
      speedMultiplier: 2.0,
      toleranceRad: 0.16
    });

    const heightAboveGround = this._getHeightAboveGround();

    if (eq.ready && !eq.swapped && aimStatus.pitchErrorDeg <= 14 && heightAboveGround <= 3.8) {
      const name = clutchSel.item.name;
      if (name === 'cobweb' || name === 'slime_block' || name === 'hay_block') {
        // Block-place clutch on top face of ground block below
        const pos = this.bot.entity.position;
        const groundY = Math.floor(pos.y - heightAboveGround);
        const refBlock = typeof this.bot.blockAt === 'function'
          ? this.bot.blockAt(pos.floored().set(Math.floor(pos.x), groundY, Math.floor(pos.z)))
          : null;
        if (refBlock && refBlock.boundingBox === 'block' && typeof this.bot.placeBlock === 'function') {
          const { Vec3 } = require('vec3');
          Promise.resolve(this.bot.placeBlock(refBlock, new Vec3(0, 1, 0))).catch(() => {});
        }
      } else if (typeof this.bot.activateItem === 'function') {
        this.bot.activateItem(false);
        if (name === 'water_bucket') this._clutchUsedWater = true;
        if (name === 'ender_pearl') markPearlThrown(this.bot, 'fall_clutch');
      }
      this.stage = 'CLUTCH_RECOVER';
      return true;
    }

    return true;
  },

  _tickSlowFallEvade() {
    // Slow Falling negates Mace fall-damage bonus, so cancel aerial Mace/Elytra dives and
    // return false to let normal PvP (combat/ranged/burst) aim & fight smoothly while drifting down!
    if (this.mode !== AERIAL_MODES.IDLE) {
      this._resetState(false);
    }
    return false;
  },

  /**
   * HT1 Anti-Air Dive Bomb Counter (`_tickDiveDodge`):
   * NEVER fires a Wind Charge straight down at our feet (`-90°`) under a diving opponent (that launches us
   * straight into their Density Mace!). Instead:
   * 1. If carrying `wind_charge`: aims DIRECTLY AT the diving opponent's predicted mid-air hitbox
   *    (server-synced) while strafing laterally out of their drop zone, and shoots the Wind Charge
   *    AT THEM to shatter their dive trajectory & make their Mace Smash whiff!
   * 2. Otherwise (no wind_charge, or low HP emergency): lateral-away evade + verified safe away-Pearl!
   */
  _tickDiveDodge(target) {
    this.stageTicks++;
    if (!target || !target.isValid || !target.position || this.stageTicks > 10) {
      this._resetState(false);
      return false;
    }

    const pos = this.bot.entity.position;
    const tPos = target.position;
    const dy = tPos.y - pos.y;
    const dx = tPos.x - pos.x;
    const dz = tPos.z - pos.z;
    const horizDist = Math.hypot(dx, dz);

    // Enemy already landed or aborted dive -> finish dodge & counter-punish immediately!
    if (dy < 1.2 || horizDist > 11.0) {
      this.lastDiveDodgeTime = Date.now();
      this._resetState(false);
      return false;
    }

    const windSel = this._findItemByName('wind_charge');
    const canPearl = !windSel &&
      this.bot.health <= 12 &&
      canThrowPearl(this.bot, { emergency: false, reserveCount: 1, cooldownMs: 3000 });
    const pearlSel = canPearl ? this._findItemByName('ender_pearl') : null;

    // Lateral drop-zone evasion: NEVER walk forward under a diving opponent!
    const evadeSide = (this.stageTicks % 16 < 8) ? 1 : -1;
    if (typeof this.bot.setControlState === 'function') {
      this.bot.setControlState('forward', false);
      this.bot.setControlState('back', horizDist < 5.0);
      this.bot.setControlState('left', evadeSide < 0);
      this.bot.setControlState('right', evadeSide > 0);
      this.bot.setControlState('sprint', false);
      this.bot.setControlState('jump', false);
    }

    // Priority 1: HT1 Anti-Air Wind Charge shot DIRECTLY AT the diving enemy's predicted mid-air torso!
    if (windSel && horizDist <= 9.5) {
      const predPos = this._getPredictedPosition(target, 2);
      const aimPoint = predPos.offset(0, (target.height || 1.8) * 0.55, 0);
      const eq = this._equipHand(windSel);
      const aimStatus = this.aimer.stepTowardsPoint(aimPoint, {
        speedMultiplier: 3.0,
        toleranceRad: 0.16,
        force: true,
        requireServerSync: true,
        syncThresholdRad: 0.18
      });

      if (eq.ready && !eq.swapped && aimStatus.aligned) {
        if (typeof this.bot.activateItem === 'function') {
          this.bot.activateItem(false);
        }
        this.lastDiveDodgeTime = Date.now();
        this._resetState(false);
        return true;
      }
      return true;
    }

    // Priority 2: Low-HP verified sideways-away Ender Pearl escape (only if no wind_charge)
    if (pearlSel) {
      const awayYaw = Math.atan2(-(pos.x - tPos.x), -(pos.z - tPos.z)) + (evadeSide * 0.45);
      const pitch = 24 * DEG_TO_RAD;
      const eye = this.aimer ? this.aimer.getEyePosition() : pos.offset(0, 1.62, 0);
      const sim = simulatePearlFlight(this.bot, eye, awayYaw, pitch, 55);
      if (!sim.hit || !isSafePearlLanding(this.bot, sim.pos, { maxDrop: 4 })) {
        this._resetState(false);
        return false;
      }

      const eq = this._equipHand(pearlSel);
      const aimStatus = this.aimer.stepTowardsAngles(awayYaw, pitch, {
        speedMultiplier: 2.5,
        toleranceRad: 0.16,
        force: true,
        requireServerSync: true
      });

      if (eq.ready && !eq.swapped && aimStatus.aligned) {
        if (typeof this.bot.activateItem === 'function') {
          this.bot.activateItem(false);
          markPearlThrown(this.bot, 'dive_dodge');
        }
        this.lastDiveDodgeTime = Date.now();
        this._resetState(false);
        return true;
      }
      return true;
    }

    // Fallback: keep facing opponent while sidestepping out of drop zone until they whiff
    this._aimAtTarget(target, 1, { speedMultiplier: 2.2, force: true });
    return true;
  }
};

module.exports = { defenseClutchMethods };
