'use strict';

const { SWORD_PRIORITY } = require('../constants');
const { findInventoryItem, ensureItemHeld } = require('../inventory_utils');

/**
 * Skill 3: `DuraTradeCombosSkill` (`modules/nethpot/dura_trade_combos.js`)
 * - Crit-to-Turn Disengage (`turn_disengage`):
 *   Chains `3` critical hits on a gapping opponent (`2` crits when ping > `highPingCritAdjustMs` 80ms),
 *   then executes a jumping falling sprint-hit while rotating yaw away on the final strike for safe gapping.
 * - 3-Block Reach-Edge Bait (`reach_edge_bait`):
 *   After `3` crits on a gapping opponent, holds `~3.0b` edge, steps just outside (`~3.25b`) as their
 *   gap finishes to whiff-bait their swing, then steps back in for an extra crit + sprint-reset KB hit.
 * - High-HP Gap Counter:
 *   When opponent repeatedly gaps at high HP (`oppHighHpGapCount >= 2`), equips Totem in offhand,
 *   maintains relentless sword pressure, and bleeds opponent armor durability.
 */
class DuraTradeCombosSkill {
  constructor(bot, config = {}, aimer = null) {
    this.bot = bot;
    this.aimer = aimer;
    this.cfg = (config && config.nethpot) || {};

    this.state = 'IDLE'; // 'IDLE' | 'CRIT_CHAIN' | 'TURN_DISENGAGE' | 'REACH_BAIT_STEP_OUT' | 'REACH_BAIT_PUNISH'
    this.ticks = 0;
    this.critsLanded = 0;
    this.targetCrits = 3;
    this.lastHitAt = 0;
    this.highHpCounterActive = false;
    this.lastAbortReason = null;
  }

  isBusy() {
    return this.state !== 'IDLE';
  }

  cancel(reason = 'cancelled') {
    if (this.bot && typeof this.bot.setControlState === 'function') {
      this.bot.setControlState('jump', false);
    }
    this.state = 'IDLE';
    this.ticks = 0;
    this.critsLanded = 0;
    this.lastAbortReason = reason;
  }

  _getTargetCritCount(pingMs) {
    const threshold = this.cfg.highPingCritAdjustMs !== undefined ? this.cfg.highPingCritAdjustMs : 80;
    return pingMs > threshold ? 2 : 3;
  }

  canStart(target, snap = {}) {
    if (this.isBusy()) return false;
    if (!target || !target.isValid || !target.position) return false;
    const dist = this.bot.entity.position.distanceTo(target.position);
    return Boolean(snap.oppGapping && dist <= 4.5);
  }

  start(target, snap = {}) {
    if (!this.canStart(target, snap)) return false;
    this.state = 'CRIT_CHAIN';
    this.ticks = 0;
    this.critsLanded = 0;
    this.targetCrits = this._getTargetCritCount(snap.pingMs || 40);
    this.lastAbortReason = null;
    return true;
  }

  /**
   * High-HP Gap Counter: if opponent repeatedly gaps at high HP, equip offhand Totem via `bot.equip`
   * so we can maintain relentless sword aggression without risking a drop.
   */
  ensureHighHpCounterTotem(snap) {
    const triggerCount = this.cfg.highHpGapTriggerCount !== undefined ? this.cfg.highHpGapTriggerCount : 2;
    if ((snap.oppHighHpGapCount || 0) < triggerCount) {
      this.highHpCounterActive = false;
      return false;
    }
    this.highHpCounterActive = true;
    const offhand = this.bot && this.bot.inventory && Array.isArray(this.bot.inventory.slots)
      ? this.bot.inventory.slots[45]
      : null;
    if (offhand && offhand.name === 'totem_of_undying') return false;

    const totem = findInventoryItem(this.bot, 'totem_of_undying');
    if (totem && totem.item && typeof this.bot.equip === 'function') {
      Promise.resolve(this.bot.equip(totem.item, 'off-hand')).catch(() => {});
      return true;
    }
    return false;
  }

