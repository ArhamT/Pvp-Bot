'use strict';

const {
  findLungeSpear,
  findBestSpear,
  selectBestMace,
  findPrimaryWeaponSlot,
  findLowCooldownAnchorSlot,
  equipItemRecord,
  switchHotbarSlot,
  getWeaponAttackCooldownMs,
  canUseSpearLungePhysics,
  getReachDistance,
  hasHeavyKnockback
} = require('./combat_utils');
const { SPEAR_MIN_HIT_RANGE, SPEAR_MAX_HIT_RANGE } = require('./spear_lunge');

/**
 * Modular Skill 2: `LungeSwapSkill` (`modules/combat/lunge_swap.js`)
 *
 * Two non-blocking, tick-driven swap patterns:
 * 1. `MOBILITY_SWAP`:
 *    - If holding a high-cooldown weapon (e.g., Mace/Axe > 700ms), first taps a low/no-cooldown
 *      anchor slot (food, wind_charge, or empty slot).
 *    - Swaps to Lunge Spear -> waits 1 tick -> fires horizontal Lunge jab -> waits `lungeSwapDelayTicks`
 *      -> swaps back to designated return weapon (sword, axe, or mace).
 * 2. `REACH_SWAP` (Spear Reach Swap):
 *    - Activates when target is inside the Spear's effective hit window (`2.0` to `4.5` blocks,
 *      avoiding the `< 2.0`-block deadzone).
 *    - Jabs with Spear to register extended-reach damage/KB, then swaps to Mace or primary melee
 *      weapon after `lungeSwapDelayTicks` as the gap closes.
 */
class LungeSwapSkill {
  constructor(bot, config = {}, aimer = null) {
    this.bot = bot;
    this.aimer = aimer;
    this.cfg = (config && config.combat && config.combat.spearSkills) || config || {};

    this.state = 'IDLE'; // 'IDLE' | 'ANCHOR_PRE' | 'EQUIP_SPEAR' | 'SPEAR_JAB' | 'SWAP_BACK_WAIT' | 'SWAP_BACK'
    this.subMode = null; // 'MOBILITY_SWAP' | 'REACH_SWAP'
    this.ticks = 0;
    this.waitTicksRemaining = 0;
    this.spearSwappedAt = 0;
    this.anchorSlot = -1;
    this.returnSlot = -1;
    this.desiredYaw = null;
    this.lastMobilitySwapAt = 0;
    this.lastReachSwapAt = 0;
    this.lastAbortReason = null;
  }

  isBusy() {
    return this.state !== 'IDLE';
  }

  cancel(reason = 'cancelled') {
    this.state = 'IDLE';
    this.subMode = null;
    this.ticks = 0;
    this.waitTicksRemaining = 0;
    this.spearSwappedAt = 0;
    this.anchorSlot = -1;
    this.returnSlot = -1;
    this.desiredYaw = null;
    this.lastAbortReason = reason;
  }

  _getSwapDelayTicks() {
    if (typeof this.cfg.lungeSwapDelayTicks === 'number') {
      return Math.max(1, Math.round(this.cfg.lungeSwapDelayTicks));
    }
    if (typeof this.cfg.lungeSwapDelayMs === 'number') {
      return Math.max(1, Math.round(this.cfg.lungeSwapDelayMs / 50));
    }
    return 1;
  }

  _resolveReturnSlot(preferMace = false) {
    const prefReturn = this.cfg.preferredReturnSlot !== undefined ? this.cfg.preferredReturnSlot : -1;
    if (preferMace) {
      const mace = selectBestMace(this.bot, {
        isAirborne: Boolean(this.bot && this.bot.entity && !this.bot.entity.onGround),
        maceEnchantPriority: this.cfg.maceEnchantPriority
      });
      if (mace && mace.inHotbar && mace.hotbarIndex >= 0) {
        return mace.hotbarIndex;
      }
    }
    return findPrimaryWeaponSlot(this.bot, prefReturn);
  }

  /**
   * Checks whether `MOBILITY_SWAP` can start.
   */
  canStartMobilitySwap(target, opts = {}) {
    if (this.cfg.lungeSwapEnabled === false) return { ok: false, reason: 'disabled' };
    if (this.isBusy()) return { ok: false, reason: 'busy' };
    const now = opts.now !== undefined ? opts.now : Date.now();
    const cdMs = this.cfg.lungeSwapCooldownMs !== undefined ? this.cfg.lungeSwapCooldownMs : 1100;
    if (this.lastMobilitySwapAt > 0 && (now - this.lastMobilitySwapAt) < cdMs) return { ok: false, reason: 'cooldown' };

    const minHunger = Math.max(6, this.cfg.minHungerReserve !== undefined ? this.cfg.minHungerReserve : 8);
    const phys = canUseSpearLungePhysics(this.bot, { minHungerReserve: minHunger });
    if (!phys.ok) return { ok: false, reason: phys.reason };

    const minDur = this.cfg.minSpearDurability !== undefined ? this.cfg.minSpearDurability : 10;
    const spear = findLungeSpear(this.bot, { minDurability: minDur });
    if (!spear) return { ok: false, reason: 'no_lunge_spear' };

    if (!opts.force && target && target.position) {
      const dist = this.bot.entity.position.distanceTo(target.position);
      if (dist < 3.6 || dist > 14.0) return { ok: false, reason: 'out_of_range' };
    }
    return { ok: true, spear };
  }

