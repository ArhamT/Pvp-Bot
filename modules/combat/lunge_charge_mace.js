'use strict';

const { DEG_TO_RAD } = require('../aim');
const { findInventoryItem } = require('../inventory_utils');
const {
  findLungeSpear,
  selectBestMace,
  findPrimaryWeaponSlot,
  equipItemRecord,
  switchHotbarSlot,
  canUseSpearLungePhysics,
  getEnvironmentState,
  getReachDistance,
  getRelativeApproachSpeed,
  hasHeavyKnockback
} = require('./combat_utils');
const { SPEAR_MIN_HIT_RANGE, SPEAR_MAX_HIT_RANGE } = require('./spear_lunge');

const MACE_SMASH_FALL_THRESHOLD = 1.5;
const SPEAR_CHARGE_DAMAGE_SPEED_BPS = 4.6;
const SPEAR_CHARGE_KB_SPEED_BPS = 5.1;

/**
 * Modular Skill 3: `LungeChargeMaceSkill` (`modules/combat/lunge_charge_mace.js`)
 *
 * Two non-blocking, tick-driven momentum & Mace Smash combos:
 * - **Mode A (`JUMP_LUNGE_SLAM` — Jump-Lunge Insta-Slam)**:
 *   Jump synchronized with Lunge spear jab (~1.67b vertical clearance -> clears 1.5b smash threshold)
 *   -> track apex & fall distance -> swap to Density Mace while falling (or Breach Mace if grounded)
 *   -> execute `bot.attack(target)` before landing -> swap back to primary weapon.
 *
 * - **Mode B (`CHARGE_MACE_FINISH` — Lunge-Boosted Spear Charge into Mace Finish)**:
 *   Lunge spear jab (optionally chained with downward Wind Charge jump) to accelerate above Spear Charge
 *   thresholds (`>= 4.6` b/s damage, `>= 5.1` b/s knockback) -> hold `bot.activateItem()` during approach
 *   -> call `bot.deactivateItem()` immediately upon hit / target dodge / `< 2.0b` deadzone -> transition
 *   into airborne Density Mace smash or close-range Breach Mace / primary weapon finish.
 */
class LungeChargeMaceSkill {
  constructor(bot, config = {}, aimer = null) {
    this.bot = bot;
    this.aimer = aimer;
    this.cfg = (config && config.combat && config.combat.spearSkills) || config || {};

    this.state = 'IDLE';
    this.mode = null; // 'JUMP_LUNGE_SLAM' | 'CHARGE_MACE_FINISH'
    this.ticks = 0;
    this.stageTicks = 0;
    this.spearSwappedAt = 0;
    this.peakY = null;
    this.fallDistance = 0;
    this.isChargingSpear = false;
    this.chargeTicks = 0;
    this.peakRelativeSpeedBps = 0;
    this.returnSlot = -1;
    this.lastUsedAt = 0;
    this.lastAbortReason = null;
  }

  isBusy() {
    return this.state !== 'IDLE';
  }

  _stopSpearCharge() {
    if (this.isChargingSpear) {
      this.isChargingSpear = false;
      if (this.bot && typeof this.bot.deactivateItem === 'function') {
        try { this.bot.deactivateItem(); } catch (_) {}
      }
    }
  }

  cancel(reason = 'cancelled') {
    this._stopSpearCharge();
    if (this.bot && typeof this.bot.setControlState === 'function') {
      this.bot.setControlState('jump', false);
    }
    this.state = 'IDLE';
    this.mode = null;
    this.ticks = 0;
    this.stageTicks = 0;
    this.spearSwappedAt = 0;
    this.peakY = null;
    this.fallDistance = 0;
    this.chargeTicks = 0;
    this.peakRelativeSpeedBps = 0;
    this.returnSlot = -1;
    this.lastAbortReason = reason;
  }

  _getMinHunger() {
    return Math.max(6, this.cfg.minHungerReserve !== undefined ? this.cfg.minHungerReserve : 8);
  }

  _getMinDurability() {
    return this.cfg.minSpearDurability !== undefined ? this.cfg.minSpearDurability : 10;
  }