  /**
   * Advances one 20-TPS tick. Returns `true` while owning combat controls.
   */
  tick(target, snap = {}, opts = {}) {
    if (!this.isBusy()) return false;
    this.ticks++;

    if (!target || !target.isValid || !target.position) {
      this.cancel('target_invalid');
      return false;
    }
    const maxTicks = this.cfg.duraComboTimeoutTicks !== undefined ? this.cfg.duraComboTimeoutTicks : 70;
    if (this.ticks > maxTicks) {
      this.cancel('timeout');
      return false;
    }

    const now = opts.now !== undefined ? opts.now : Date.now();
    const pos = this.bot.entity.position;
    const dist = pos.distanceTo(target.position);
    if (dist > 6.5) {
      this.cancel('out_of_range');
      return false;
    }

    const sword = findInventoryItem(this.bot, SWORD_PRIORITY);
    const eq = sword ? ensureItemHeld(this.bot, sword) : { held: true, swapped: false };
    const onGround = Boolean(this.bot.entity.onGround);
    const velY = this.bot.entity.velocity ? (this.bot.entity.velocity.y || 0) : 0;

    // 1. CRIT_CHAIN: chain 3 crits (2 if ping > 80ms) on gapping opponent
    if (this.state === 'CRIT_CHAIN') {
      const aim = this.aimer
        ? this.aimer.stepTowardsEntity(target, { speedMultiplier: 2.2, toleranceRad: 0.28, force: true })
        : { aligned: true };

      if (typeof this.bot.setControlState === 'function') {
        this.bot.setControlState('forward', dist > 2.3);
        this.bot.setControlState('back', dist < 1.8);
        this.bot.setControlState('sprint', false);
        this.bot.setControlState('jump', onGround && dist <= 3.5);
      }

      if (eq.held && !eq.swapped && aim.aligned && dist <= 3.1 && velY < -0.05 && (now - this.lastHitAt) >= 580) {
        if (typeof this.bot.attack === 'function') {
          this.bot.attack(target);
        }
        this.lastHitAt = now;
        this.critsLanded++;
        if (this.critsLanded >= this.targetCrits) {
          const mode = this.cfg.duraComboMode || 'turn_disengage';
          this.state = mode === 'reach_edge_bait' ? 'REACH_BAIT_STEP_OUT' : 'TURN_DISENGAGE';
          this.ticks = 0;
        }
      }
      return true;
    }

    // 2A. TURN_DISENGAGE: jumping falling sprint-hit while rotating yaw away on final strike
    if (this.state === 'TURN_DISENGAGE') {
      const awayYaw = Math.atan2(-(pos.x - target.position.x), -(pos.z - target.position.z));
      if (this.aimer) {
        this.aimer.stepTowardsAngles(awayYaw, 0.0, { speedMultiplier: 2.8, force: true });
      }
      if (typeof this.bot.setControlState === 'function') {
        this.bot.setControlState('forward', true);
        this.bot.setControlState('back', false);
        this.bot.setControlState('sprint', true);
        this.bot.setControlState('jump', onGround);
      }
      if (eq.held && !eq.swapped && dist <= 3.2 && velY < -0.05 && (now - this.lastHitAt) >= 500) {
        if (typeof this.bot.attack === 'function') {
          this.bot.attack(target);
        }
        this.lastHitAt = now;
        this.cancel('turn_disengage_complete');
        return true;
      }
      if (this.ticks >= 12) {
        this.cancel('turn_disengage_complete');
        return false;
      }
      return true;
    }

    // 2B. REACH_BAIT_STEP_OUT: step just outside 3.0b (~3.25b) as gap finishes to whiff-bait swing
    if (this.state === 'REACH_BAIT_STEP_OUT') {
      if (this.aimer) {
        this.aimer.stepTowardsEntity(target, { speedMultiplier: 2.2, force: true });
      }
      if (typeof this.bot.setControlState === 'function') {
        this.bot.setControlState('forward', false);
        this.bot.setControlState('back', dist < 3.25);
        this.bot.setControlState('sprint', false);
        this.bot.setControlState('jump', false);
      }
      if (!snap.oppGapping || dist >= 3.2 || this.ticks >= 10) {
        this.state = 'REACH_BAIT_PUNISH';
        this.ticks = 0;
      }
      return true;
    }

    // 2C. REACH_BAIT_PUNISH: step back into 3.0b reach for extra crit + sprint-reset KB hit
    if (this.state === 'REACH_BAIT_PUNISH') {
      const aim = this.aimer
        ? this.aimer.stepTowardsEntity(target, { speedMultiplier: 2.4, toleranceRad: 0.28, force: true })
        : { aligned: true };
      if (typeof this.bot.setControlState === 'function') {
        this.bot.setControlState('forward', true);
        this.bot.setControlState('back', false);
        this.bot.setControlState('sprint', true);
        this.bot.setControlState('jump', onGround && dist <= 3.4);
      }
      if (eq.held && !eq.swapped && aim.aligned && dist <= 3.1 && (now - this.lastHitAt) >= 550) {
        if (typeof this.bot.attack === 'function') {
          this.bot.attack(target);
        }
        this.lastHitAt = now;
        this.cancel('reach_bait_complete');
        return true;
      }
      if (this.ticks >= 14) {
        this.cancel('reach_bait_timeout');
        return false;
      }
      return true;
    }

    return false;
  }
}

module.exports = { DuraTradeCombosSkill };
