'use strict';

const { Vec3 } = require('vec3');
const { inspectColumnStep, SWORD_PRIORITY } = require('../constants');
const { findInventoryItem, ensureItemHeld } = require('../inventory_utils');

const CARDINAL_DIRS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1]
];

/**
 * Skill 2: `SmartGapAndCancelSkill` (`modules/nethpot/smart_gap_cancel.js`)
 * - Positional Gap Safety Check (corner/wall distance, opponent reach, relative closing velocity)
 * - Dynamic Gap-Cancel Punish (cancels gap with `deactivateItem()` if opponent turns back/disengages,
 *   swaps to Netherite Sword, and lands a sprint-crit in their back; also supports intentional bait cancels)
 * - Splash Pot Interception ("Pot-Steal": walks directly into low-HP opponent hitbox when they turn to splash)
 */
class SmartGapAndCancelSkill {
  constructor(bot, config = {}, aimer = null) {
    this.bot = bot;
    this.aimer = aimer;
    this.cfg = (config && config.nethpot) || {};

    this.state = 'IDLE'; // 'IDLE' | 'EATING_GAP' | 'CANCEL_PUNISH' | 'POT_STEAL'
    this.ticks = 0;
    this.eatStartAt = 0;
    this.isBaitCancel = false;
    this.punishTicks = 0;
    this.potStealTicks = 0;
    this.lastGapCancelAt = 0;
    this.lastAbortReason = null;
  }

  isBusy() {
    return this.state !== 'IDLE';
  }

  cancel(reason = 'cancelled') {
    if (this.state === 'EATING_GAP' && this.bot && typeof this.bot.deactivateItem === 'function') {
      try { this.bot.deactivateItem(); } catch (_) {}
    }
    this.state = 'IDLE';
    this.ticks = 0;
    this.isBaitCancel = false;
    this.punishTicks = 0;
    this.potStealTicks = 0;
    this.lastAbortReason = reason;
  }

  /**
   * Evaluates arena corner/wall geometry, opponent reach, and closing velocity before starting a gap.
   */
  isPositionSafeToGap(target) {
    if (!this.bot || !this.bot.entity || !this.bot.entity.position) return false;
    const pos = this.bot.entity.position;
    const cornerRadius = this.cfg.cornerSafetyRadius !== undefined ? this.cfg.cornerSafetyRadius : 2.2;

    if (typeof this.bot.blockAt === 'function') {
      let blockedDirs = 0;
      for (let i = 0; i < CARDINAL_DIRS.length; i++) {
        const [dx, dz] = CARDINAL_DIRS[i];
        const col = inspectColumnStep(this.bot, pos.x + dx * cornerRadius, pos.y, pos.z + dz * cornerRadius);
        if (col.blocked) blockedDirs++;
      }
      // Pinned in a corner (>= 2 adjacent walls within cornerSafetyRadius)
      if (blockedDirs >= 2) return false;
    }

    if (target && target.isValid && target.position) {
      const dist = pos.distanceTo(target.position);
      // Do not start a 1.6s gap inside free-crit melee range unless opponent is actively turning/retreating
      if (dist < 3.4) {
        const tv = target.velocity || { x: 0, z: 0 };
        const dx = pos.x - target.position.x;
        const dz = pos.z - target.position.z;
        const len = Math.hypot(dx, dz) || 1;
        const closingSpeed = ((tv.x || 0) * dx + (tv.z || 0) * dz) / len;
        if (closingSpeed > -0.05) return false;
      }
    }
    return true;
  }

