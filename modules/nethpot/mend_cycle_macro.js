'use strict';

const { MEND_PHASES } = require('./nethpot_state');

/**
 * Skill 1: `MendCycleMacro` (`modules/nethpot/mend_cycle_macro.js`)
 * 3-Phase Nethpot Resource & Durability Macro Strategy:
 * - Phase 1 (`PRE_FIRST_MEND`):
 *   Conserves splash pots & totems; accepts minor 20–40 dura deficit;
 *   delays gapping until `lowHpGapThreshold` (~10 HP / 5 hearts) to bait opponent splash/pop;
 *   instant counter-gap when opponent turns away to splash.
 * - Phase 2 (`POST_FIRST_MEND`):
 *   After first mend with `<= 4` splash pots used & `0` totems popped -> aggressive dura recovery;
 *   forces opponent to gap first, spends splash pots & offensive offhand totems (keeping `midGamePotReserve`)
 *   when Offensive Totem Guard holds (higher saturation, low opp dura, ghost gap, or positioning blunder).
 * - Phase 3 (`FINAL_MEND`):
 *   After second mend when ahead in durability with low remaining resources -> eco-trade lock.
 */
class MendCycleMacro {
  constructor(bot, config = {}, stateTracker = null) {
    this.bot = bot;
    this.cfg = (config && config.nethpot) || {};
    this.state = stateTracker;
  }

  _updatePhase(snap) {
    if (!this.state) return MEND_PHASES.PRE_FIRST_MEND;
    const maxP1Pots = this.cfg.phase1MaxPotsUsed !== undefined ? this.cfg.phase1MaxPotsUsed : 4;
    const potReserve = this.cfg.midGamePotReserve !== undefined ? this.cfg.midGamePotReserve : 3;

    if (this.state.mendPhase === MEND_PHASES.PRE_FIRST_MEND) {
      if (snap.mendCount >= 1 && snap.splashPotsUsed <= maxP1Pots && snap.totemsPopped === 0) {
        this.state.mendPhase = MEND_PHASES.POST_FIRST_MEND;
      }
    } else if (this.state.mendPhase === MEND_PHASES.POST_FIRST_MEND) {
      const aheadInDura = snap.botDuraSum >= snap.oppEstimatedDura;
      const lowResources = snap.splashPots <= potReserve + 2 || snap.totems <= 2;
      if (snap.mendCount >= 2 && aheadInDura && lowResources) {
        this.state.mendPhase = MEND_PHASES.FINAL_MEND;
      }
    }
    return this.state.mendPhase;
  }

  /**
   * Offensive Totem Guard: returns true ONLY when committing an aggressive offhand totem trade
   * is justified by at least one concrete advantage.
   */
  canCommitOffensiveTotem(snap) {
    const potReserve = this.cfg.midGamePotReserve !== undefined ? this.cfg.midGamePotReserve : 3;
    if (snap.totems <= potReserve) return false;

    const higherSaturation = snap.botSaturation > snap.oppEstimatedSaturation;
    const lowOppDura = snap.oppEstimatedDura <= 1250;
    const ghostGap = snap.oppGhostGapRecent;
    const blunder = snap.oppBlunderRecent;
    return Boolean(higherSaturation || lowOppDura || ghostGap || blunder);
  }

  /**
   * Evaluates current Nethpot macro directive for this tick.
   */
  evaluate(snap) {
    const phase = this._updatePhase(snap);
    const hp = typeof this.bot.health === 'number' ? this.bot.health : 20;
    const lowHpGap = this.cfg.lowHpGapThreshold !== undefined ? this.cfg.lowHpGapThreshold : 10.0;
    const potReserve = this.cfg.midGamePotReserve !== undefined ? this.cfg.midGamePotReserve : 3;
    const emergencyHp = this.cfg.emergencySplashHp !== undefined ? this.cfg.emergencySplashHp : 6.5;

    // Emergency splash always fires if critically low and pots remain
    if (hp <= emergencyHp && snap.splashPots > 0) {
      return { phase, action: 'SPLASH_POT', allowOffensiveTotem: false, ecoTradeOnly: false };
    }

    if (phase === MEND_PHASES.PRE_FIRST_MEND) {
      // Instant counter-gap when opponent turns away to throw a splash pot
      if (snap.oppSplashTurnRecent && snap.gapples > 0 && hp < 19) {
        return { phase, action: 'COUNTER_GAP', allowOffensiveTotem: false, ecoTradeOnly: false };
      }
      // Low-HP Gap Bait (~5 hearts / 10 HP): delay gapping & conserve splash pots
      if (hp <= lowHpGap && snap.gapples > 0) {
        return { phase, action: 'GAP_BAIT', allowOffensiveTotem: false, ecoTradeOnly: false };
      }
      // Conserve splash pots in Phase 1 (only splash at <= 8.5 HP if out of gapples or hard-rushed)
      if (hp <= 8.5 && snap.splashPots > potReserve) {
        return { phase, action: 'SPLASH_POT', allowOffensiveTotem: false, ecoTradeOnly: false };
      }
      return { phase, action: 'PRESSURE', allowOffensiveTotem: false, ecoTradeOnly: false };
    }

    if (phase === MEND_PHASES.POST_FIRST_MEND) {
      const allowOffensiveTotem = this.canCommitOffensiveTotem(snap);
      // Force opponent to gap first; once they gap, spend splash pots (above reserve) + aggro to reclaim dura lead
      if (snap.oppGapping && hp <= 14.5 && snap.splashPots > potReserve) {
        return { phase, action: 'SPLASH_POT', allowOffensiveTotem, ecoTradeOnly: false };
      }
      if (hp <= 11.5 && snap.splashPots > potReserve) {
        return { phase, action: 'SPLASH_POT', allowOffensiveTotem, ecoTradeOnly: false };
      }
      if (hp <= lowHpGap && snap.gapples > 0) {
        return { phase, action: 'GAP_BAIT', allowOffensiveTotem, ecoTradeOnly: false };
      }
      return { phase, action: 'PRESSURE', allowOffensiveTotem, ecoTradeOnly: false };
    }

    // PHASE_3_FINAL_MEND: Eco-Trade Lock (protect durability lead with low-risk equal trades)
    if (hp <= 12.0 && snap.gapples > 0) {
      return { phase, action: 'GAP_BAIT', allowOffensiveTotem: false, ecoTradeOnly: true };
    }
    if (hp <= 9.0 && snap.splashPots > 0) {
      return { phase, action: 'SPLASH_POT', allowOffensiveTotem: false, ecoTradeOnly: true };
    }
    return { phase, action: 'ECO_HOLD', allowOffensiveTotem: false, ecoTradeOnly: true };
  }
}

module.exports = { MendCycleMacro };
