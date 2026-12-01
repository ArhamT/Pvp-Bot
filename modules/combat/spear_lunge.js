'use strict';

const {
  findLungeSpear,
  equipItemRecord,
  canUseSpearLungePhysics,
  getReachDistance,
  hasHeavyKnockback
} = require('./combat_utils');

const SPEAR_MIN_HIT_RANGE = 2.0;
const SPEAR_MAX_HIT_RANGE = 4.5;

/**
 * Modular Skill 1: `SpearLungeSkill` (`modules/combat/spear_lunge.js`)
 * Mobility, Gap-Close & Disengage using Minecraft Java 1.21.11+ Lunge-enchanted Spears.
 *
 * Non-blocking tick FSM:
 *   IDLE -> EQUIP_AIM -> JAB -> IDLE
 *
 * Enforces:
 * - `*_spear` enchanted with `lunge` (I–III), promoting from inventory to preferred hotbar slot if needed
 * - `bot.food >= max(6, minHungerReserve)` and durability >= `minSpearDurability`
 * - Not in water/lava, not riding an entity, not gliding with an Elytra
 * - Near-horizontal pitch (`~0` rad) along desired movement vector to maximize horizontal impulse
 * - 1-tick post-swap settle (never same-tick slot swap + jab)
 */
class SpearLungeSkill {
  constructor(bot, config = {}, aimer = null) {
    this.bot = bot;
    this.aimer = aimer;
    this.cfg = (config && config.combat && config.combat.spearSkills) || config || {};

    this.state = 'IDLE'; // 'IDLE' | 'EQUIP_AIM' | 'JAB'
    this.mode = null;    // 'GAP_CLOSE' | 'DISENGAGE'
    this.ticks = 0;
    this.spearSwappedAt = 0;
    this.desiredYaw = null;
    this.lastUsedAt = 0;
    this.lastAbortReason = null;
  }

  isBusy() {
    return this.state !== 'IDLE';
  }

  cancel(reason = 'cancelled') {
    this.state = 'IDLE';
    this.mode = null;
    this.ticks = 0;
    this.spearSwappedAt = 0;
    this.desiredYaw = null;
    this.lastAbortReason = reason;
  }

  _getMinHunger() {
    return Math.max(6, this.cfg.minHungerReserve !== undefined ? this.cfg.minHungerReserve : 8);
  }

  _getMinDurability() {
    return this.cfg.minSpearDurability !== undefined ? this.cfg.minSpearDurability : 10;
  }

  _getCooldownMs() {
    return this.cfg.lungeCooldownMs !== undefined ? this.cfg.lungeCooldownMs : 1200;
  }

  /**
   * Evaluates whether `spearLunge` can legally activate right now.
   */
  canStart(target, opts = {}) {
    if (this.cfg.spearLungeEnabled === false) return { ok: false, reason: 'disabled' };
    if (this.isBusy()) return { ok: false, reason: 'busy' };
    const now = opts.now !== undefined ? opts.now : Date.now();
    if (this.lastUsedAt > 0 && (now - this.lastUsedAt) < this._getCooldownMs()) {
      return { ok: false, reason: 'cooldown' };
    }

    const phys = canUseSpearLungePhysics(this.bot, { minHungerReserve: this._getMinHunger() });
    if (!phys.ok) return { ok: false, reason: phys.reason };

    const spear = findLungeSpear(this.bot, { minDurability: this._getMinDurability() });
    if (!spear) return { ok: false, reason: 'no_lunge_spear' };

    // Account for Lunge hunger cost (1/2/3 points per level) so bot doesn't starve below 6
    if ((phys.env.food - spear.lungeLevel) < 6 && !opts.ignoreHungerBudget) {
      return { ok: false, reason: 'hunger_budget' };
    }

    const mode = opts.mode || 'GAP_CLOSE';
    if (mode === 'GAP_CLOSE') {
      if (!target || !target.isValid || !target.position) return { ok: false, reason: 'no_target' };
      const dist = this.bot.entity.position.distanceTo(target.position);
      const minGap = this.cfg.lungeGapCloseMinDist !== undefined ? this.cfg.lungeGapCloseMinDist : 4.2;
      const maxGap = this.cfg.lungeGapCloseMaxDist !== undefined ? this.cfg.lungeGapCloseMaxDist : 14.0;
      if (!opts.force && (dist < minGap || dist > maxGap)) {
        return { ok: false, reason: 'out_of_range' };
      }
    }

    return { ok: true, spear, mode };
  }