  _updateFallTracking() {
    if (!this.bot || !this.bot.entity || !this.bot.entity.position) return;
    const y = this.bot.entity.position.y;
    if (this.bot.entity.onGround) {
      this.peakY = y;
      this.fallDistance = 0;
      return;
    }
    if (this.peakY === null || y > this.peakY) {
      this.peakY = y;
      this.fallDistance = 0;
    } else {
      this.fallDistance = Math.max(this.fallDistance, this.peakY - y);
    }
  }

  /**
   * Checks whether `JUMP_LUNGE_SLAM` (Mode A) or `CHARGE_MACE_FINISH` (Mode B) can start.
   */
  canStart(target, opts = {}) {
    if (this.cfg.lungeChargeMaceEnabled === false) return { ok: false, reason: 'disabled' };
    if (this.isBusy()) return { ok: false, reason: 'busy' };
    if (!target || !target.isValid || !target.position) return { ok: false, reason: 'no_target' };

    const now = opts.now !== undefined ? opts.now : Date.now();
    const cdMs = this.cfg.lungeChargeMaceCooldownMs !== undefined ? this.cfg.lungeChargeMaceCooldownMs : 1600;
    if (this.lastUsedAt > 0 && (now - this.lastUsedAt) < cdMs) return { ok: false, reason: 'cooldown' };

    const phys = canUseSpearLungePhysics(this.bot, { minHungerReserve: this._getMinHunger() });
    if (!phys.ok) return { ok: false, reason: phys.reason };

    const minHp = this.cfg.lungeComboMinHealth !== undefined ? this.cfg.lungeComboMinHealth : 8;
    if (phys.env.health < minHp && !opts.force) return { ok: false, reason: 'low_health' };

    const spear = findLungeSpear(this.bot, { minDurability: this._getMinDurability() });
    if (!spear) return { ok: false, reason: 'no_lunge_spear' };

    const mace = selectBestMace(this.bot, {
      isAirborne: true,
      fallDistance: 2.0,
      maceEnchantPriority: this.cfg.maceEnchantPriority
    });
    if (!mace) return { ok: false, reason: 'no_mace' };

    const dist = this.bot.entity.position.distanceTo(target.position);
    const mode = opts.mode || (dist >= 5.2 ? 'CHARGE_MACE_FINISH' : 'JUMP_LUNGE_SLAM');
    if (!opts.force) {
      if (mode === 'JUMP_LUNGE_SLAM') {
        if (!phys.env.onGround) return { ok: false, reason: 'not_grounded' };
        if (dist < 2.2 || dist > 6.5) return { ok: false, reason: 'out_of_range' };
        // MC 1.21.11 Lunge is strictly horizontal: flat ground jump (~1.25b) needs a Wind Charge OR >= 0.4b ledge advantage to clear 1.5b smash threshold!
        const heightAdv = this.bot.entity.position.y - target.position.y;
        const hasWindCharge = Boolean(findInventoryItem(this.bot, 'wind_charge'));
        if (!hasWindCharge && heightAdv < 0.4) {
          return { ok: false, reason: 'needs_wind_charge_or_elevation' };
        }
      } else {
        if (dist < 4.2 || dist > 13.5) return { ok: false, reason: 'out_of_range' };
      }
    }
    return { ok: true, mode, spear, mace };
  }

  start(target, opts = {}) {
    const check = this.canStart(target, opts);
    if (!check.ok) {
      this.lastAbortReason = check.reason;
      return false;
    }

    this.mode = check.mode;
    this.ticks = 0;
    this.stageTicks = 0;
    this.spearSwappedAt = 0;
    this.peakY = this.bot.entity.position ? this.bot.entity.position.y : null;
    this.fallDistance = 0;
    this.isChargingSpear = false;
    this.chargeTicks = 0;
    this.peakRelativeSpeedBps = 0;
    const prefReturn = this.cfg.preferredReturnSlot !== undefined ? this.cfg.preferredReturnSlot : -1;
    this.returnSlot = opts.returnSlot !== undefined ? opts.returnSlot : findPrimaryWeaponSlot(this.bot, prefReturn);
    this.state = this.mode === 'JUMP_LUNGE_SLAM' ? 'SLAM_EQUIP_LAUNCH' : 'CHARGE_LUNGE_ACCEL';
    this.lastAbortReason = null;
    return true;
  }