  /**
   * Checks whether `REACH_SWAP` (Spear Reach Swap in `2.0..4.5b` window) can start.
   */
  canStartReachSwap(target, opts = {}) {
    if (this.cfg.spearReachSwapEnabled === false) return { ok: false, reason: 'disabled' };
    if (this.isBusy()) return { ok: false, reason: 'busy' };
    if (!target || !target.isValid || !target.position) return { ok: false, reason: 'no_target' };

    const now = opts.now !== undefined ? opts.now : Date.now();
    const cdMs = this.cfg.reachSwapCooldownMs !== undefined ? this.cfg.reachSwapCooldownMs : 650;
    if (this.lastReachSwapAt > 0 && (now - this.lastReachSwapAt) < cdMs) return { ok: false, reason: 'cooldown' };

    const reachDist = getReachDistance(this.bot, target);
    const minWindow = opts.minRange !== undefined ? opts.minRange : (opts.force ? SPEAR_MIN_HIT_RANGE : 3.05);
    const maxWindow = opts.maxRange !== undefined ? opts.maxRange : SPEAR_MAX_HIT_RANGE;
    // Strictly avoid the < 2.0-block spear deadzone
    if (reachDist < SPEAR_MIN_HIT_RANGE || reachDist < minWindow || reachDist > maxWindow) {
      return { ok: false, reason: reachDist < SPEAR_MIN_HIT_RANGE ? 'deadzone' : 'out_of_range' };
    }

    const minDur = this.cfg.minSpearDurability !== undefined ? this.cfg.minSpearDurability : 5;
    const spear = findBestSpear(this.bot, { minDurability: minDur });
    if (!spear) return { ok: false, reason: 'no_spear' };

    return { ok: true, spear, reachDist };
  }

  startMobilitySwap(target, opts = {}) {
    const check = this.canStartMobilitySwap(target, opts);
    if (!check.ok) {
      this.lastAbortReason = check.reason;
      return false;
    }

    this.subMode = 'MOBILITY_SWAP';
    this.ticks = 0;
    this.waitTicksRemaining = 0;
    this.spearSwappedAt = 0;
    this.desiredYaw = typeof opts.yaw === 'number' ? opts.yaw : null;
    this.returnSlot = opts.returnSlot !== undefined ? opts.returnSlot : this._resolveReturnSlot(false);
    this.lastAbortReason = null;

    // If holding a high-cooldown weapon (mace/axe > 700ms), switch to a low/no-cooldown anchor slot first
    const heldCd = getWeaponAttackCooldownMs(this.bot.heldItem);
    const prefAnchor = this.cfg.preferredAnchorSlot !== undefined ? this.cfg.preferredAnchorSlot : -1;
    const anchor = heldCd > 700
      ? findLowCooldownAnchorSlot(this.bot, prefAnchor, check.spear.hotbarIndex)
      : -1;

    if (anchor >= 0 && anchor !== this.bot.quickBarSlot) {
      this.anchorSlot = anchor;
      this.state = 'ANCHOR_PRE';
    } else {
      this.anchorSlot = -1;
      this.state = 'EQUIP_SPEAR';
    }
    return true;
  }

  startReachSwap(target, opts = {}) {
    const check = this.canStartReachSwap(target, opts);
    if (!check.ok) {
      this.lastAbortReason = check.reason;
      return false;
    }

    this.subMode = 'REACH_SWAP';
    this.ticks = 0;
    this.waitTicksRemaining = 0;
    this.spearSwappedAt = 0;
    this.anchorSlot = -1;
    this.desiredYaw = null;
    this.returnSlot = opts.returnSlot !== undefined
      ? opts.returnSlot
      : this._resolveReturnSlot(Boolean(this.cfg.reachSwapPreferMace));
    this.state = 'EQUIP_SPEAR';
    this.lastAbortReason = null;
    return true;
  }