  _isOpponentTurningAway(target) {
    if (!target || !target.isValid || !target.position || !this.bot || !this.bot.entity) return false;
    const pos = this.bot.entity.position;
    const dxToBot = pos.x - target.position.x;
    const dzToBot = pos.z - target.position.z;
    const yawToBot = Math.atan2(-dxToBot, -dzToBot);
    const oppYaw = typeof target.yaw === 'number' ? target.yaw : yawToBot;
    let diff = Math.abs(oppYaw - yawToBot) % (Math.PI * 2);
    if (diff > Math.PI) diff = Math.PI * 2 - diff;

    const tv = target.velocity || { x: 0, z: 0 };
    const movingAway = ((tv.x || 0) * (-dxToBot) + (tv.z || 0) * (-dzToBot)) > 0.04;
    return diff > (Math.PI * 0.55) || (diff > (Math.PI * 0.42) && movingAway);
  }

  startGap(target, opts = {}) {
    if (this.isBusy()) return false;
    if (!opts.force && !this.isPositionSafeToGap(target)) {
      this.lastAbortReason = 'unsafe_corner_or_range';
      return false;
    }
    const gapple = findInventoryItem(this.bot, ['enchanted_golden_apple', 'golden_apple']);
    if (!gapple) return false;

    const eq = ensureItemHeld(this.bot, gapple);
    this.ticks = 0;
    this.isBaitCancel = Boolean(opts.baitCancel);
    this.lastAbortReason = null;

    // Wait >= 1 tick after hotbar swap before calling activateItem(false) (packet/anti-cheat invariant)
    if (eq.swapped || !eq.held) {
      this.state = 'EQUIP_GAP';
      this.eatStartAt = 0;
      return true;
    }

    if (typeof this.bot.activateItem === 'function') {
      this.bot.activateItem(false);
    }
    this.state = 'EATING_GAP';
    this.eatStartAt = opts.now !== undefined ? opts.now : Date.now();
    return true;
  }

  startPotSteal(target) {
    if (this.isBusy() || !target || !target.isValid || !target.position) return false;
    this.state = 'POT_STEAL';
    this.ticks = 0;
    this.potStealTicks = 0;
    this.lastAbortReason = null;
    return true;
  }