  /**
   * Advances one 20-TPS tick of `LungeChargeMaceSkill`. Returns `true` while owning combat controls.
   */
  tick(target, opts = {}) {
    if (!this.isBusy()) return false;
    this.ticks++;
    this.stageTicks++;

    const now = opts.now !== undefined ? opts.now : Date.now();
    const maxTicks = this.cfg.lungeComboTimeoutTicks !== undefined ? this.cfg.lungeComboTimeoutTicks : 75;
    if (this.ticks > maxTicks) {
      this.cancel('timeout');
      return false;
    }

    if (!target || !target.isValid || !target.position) {
      this.cancel('target_invalid');
      return false;
    }

    const env = getEnvironmentState(this.bot);
    if (env.inWater || env.inLava) {
      this.cancel(env.inLava ? 'in_lava' : 'in_water');
      return false;
    }

    const pos = this.bot.entity.position;
    const dist = pos.distanceTo(target.position);
    if (dist > 18.0) {
      this.cancel('out_of_range');
      return false;
    }

    if (
      (this.state === 'SLAM_EQUIP_LAUNCH' || this.state === 'CHARGE_LUNGE_ACCEL') &&
      (env.food < 6 || env.isRiding || env.isGliding)
    ) {
      this.cancel(env.food < 6 ? 'low_hunger' : (env.isRiding ? 'riding' : 'gliding'));
      return false;
    }

    if (
      (this.state === 'SLAM_EQUIP_LAUNCH' || this.state === 'CHARGE_LUNGE_ACCEL' || this.state === 'CHARGE_HOLD') &&
      hasHeavyKnockback(this.bot, target)
    ) {
      this.cancel('heavy_knockback');
      return false;
    }

    this._updateFallTracking();

    if (this.state === 'SLAM_EQUIP_LAUNCH') return this._tickSlamEquipLaunch(target, env, now);
    if (this.state === 'SLAM_WIND_BOOST') return this._tickSlamWindBoost(target, env);
    if (this.state === 'SLAM_AIRBORNE') return this._tickSlamAirborne(target, env, now);
    if (this.state === 'CHARGE_LUNGE_ACCEL') return this._tickChargeLungeAccel(target, env, now);
    if (this.state === 'CHARGE_WIND_BOOST') return this._tickChargeWindBoost(target, env);
    if (this.state === 'CHARGE_HOLD') return this._tickChargeHold(target, env, now);
    if (this.state === 'MACE_FINISH') return this._tickMaceFinish(target, env, now);
    if (this.state === 'RECOVER') return this._tickRecover();

    this.cancel('unknown_state');
    return false;
  }

  // =========================================================================
  // Mode A: Jump-Lunge Insta-Slam
  // =========================================================================
  _tickSlamEquipLaunch(target, env, now) {
    if (this.stageTicks > 26) {
      this.cancel('launch_timeout');
      return false;
    }

    const spear = findLungeSpear(this.bot, { minDurability: this._getMinDurability() });
    if (!spear) {
      this.cancel('no_lunge_spear');
      return false;
    }

    const pos = this.bot.entity.position;
    const yaw = Math.atan2(-(target.position.x - pos.x), -(target.position.z - pos.z));
    // Horizontal pitch (0 rad) maximizes MC 1.21.11 horizontal Lunge dash
    const aim = this.aimer
      ? this.aimer.stepTowardsAngles(yaw, 0.0, {
          speedMultiplier: 2.8,
          toleranceRad: 0.16,
          force: true,
          requireServerSync: true
        })
      : { aligned: true };

    const prefSpearSlot = this.cfg.preferredSpearSlot !== undefined ? this.cfg.preferredSpearSlot : -1;
    const eq = equipItemRecord(this.bot, spear, prefSpearSlot);
    if (eq.swapped) {
      this.spearSwappedAt = now;
    }
    const minChargeRatio = this.cfg.minLungeChargeRatio !== undefined ? this.cfg.minLungeChargeRatio : 0.95;
    const chargeReady = this.spearSwappedAt === 0 || (now - this.spearSwappedAt) >= Math.round(1000 * minChargeRatio);

    if (typeof this.bot.setControlState === 'function') {
      this.bot.setControlState('forward', true);
      this.bot.setControlState('back', false);
      this.bot.setControlState('sprint', env.food > 6);
      this.bot.setControlState('jump', env.onGround && chargeReady);
    }

    if (eq.held && !eq.swapped && aim.aligned && chargeReady) {
      const reachDist = getReachDistance(this.bot, target);
      if (reachDist >= SPEAR_MIN_HIT_RANGE && reachDist <= SPEAR_MAX_HIT_RANGE && typeof this.bot.attack === 'function') {
        this.bot.attack(target);
      } else if (typeof this.bot.swingArm === 'function') {
        this.bot.swingArm('right');
      }
      this.lastUsedAt = now;
      const heightAdv = pos.y - target.position.y;
      const windRec = findInventoryItem(this.bot, 'wind_charge');
      this.state = (windRec && heightAdv < 0.4) ? 'SLAM_WIND_BOOST' : 'SLAM_AIRBORNE';
      this.stageTicks = 0;
      return true;
    }
    return true;
  }