  /**
   * Advances one 20-TPS tick of `LungeSwapSkill`. Returns `true` while active.
   */
  tick(target, opts = {}) {
    if (!this.isBusy()) return false;
    this.ticks++;

    const now = opts.now !== undefined ? opts.now : Date.now();
    const maxTicks = this.cfg.lungeSwapTimeoutTicks !== undefined ? this.cfg.lungeSwapTimeoutTicks : 34;
    if (this.ticks > maxTicks) {
      this.cancel('timeout');
      return false;
    }

    if (this.subMode === 'REACH_SWAP' && (!target || !target.isValid || !target.position)) {
      this.cancel('target_invalid');
      return false;
    }

    if (hasHeavyKnockback(this.bot, target)) {
      this.cancel('heavy_knockback');
      return false;
    }

    // State 1: Optional low-cooldown anchor tap before Lunge spear swap
    if (this.state === 'ANCHOR_PRE') {
      const phys = canUseSpearLungePhysics(this.bot, { minHungerReserve: 6 });
      if (!phys.ok) {
        this.cancel(phys.reason);
        return false;
      }
      switchHotbarSlot(this.bot, this.anchorSlot);
      this.state = 'EQUIP_SPEAR';
      return true;
    }

    // State 2 & 3: Equip Spear + Aim + 1-tick settled Jab
    if (this.state === 'EQUIP_SPEAR' || this.state === 'SPEAR_JAB') {
      if (this.subMode === 'MOBILITY_SWAP') {
        const phys = canUseSpearLungePhysics(this.bot, { minHungerReserve: 6 });
        if (!phys.ok) {
          this.cancel(phys.reason);
          return false;
        }
      }

      const minDur = this.cfg.minSpearDurability !== undefined ? this.cfg.minSpearDurability : 8;
      const spear = this.subMode === 'MOBILITY_SWAP'
        ? findLungeSpear(this.bot, { minDurability: minDur })
        : findBestSpear(this.bot, { minDurability: minDur });
      if (!spear) {
        this.cancel('no_spear');
        return false;
      }

      const reachDist = target ? getReachDistance(this.bot, target) : Infinity;
      if (this.subMode === 'REACH_SWAP' && (reachDist < SPEAR_MIN_HIT_RANGE || reachDist > SPEAR_MAX_HIT_RANGE + 0.35)) {
        // Target closed into < 2.0b deadzone or escaped -> immediately swap to close-range weapon!
        this.state = 'SWAP_BACK';
      } else {
        const prefSpearSlot = this.cfg.preferredSpearSlot !== undefined ? this.cfg.preferredSpearSlot : -1;
        const eq = equipItemRecord(this.bot, spear, prefSpearSlot);
        if (eq.swapped) {
          this.spearSwappedAt = now;
        }

        const minChargeRatio = this.subMode === 'MOBILITY_SWAP'
          ? (this.cfg.minLungeChargeRatio !== undefined ? this.cfg.minLungeChargeRatio : 0.95)
          : (this.cfg.minSpearReachChargeRatio !== undefined ? this.cfg.minSpearReachChargeRatio : 0.85);
        const requiredChargeMs = Math.round(1000 * minChargeRatio);
        const chargeReady = this.spearSwappedAt === 0 || (now - this.spearSwappedAt) >= requiredChargeMs;

        let aim = { aligned: true };
        if (this.aimer) {
          if (this.subMode === 'REACH_SWAP' && target) {
            aim = this.aimer.stepTowardsEntity(target, {
              speedMultiplier: 2.5,
              toleranceRad: 0.22,
              force: true,
              requireServerSync: true
            });
          } else {
            const pos = this.bot.entity.position;
            const yaw = typeof this.desiredYaw === 'number'
              ? this.desiredYaw
              : (target && target.position
                  ? Math.atan2(-(target.position.x - pos.x), -(target.position.z - pos.z))
                  : (this.bot.entity.yaw || 0));
            aim = this.aimer.stepTowardsAngles(yaw, 0.0, {
              speedMultiplier: 2.6,
              toleranceRad: 0.18,
              force: true,
              requireServerSync: true
            });
          }
        }

        if (typeof this.bot.setControlState === 'function') {
          this.bot.setControlState('forward', true);
          this.bot.setControlState('back', false);
          this.bot.setControlState('sprint', (this.bot.food === undefined || this.bot.food > 6));
        }

        if (this.state === 'EQUIP_SPEAR') {
          if (eq.held && !eq.swapped && aim.aligned && chargeReady) {
            this.state = 'SPEAR_JAB';
          } else {
            return true;
          }
        }

        if (this.state === 'SPEAR_JAB') {
          if (eq.swapped || !eq.held || !aim.aligned || !chargeReady) return true;
          if (
            target &&
            reachDist >= SPEAR_MIN_HIT_RANGE &&
            reachDist <= SPEAR_MAX_HIT_RANGE &&
            typeof this.bot.attack === 'function'
          ) {
            this.bot.attack(target);
          } else if (typeof this.bot.swingArm === 'function') {
            this.bot.swingArm('right');
          }

          if (this.subMode === 'MOBILITY_SWAP') this.lastMobilitySwapAt = now;
          else this.lastReachSwapAt = now;

          this.waitTicksRemaining = this._getSwapDelayTicks();
          this.state = 'SWAP_BACK_WAIT';
          return true;
        }
      }
    }

    // State 4: Configurable tick delay before swapping back to primary weapon
    if (this.state === 'SWAP_BACK_WAIT') {
      this.waitTicksRemaining--;
      if (this.waitTicksRemaining <= 0) {
        this.state = 'SWAP_BACK';
      } else {
        return true;
      }
    }

    // State 5: Swap back to designated return weapon (sword, axe, or mace)
    if (this.state === 'SWAP_BACK') {
      if (this.returnSlot >= 0 && this.returnSlot < 9) {
        switchHotbarSlot(this.bot, this.returnSlot);
      }
      this.cancel('completed');
      return true;
    }

    return true;
  }
}

module.exports = { LungeSwapSkill };