  /**
   * Advances one 20-TPS tick. Returns `true` while owning movement/item controls.
   */
  tick(target, snap = {}, opts = {}) {
    if (!this.isBusy()) return false;
    this.ticks++;

    if (!target || !target.isValid || !target.position) {
      this.cancel('target_invalid');
      return false;
    }

    const now = opts.now !== undefined ? opts.now : Date.now();
    const pos = this.bot.entity.position;
    const dist = pos.distanceTo(target.position);

    // 0. EQUIP_GAP: settle 1 tick after hotbar swap, then activate Golden Apple eat
    if (this.state === 'EQUIP_GAP') {
      const gapple = findInventoryItem(this.bot, ['enchanted_golden_apple', 'golden_apple']);
      if (!gapple || this.ticks > 6) {
        this.cancel('equip_gap_failed');
        return false;
      }
      if (this.aimer) {
        this.aimer.stepTowardsEntity(target, { speedMultiplier: 2.0, force: true });
      }
      if (typeof this.bot.setControlState === 'function') {
        this.bot.setControlState('sprint', false);
        this.bot.setControlState('jump', false);
        this.bot.setControlState('forward', dist > 5.2);
        this.bot.setControlState('back', dist < 2.8);
      }
      const eq = ensureItemHeld(this.bot, gapple);
      if (eq.swapped || !eq.held) {
        return true;
      }
      if (typeof this.bot.activateItem === 'function') {
        this.bot.activateItem(false);
      }
      this.state = 'EATING_GAP';
      this.ticks = 0;
      this.eatStartAt = now;
      return true;
    }

    // 1. EATING_GAP: monitor opponent yaw/velocity for Dynamic Gap-Cancel Punish or bait cancel
    if (this.state === 'EATING_GAP') {
      const elapsed = now - this.eatStartAt;
      if (elapsed >= 1650 || this.ticks > 36) {
        if (typeof this.bot.deactivateItem === 'function') {
          try { this.bot.deactivateItem(); } catch (_) {}
        }
        this.cancel('gap_completed');
        return false;
      }

      const oppTurned = this._isOpponentTurningAway(target);
      const baitReady = this.isBaitCancel && elapsed >= 350 && dist <= 4.5;
      if ((oppTurned && dist <= 5.5 && elapsed >= 150) || baitReady) {
        if (typeof this.bot.deactivateItem === 'function') {
          try { this.bot.deactivateItem(); } catch (_) {}
        }
        this.lastGapCancelAt = now;
        this.state = 'CANCEL_PUNISH';
        this.punishTicks = 0;
        return this._tickCancelPunish(target);
      }

      // Strafe-kite facing opponent while eating (sprint=false for NoSlow safety)
      if (this.aimer) {
        this.aimer.stepTowardsEntity(target, { speedMultiplier: 2.0, force: true });
      }
      if (typeof this.bot.setControlState === 'function') {
        this.bot.setControlState('sprint', false);
        this.bot.setControlState('jump', false);
        this.bot.setControlState('forward', dist > 5.2);
        this.bot.setControlState('back', dist < 2.8);
      }
      return true;
    }

    // 2. CANCEL_PUNISH: swap to Netherite Sword and land a sprint-crit in opponent's back
    if (this.state === 'CANCEL_PUNISH') {
      return this._tickCancelPunish(target);
    }

    // 3. POT_STEAL: walk directly into opponent's body to intercept splash pot healing radius
    if (this.state === 'POT_STEAL') {
      this.potStealTicks++;
      if (this.potStealTicks > 18 || dist > 6.5 || !snap.oppSplashTurnRecent) {
        this.cancel('pot_steal_done');
        return false;
      }
      const sword = findInventoryItem(this.bot, SWORD_PRIORITY);
      const eq = sword ? ensureItemHeld(this.bot, sword) : { held: true, swapped: false };
      const aim = this.aimer
        ? this.aimer.stepTowardsEntity(target, { speedMultiplier: 2.5, toleranceRad: 0.25, force: true })
        : { aligned: true };

      if (typeof this.bot.setControlState === 'function') {
        this.bot.setControlState('forward', true);
        this.bot.setControlState('back', false);
        this.bot.setControlState('left', false);
        this.bot.setControlState('right', false);
        this.bot.setControlState('sprint', (this.bot.food === undefined || this.bot.food > 6));
        this.bot.setControlState('jump', false);
      }
      if (eq.held && !eq.swapped && dist <= 3.1 && aim.aligned && typeof this.bot.attack === 'function') {
        this.bot.attack(target);
      }
      return true;
    }

    return false;
  }

  _tickCancelPunish(target) {
    this.punishTicks++;
    if (this.punishTicks > 14) {
      this.cancel('punish_timeout');
      return false;
    }

    const sword = findInventoryItem(this.bot, SWORD_PRIORITY);
    const eq = sword ? ensureItemHeld(this.bot, sword) : { held: true, swapped: false };
    const aim = this.aimer
      ? this.aimer.stepTowardsEntity(target, { speedMultiplier: 2.6, toleranceRad: 0.28, force: true })
      : { aligned: true };

    const dist = this.bot.entity.position.distanceTo(target.position);
    const onGround = Boolean(this.bot.entity.onGround);
    const velY = this.bot.entity.velocity ? (this.bot.entity.velocity.y || 0) : 0;

    if (typeof this.bot.setControlState === 'function') {
      this.bot.setControlState('forward', dist > 1.8);
      this.bot.setControlState('back', false);
      this.bot.setControlState('sprint', true);
      this.bot.setControlState('jump', onGround && dist <= 3.8);
    }

    if (eq.held && !eq.swapped && dist <= 3.2 && aim.aligned && velY < -0.05) {
      if (typeof this.bot.attack === 'function') {
        this.bot.attack(target);
      }
      this.cancel('punished');
      return true;
    }
    return true;
  }
}

module.exports = { SmartGapAndCancelSkill };