  _tickSlamWindBoost(target, env) {
    if (this.stageTicks > 6) {
      this.state = 'SLAM_AIRBORNE';
      this.stageTicks = 0;
      return true;
    }
    const windRec = findInventoryItem(this.bot, 'wind_charge');
    if (!windRec) {
      this.state = 'SLAM_AIRBORNE';
      this.stageTicks = 0;
      return true;
    }
    const eq = equipItemRecord(this.bot, { item: windRec.item, inHotbar: windRec.inHotbar, hotbarIndex: windRec.hotbarIndex });
    const aim = this.aimer
      ? this.aimer.stepTowardsAngles(this.bot.entity.yaw || 0, -82 * DEG_TO_RAD, {
          speedMultiplier: 3.0,
          toleranceRad: 0.2,
          force: true,
          requireServerSync: true
        })
      : { aligned: true };

    if (typeof this.bot.setControlState === 'function') {
      this.bot.setControlState('forward', true);
      this.bot.setControlState('sprint', env.food > 6);
      this.bot.setControlState('jump', env.onGround);
    }

    if (eq.held && !eq.swapped && aim.aligned) {
      if (typeof this.bot.activateItem === 'function') {
        this.bot.activateItem(false);
      }
      this.state = 'SLAM_AIRBORNE';
      this.stageTicks = 0;
      return true;
    }
    return true;
  }

  _tickSlamAirborne(target, env, now) {
    if (this.stageTicks === 1 && typeof this.bot.setControlState === 'function') {
      this.bot.setControlState('jump', false);
    }
    if (this.stageTicks > 40) {
      this.state = 'RECOVER';
      this.stageTicks = 0;
      return this._tickRecover();
    }

    const velY = this.bot.entity.velocity ? (this.bot.entity.velocity.y || 0) : 0;
    const isFalling = velY < 0 && !env.onGround;
    const reachDist = getReachDistance(this.bot, target);
    const slamReach = this.cfg.maceSlamReach !== undefined ? this.cfg.maceSlamReach : 3.3;

    const aim = this.aimer
      ? this.aimer.stepTowardsEntity(target, { speedMultiplier: 2.4, toleranceRad: 0.28, force: true })
      : { aligned: true, yawErrorDeg: 0 };

    if (typeof this.bot.setControlState === 'function') {
      this.bot.setControlState('forward', reachDist > 1.8);
      this.bot.setControlState('back', false);
      this.bot.setControlState('sprint', false);
    }

    // Select Density mace when airborne with projected or actual fall >= 1.5b, or Breach mace if grounded/low drop
    const projectedDrop = Math.max(0, this.bot.entity.position.y - target.position.y);
    const mace = selectBestMace(this.bot, {
      isAirborne: !env.onGround,
      fallDistance: Math.max(this.fallDistance, projectedDrop),
      maceEnchantPriority: this.cfg.maceEnchantPriority
    });
    if (!mace) {
      this.state = 'RECOVER';
      this.stageTicks = 0;
      return this._tickRecover();
    }

    // Pre-equip Mace on apex/descent so 1-tick post-swap settle completes before ground impact
    const eq = (velY <= 0.12 || this.stageTicks >= 3)
      ? equipItemRecord(this.bot, mace)
      : { held: false, swapped: false };

    // Execute Mace Smash when descending with >= 1.5 blocks fall distance
    if (
      isFalling &&
      this.fallDistance >= MACE_SMASH_FALL_THRESHOLD &&
      eq.held &&
      !eq.swapped &&
      reachDist <= slamReach &&
      (aim.aligned || (aim.yawErrorDeg !== undefined && aim.yawErrorDeg < 35))
    ) {
      if (typeof this.bot.attack === 'function') {
        this.bot.attack(target);
      }
      this.lastUsedAt = now;
      this.state = 'RECOVER';
      this.stageTicks = 0;
      return true;
    }

    // Landed before smash: if still within reach and grounded, finish cleanly or recover
    if (env.onGround && this.stageTicks > 3) {
      this.state = 'RECOVER';
      this.stageTicks = 0;
      return this._tickRecover();
    }
    return true;
  }

