'use strict';

/**
 * Skill 4: `AntiStrafeGroundHoldSkill` (`modules/nethpot/anti_strafe_hold.js`)
 * No-KB Strafe Counter:
 * - Detects lateral circle-strafe acceleration patterns when the opponent attempts to strafe-lock.
 * - Predicts the strafe trajectory and holds `forward` (W) directly into the opponent's movement
 *   vector with `jump = false` (unless opponent backs off beyond melee reach) to reduce KB displacement.
 */
class AntiStrafeGroundHoldSkill {
  constructor(bot, config = {}, aimer = null) {
    this.bot = bot;
    this.aimer = aimer;
    this.cfg = (config && config.nethpot) || {};

    this.prevLateralSpeed = 0;
    this.strafeLockTicks = 0;
    this.active = false;
  }

  reset() {
    this.prevLateralSpeed = 0;
    this.strafeLockTicks = 0;
    this.active = false;
  }

  /**
   * Evaluates opponent lateral circle-strafe acceleration and returns `{ active, predictedPoint }`.
   */
  evaluate(target) {
    if (this.cfg.antiStrafeEnabled === false || !this.bot || !this.bot.entity || !target || !target.isValid || !target.position) {
      this.reset();
      return { active: false, predictedPoint: null };
    }

    const pos = this.bot.entity.position;
    const dx = target.position.x - pos.x;
    const dz = target.position.z - pos.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 1.2 || dist > 4.6) {
      this.strafeLockTicks = Math.max(0, this.strafeLockTicks - 1);
      this.active = false;
      return { active: false, predictedPoint: null };
    }

    const tv = target.velocity || { x: 0, y: 0, z: 0 };
    // Unit radial (bot -> target) and perpendicular right vector
    const ux = dx / dist;
    const uz = dz / dist;
    const rx = -uz;
    const rz = ux;

    const lateralSpeed = (tv.x || 0) * rx + (tv.z || 0) * rz;
    const lateralAccel = Math.abs(lateralSpeed - this.prevLateralSpeed);
    this.prevLateralSpeed = lateralSpeed;

    if (Math.abs(lateralSpeed) >= 0.14 || (Math.abs(lateralSpeed) >= 0.10 && lateralAccel >= 0.04)) {
      this.strafeLockTicks = Math.min(12, this.strafeLockTicks + 1);
    } else {
      this.strafeLockTicks = Math.max(0, this.strafeLockTicks - 1);
    }

    this.active = this.strafeLockTicks >= 3;
    if (!this.active) {
      return { active: false, predictedPoint: null };
    }

    // Predict 2 ticks ahead along opponent's strafe vector
    const predPos = target.position.offset((tv.x || 0) * 2.0, 1.15, (tv.z || 0) * 2.0);
    return { active: true, predictedPoint: predPos, dist };
  }

  /**
   * Applies grounded W-hold directly into opponent's predicted strafe vector (no jumping inside reach).
   */
  applyGroundHold(target, evalRes) {
    if (!evalRes || !evalRes.active || !evalRes.predictedPoint) return false;
    if (this.aimer) {
      this.aimer.stepTowardsPoint(evalRes.predictedPoint, { speedMultiplier: 2.3, toleranceRad: 0.25, force: true });
    }
    if (typeof this.bot.setControlState === 'function') {
      const beyondReach = evalRes.dist > 3.2;
      this.bot.setControlState('forward', true);
      this.bot.setControlState('back', false);
      this.bot.setControlState('left', false);
      this.bot.setControlState('right', false);
      this.bot.setControlState('sprint', (this.bot.food === undefined || this.bot.food > 6));
      // Ground-hold without jumping unless opponent backs off beyond melee reach
      this.bot.setControlState('jump', beyondReach && Boolean(this.bot.entity.onGround));
    }
    return true;
  }
}

module.exports = { AntiStrafeGroundHoldSkill };