  /**
   * Starts a non-blocking Spear Lunge in `GAP_CLOSE` or `DISENGAGE` mode.
   */
  start(target, opts = {}) {
    const check = this.canStart(target, opts);
    if (!check.ok) {
      this.lastAbortReason = check.reason;
      return false;
    }
    this.state = 'EQUIP_AIM';
    this.mode = check.mode;
    this.ticks = 0;
    this.spearSwappedAt = 0;
    this.desiredYaw = typeof opts.yaw === 'number' ? opts.yaw : null;
    this.lastAbortReason = null;
    return true;
  }

  _computeTargetYaw(target) {
    if (typeof this.desiredYaw === 'number') return this.desiredYaw;
    const pos = this.bot.entity.position;
    if (!target || !target.position) return this.bot.entity.yaw || 0;
    if (this.mode === 'DISENGAGE') {
      // Away from target
      return Math.atan2(-(pos.x - target.position.x), -(pos.z - target.position.z));
    }
    return Math.atan2(-(target.position.x - pos.x), -(target.position.z - pos.z));
  }

  /**
   * Advances one 20-TPS tick of `SpearLungeSkill`. Returns `true` while owning combat controls.
   */
  tick(target, opts = {}) {
    if (!this.isBusy()) return false;
    this.ticks++;

    const now = opts.now !== undefined ? opts.now : Date.now();
    const maxTicks = this.cfg.lungeTimeoutTicks !== undefined ? this.cfg.lungeTimeoutTicks : 30;
    if (this.ticks > maxTicks) {
      this.cancel('timeout');
      return false;
    }

    if (this.mode === 'GAP_CLOSE' && (!target || !target.isValid || !target.position)) {
      this.cancel('target_invalid');
      return false;
    }

    const phys = canUseSpearLungePhysics(this.bot, { minHungerReserve: 6 });
    if (!phys.ok) {
      this.cancel(phys.reason);
      return false;
    }

    if (hasHeavyKnockback(this.bot, target)) {
      this.cancel('heavy_knockback');
      return false;
    }

    const spear = findLungeSpear(this.bot, { minDurability: this._getMinDurability() });
    if (!spear) {
      this.cancel('no_lunge_spear');
      return false;
    }

    const yaw = this._computeTargetYaw(target);
    // Horizontal pitch (~0 rad) maximizes horizontal lunge impulse
    const aim = this.aimer
      ? this.aimer.stepTowardsAngles(yaw, 0.0, {
          speedMultiplier: 2.8,
          toleranceRad: 0.16,
          force: true,
          requireServerSync: true
        })
      : { aligned: true };

    if (typeof this.bot.setControlState === 'function') {
      this.bot.setControlState('sneak', false);
      this.bot.setControlState('forward', true);
      this.bot.setControlState('back', false);
      this.bot.setControlState('sprint', phys.env.food > 6);
      this.bot.setControlState('jump', false);
    }

    const preferredSlot = this.cfg.preferredSpearSlot !== undefined ? this.cfg.preferredSpearSlot : -1;
    const eq = equipItemRecord(this.bot, spear, preferredSlot);
    if (eq.swapped) {
      this.spearSwappedAt = now;
    }

    const minChargeRatio = this.cfg.minLungeChargeRatio !== undefined ? this.cfg.minLungeChargeRatio : 0.95;
    const requiredChargeMs = Math.round(1000 * minChargeRatio);
    const chargeReady = this.spearSwappedAt === 0 || (now - this.spearSwappedAt) >= requiredChargeMs;

    if (this.state === 'EQUIP_AIM') {
      // Wait for 1-tick slot settle + full Spear attack cooldown + aim alignment before firing jab
      if (eq.held && !eq.swapped && aim.aligned && chargeReady) {
        this.state = 'JAB';
      } else {
        return true;
      }
    }

    if (this.state === 'JAB') {
      if (eq.swapped || !eq.held || !aim.aligned || !chargeReady) {
        return true;
      }
      const reachDist = target ? getReachDistance(this.bot, target) : Infinity;
      if (
        this.mode === 'GAP_CLOSE' &&
        target &&
        reachDist >= SPEAR_MIN_HIT_RANGE &&
        reachDist <= SPEAR_MAX_HIT_RANGE &&
        typeof this.bot.attack === 'function'
      ) {
        this.bot.attack(target);
      } else if (typeof this.bot.swingArm === 'function') {
        this.bot.swingArm('right');
      }
      this.lastUsedAt = now;
      this.cancel('completed');
      return true;
    }

    return true;
  }
}

module.exports = {
  SpearLungeSkill,
  SPEAR_MIN_HIT_RANGE,
  SPEAR_MAX_HIT_RANGE
};