  // =========================================================================
  // Mode B: Lunge-Boosted Spear Charge into Mace Finish
  // =========================================================================
  _tickChargeLungeAccel(target, env, now) {
    if (this.stageTicks > 26) {
      this.cancel('accel_timeout');
      return false;
    }

    const spear = findLungeSpear(this.bot, { minDurability: this._getMinDurability() });
    if (!spear) {
      this.cancel('no_lunge_spear');
      return false;
    }

    const pos = this.bot.entity.position;
    const yaw = Math.atan2(-(target.position.x - pos.x), -(target.position.z - pos.z));
    const aim = this.aimer
      ? this.aimer.stepTowardsAngles(yaw, 0.0, {
          speedMultiplier: 2.8,
          toleranceRad: 0.16,
          force: true,
          requireServerSync: true
        })
      : { aligned: true };

    const prefSpearSlot = this.cfg.preferredSpearSlot !== undefined ? this.cfg.preferredSpearSlot : -1;
    const eq = equipItemRecord(this.bot, spear, prefSpearSlot);
    if (eq.swapped) {
      this.spearSwappedAt = now;
    }
    const minChargeRatio = this.cfg.minLungeChargeRatio !== undefined ? this.cfg.minLungeChargeRatio : 0.95;
    const chargeReady = this.spearSwappedAt === 0 || (now - this.spearSwappedAt) >= Math.round(1000 * minChargeRatio);

    if (typeof this.bot.setControlState === 'function') {
      this.bot.setControlState('forward', true);
      this.bot.setControlState('back', false);
      this.bot.setControlState('sprint', env.food > 6);
      this.bot.setControlState('jump', false);
    }

    if (eq.held && !eq.swapped && aim.aligned && chargeReady) {
      if (typeof this.bot.swingArm === 'function') {
        this.bot.swingArm('right');
      }
      this.lastUsedAt = now;

      // Optionally chain a downward Wind Charge jump if configured & carried
      const windRec = this.cfg.chargeUseWindCharge ? findInventoryItem(this.bot, 'wind_charge') : null;
      if (windRec && env.onGround) {
        this.state = 'CHARGE_WIND_BOOST';
      } else {
        this.state = 'CHARGE_HOLD';
      }
      this.stageTicks = 0;
      return true;
    }
    return true;
  }

  _tickChargeWindBoost(target, env) {
    if (this.stageTicks > 6) {
      this.state = 'CHARGE_HOLD';
      this.stageTicks = 0;
      return true;
    }
    const windRec = findInventoryItem(this.bot, 'wind_charge');
    if (!windRec) {
      this.state = 'CHARGE_HOLD';
      this.stageTicks = 0;
      return true;
    }

    const eq = equipItemRecord(this.bot, { item: windRec.item, inHotbar: windRec.inHotbar, hotbarIndex: windRec.hotbarIndex });
    const aim = this.aimer
      ? this.aimer.stepTowardsAngles(this.bot.entity.yaw || 0, -82 * DEG_TO_RAD, {
          speedMultiplier: 3.0,
          toleranceRad: 0.2,
          force: true,
          requireServerSync: true
        })
      : { aligned: true };

    if (typeof this.bot.setControlState === 'function') {
      this.bot.setControlState('forward', true);
      this.bot.setControlState('sprint', env.food > 6);
      this.bot.setControlState('jump', env.onGround);
    }

    if (eq.held && !eq.swapped && aim.aligned) {
      if (typeof this.bot.activateItem === 'function') {
        this.bot.activateItem(false);
      }
      this.state = 'CHARGE_HOLD';
      this.stageTicks = 0;
      return true;
    }
    return true;
  }

