'use strict';

const { NethpotStateTracker } = require('./nethpot/nethpot_state');
const { MendCycleMacro } = require('./nethpot/mend_cycle_macro');
const { SmartGapAndCancelSkill } = require('./nethpot/smart_gap_cancel');
const { DuraTradeCombosSkill } = require('./nethpot/dura_trade_combos');
const { AntiStrafeGroundHoldSkill } = require('./nethpot/anti_strafe_hold');

/**
 * High-Tier Netherite Pot (`nethpot`) Combat Coordinator (`modules/nethpot.js`).
 * Orchestrates:
 * - `NethpotStateTracker` (3-phase mend cycle, bot & opponent durability/resource/ping tracking)
 * - `MendCycleMacro` (Phase 1 low-HP gap bait & counter-gap, Phase 2 aggro + offensive totem guard, Phase 3 eco lock)
 * - `SmartGapAndCancelSkill` (corner-safe gapping, gap-cancel back-crit punish, splash pot-steal)
 * - `DuraTradeCombosSkill` (3/2-crit turn-disengage, 3.0b reach-edge bait, high-HP gap counter totem)
 * - `AntiStrafeGroundHoldSkill` (no-KB grounded W-hold counter to lateral circle-strafing)
 */
class NethpotModule {
  constructor(bot, config = {}, aimer = null, survival = null) {
    this.bot = bot;
    this.config = config || {};
    this.nethpotCfg = (config && config.nethpot) || {};
    this.aimer = aimer;
    this.survival = survival;

    this.tracker = new NethpotStateTracker(bot, config, survival);
    this.mendMacro = new MendCycleMacro(bot, config, this.tracker);
    this.smartGap = new SmartGapAndCancelSkill(bot, config, aimer);
    this.duraCombos = new DuraTradeCombosSkill(bot, config, aimer);
    this.antiStrafe = new AntiStrafeGroundHoldSkill(bot, config, aimer);

    this.lastSnapshot = null;
    this.lastDirective = null;
  }

  isBusy() {
    return Boolean(this.smartGap.isBusy() || this.duraCombos.isBusy());
  }

  cancel(reason = 'cancelled') {
    this.smartGap.cancel(reason);
    this.duraCombos.cancel(reason);
    this.antiStrafe.reset();
  }

  recordHitDealt(isCrit = false) {
    this.tracker.recordHitDealt(isCrit);
  }

  /**
   * 20-TPS tick for Nethpot macro + tactical skills.
   * Returns `true` when an active Nethpot skill owns movement/item controls this tick.
   */
  tick(target, context = {}) {
    if (this.nethpotCfg.enabled === false || !this.bot || !this.bot.entity || !target || !target.isValid) {
      this.cancel('inactive');
      return false;
    }

    const snap = this.tracker.tick(target, context);
    const directive = this.mendMacro.evaluate(snap);
    this.lastSnapshot = snap;
    this.lastDirective = directive;

    // 1. Continue active SmartGapAndCancelSkill (eating gap, gap-cancel punish, or pot-steal)
    if (this.smartGap.isBusy()) {
      return this.smartGap.tick(target, snap);
    }

    // 2. Continue active DuraTradeCombosSkill (crit-chain, turn-disengage, or 3.0b reach-edge bait)
    if (this.duraCombos.isBusy()) {
      return this.duraCombos.tick(target, snap);
    }

    // 3. High-HP Gap Counter or Offensive Totem Guard -> equip offhand Totem
    if (directive.allowOffensiveTotem || snap.oppHighHpGapCount >= 2) {
      this.duraCombos.ensureHighHpCounterTotem(snap);
    }

    // 4. Splash Pot Interception ("Pot-Steal"): walk into low-HP opponent turning to splash
    const oppHp = typeof target.health === 'number' ? target.health : 20;
    if (snap.oppSplashTurnRecent && oppHp <= 13 && this.smartGap.startPotSteal(target)) {
      return this.smartGap.tick(target, snap);
    }

    // 5. Durability Trade Combos when opponent begins gapping
    if (!directive.ecoTradeOnly && this.duraCombos.start(target, snap)) {
      return this.duraCombos.tick(target, snap);
    }

    // 6. Macro healing directives (Gap Bait / Counter-Gap / Splash Pot)
    if ((directive.action === 'COUNTER_GAP' || directive.action === 'GAP_BAIT') && this.smartGap.startGap(target)) {
      return this.smartGap.tick(target, snap);
    }
    if (directive.action === 'SPLASH_POT' && this.survival && typeof this.survival.findHealingPotion === 'function') {
      const pot = this.survival.findHealingPotion();
      if (pot && typeof this.survival._queueSplashPotion === 'function') {
        this.survival._queueSplashPotion(pot, false, null);
        return this.survival._tickSplashPotionDownward(target, true);
      }
    }

    // 7. Anti-Strafe Ground Hold (returns false so CombatModule still handles sword swings, while stabilizing movement)
    const strafeEval = this.antiStrafe.evaluate(target);
    if (strafeEval.active) {
      this.antiStrafe.applyGroundHold(target, strafeEval);
    }

    return false;
  }
}

module.exports = {
  NethpotModule,
  NethpotStateTracker,
  MendCycleMacro,
  SmartGapAndCancelSkill,
  DuraTradeCombosSkill,
  AntiStrafeGroundHoldSkill
};