  _tickChargeHold(target, env, now) {
    if (this.stageTicks === 1 && typeof this.bot.setControlState === 'function') {
      this.bot.setControlState('jump', false);
    }

    const spear = findLungeSpear(this.bot, { minDurability: this._getMinDurability() });
    if (!spear) {
      this._stopSpearCharge();
      this.state = 'MACE_FINISH';
      this.stageTicks = 0;
      return this._tickMaceFinish(target, env, now);
    }

    const prefSpearSlot = this.cfg.preferredSpearSlot !== undefined ? this.cfg.preferredSpearSlot : -1;
    const eq = equipItemRecord(this.bot, spear, prefSpearSlot);

    if (this.aimer) {
      this.aimer.stepTowardsEntity(target, { speedMultiplier: 2.5, toleranceRad: 0.24, force: true });
    }
    if (typeof this.bot.setControlState === 'function') {
      this.bot.setControlState('forward', true);
      this.bot.setControlState('back', false);
      this.bot.setControlState('sprint', env.food > 6);
    }

    const reachDist = getReachDistance(this.bot, target);
    const relSpeedBps = getRelativeApproachSpeed(this.bot, target);
    if (relSpeedBps > this.peakRelativeSpeedBps) {
      this.peakRelativeSpeedBps = relSpeedBps;
    }

    // Begin holding Spear Charge once 1-tick settled on spear
    if (!this.isChargingSpear) {
      if (eq.held && !eq.swapped) {
        if (typeof this.bot.activateItem === 'function') {
          this.bot.activateItem(false);
        }
        this.isChargingSpear = true;
        this.chargeTicks = 0;
      }
      return true;
    }

    this.chargeTicks++;
    const maxChargeTicks = this.cfg.maxSpearChargeTicks !== undefined ? this.cfg.maxSpearChargeTicks : 14;
    const hitRegistered = reachDist <= 3.6 &&
      reachDist >= SPEAR_MIN_HIT_RANGE &&
      this.peakRelativeSpeedBps >= SPEAR_CHARGE_DAMAGE_SPEED_BPS &&
      this.chargeTicks >= 2;
    const enteredDeadzone = reachDist < SPEAR_MIN_HIT_RANGE;
    const targetDodged = this.chargeTicks >= 4 && relSpeedBps < 2.2 && reachDist > SPEAR_MAX_HIT_RANGE;

    if (hitRegistered || enteredDeadzone || targetDodged || this.chargeTicks >= maxChargeTicks) {
      // Immediately release Spear Charge and transition to Mace smash or close-range finish
      this._stopSpearCharge();
      const velY = this.bot.entity.velocity ? (this.bot.entity.velocity.y || 0) : 0;
      if (!env.onGround && (this.fallDistance >= MACE_SMASH_FALL_THRESHOLD || velY < -0.05)) {
        this.state = 'SLAM_AIRBORNE';
      } else {
        this.state = 'MACE_FINISH';
      }
      this.stageTicks = 0;
      return true;
    }

    return true;
  }

  _tickMaceFinish(target, env, now) {
    if (this.stageTicks > 6) {
      this.state = 'RECOVER';
      this.stageTicks = 0;
      return this._tickRecover();
    }

    const reachDist = getReachDistance(this.bot, target);
    const isAirborne = !env.onGround;
    const mace = selectBestMace(this.bot, {
      isAirborne,
      fallDistance: this.fallDistance,
      maceEnchantPriority: this.cfg.maceEnchantPriority
    });

    if (!mace) {
      this.state = 'RECOVER';
      this.stageTicks = 0;
      return this._tickRecover();
    }

    const eq = equipItemRecord(this.bot, mace);
    const aim = this.aimer
      ? this.aimer.stepTowardsEntity(target, { speedMultiplier: 2.5, toleranceRad: 0.30, force: true })
      : { aligned: true };

    if (eq.held && !eq.swapped && reachDist <= 3.3 && aim.aligned) {
      if (typeof this.bot.attack === 'function') {
        this.bot.attack(target);
      }
      this.lastUsedAt = now;
      this.state = 'RECOVER';
      this.stageTicks = 0;
      return true;
    }
    return true;
  }

  _tickRecover() {
    this._stopSpearCharge();
    if (this.returnSlot >= 0 && this.returnSlot < 9) {
      switchHotbarSlot(this.bot, this.returnSlot);
    }
    this.cancel('completed');
    return true;
  }
}

module.exports = {
  LungeChargeMaceSkill,
  MACE_SMASH_FALL_THRESHOLD,
  SPEAR_CHARGE_DAMAGE_SPEED_BPS,
  SPEAR_CHARGE_KB_SPEED_BPS
};
