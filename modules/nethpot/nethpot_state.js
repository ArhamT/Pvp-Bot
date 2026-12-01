'use strict';

const { getItemDurabilityInfo } = require('../enchant_utils');
const { getInventoryItems } = require('../inventory_utils');

const ARMOR_SLOT_INDICES = [5, 6, 7, 8];
const MEND_PHASES = Object.freeze({
  PRE_FIRST_MEND: 'PHASE_1_PRE_MEND',
  POST_FIRST_MEND: 'PHASE_2_POST_FIRST_MEND',
  FINAL_MEND: 'PHASE_3_FINAL_MEND'
});

/**
 * Centralized Nethpot State Tracker (`modules/nethpot/nethpot_state.js`):
 * Monitors:
 * - Bot & opponent armor durability estimates + durability deficit/lead
 * - Bot splash healing potion counts, totem counts, golden apple counts
 * - Bot & opponent saturation estimates, estimated round-trip ping
 * - Opponent gapping, splash-turn, ghost-gap, and totem-pop events
 * - Active 3-phase Mend Cycle (`PRE_FIRST_MEND`, `POST_FIRST_MEND`, `FINAL_MEND`)
 */
class NethpotStateTracker {
  constructor(bot, config = {}, survival = null) {
    this.bot = bot;
    this.config = config || {};
    this.nethpotCfg = (config && config.nethpot) || {};
    this.survival = survival;

    this.mendPhase = MEND_PHASES.PRE_FIRST_MEND;
    this.mendCount = 0;
    this.wasXpMending = false;

    this.initialSplashPots = null;
    this.initialTotems = null;
    this.splashPotsUsed = 0;
    this.totemsPopped = 0;
    this.lastSplashCount = null;
    this.lastTotemCount = null;

    this.initialBotDuraSum = null;
    this.botDuraSum = 0;
    this.botLowestArmorRatio = 1.0;
    this.botDuraDeficit = 0;

    // Opponent tracking
    this.targetId = null;
    this.oppEstimatedDura = 1900; // ~full Netherite Prot IV armor durability pool
    this.oppInitialDura = 1900;
    this.oppGapping = false;
    this.oppGapStartedAt = 0;
    this.oppGapCount = 0;
    this.oppHighHpGapCount = 0;
    this.oppGhostGapDetectedAt = 0;
    this.oppSplashTurnDetectedAt = 0;
    this.oppTotemsPopped = 0;
    this.oppEstimatedSaturation = 12;
    this.oppLastPos = null;
    this.oppLastYaw = null;
    this.oppPositionBlunderAt = 0;

    this.pingMs = 40;
    this.lastUpdateAt = 0;
  }

  resetForNewTarget(target = null) {
    this.targetId = target && target.id !== undefined ? target.id : null;
    this.oppEstimatedDura = 1900;
    this.oppInitialDura = 1900;
    this.oppGapping = false;
    this.oppGapStartedAt = 0;
    this.oppGapCount = 0;
    this.oppHighHpGapCount = 0;
    this.oppGhostGapDetectedAt = 0;
    this.oppSplashTurnDetectedAt = 0;
    this.oppTotemsPopped = 0;
    this.oppEstimatedSaturation = 12;
    this.oppLastPos = target && target.position ? target.position.clone() : null;
    this.oppLastYaw = target && typeof target.yaw === 'number' ? target.yaw : null;
    this.oppPositionBlunderAt = 0;
  }

  _countResources() {
    const items = getInventoryItems(this.bot);
    let splashPots = 0;
    let totems = 0;
    let gapples = 0;

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it || !it.name) continue;
      if (it.name === 'totem_of_undying') {
        totems += it.count || 1;
      } else if (it.name === 'golden_apple' || it.name === 'enchanted_golden_apple') {
        gapples += it.count || 1;
      } else if (it.name === 'splash_potion') {
        if (this.survival && typeof this.survival._classifyPotion === 'function') {
          const cls = this.survival._classifyPotion(it);
          if (cls === 'heal2' || cls === 'heal1' || cls === 'unknown_splash') {
            splashPots += it.count || 1;
          }
        } else {
          splashPots += it.count || 1;
        }
      }
    }
    return { splashPots, totems, gapples };
  }

  _computeBotArmorDurability() {
    if (!this.bot || !this.bot.inventory || !Array.isArray(this.bot.inventory.slots)) {
      return { sum: 0, lowestRatio: 1.0, maxSum: 0 };
    }
    let sum = 0;
    let maxSum = 0;
    let lowestRatio = 1.0;

    for (let i = 0; i < ARMOR_SLOT_INDICES.length; i++) {
      const item = this.bot.inventory.slots[ARMOR_SLOT_INDICES[i]];
      if (!item) continue;
      const reg = this.bot.registry && this.bot.registry.itemsByName && this.bot.registry.itemsByName[item.name];
      const fallbackMax = (reg && typeof reg.maxDurability === 'number') ? reg.maxDurability : 500;
      const info = getItemDurabilityInfo(item, fallbackMax);
      if (info && info.valid) {
        sum += info.remaining;
        maxSum += info.max;
        if (info.ratio < lowestRatio) lowestRatio = info.ratio;
      }
    }
    return { sum, lowestRatio, maxSum };
  }

  _updatePingEstimate() {
    if (this.bot && this.bot.player && typeof this.bot.player.ping === 'number' && this.bot.player.ping > 0) {
      this.pingMs = this.pingMs * 0.7 + this.bot.player.ping * 0.3;
    } else if (this.bot && this.bot._client && typeof this.bot._client.latency === 'number') {
      this.pingMs = this.pingMs * 0.7 + this.bot._client.latency * 0.3;
    }
  }

  /**
   * Call when the bot lands a melee/crit hit on the opponent to update opponent armor durability estimate.
   */
  recordHitDealt(isCrit = false) {
    const duraLoss = isCrit ? 6.5 : 4.0;
    this.oppEstimatedDura = Math.max(0, this.oppEstimatedDura - duraLoss);
  }

  recordOpponentTotemPop() {
    this.oppTotemsPopped++;
  }

  _inspectOpponentBehavior(target, now) {
    if (!target || !target.isValid || !target.position || !this.bot || !this.bot.entity) return;
    if (this.targetId !== target.id) {
      this.resetForNewTarget(target);
    }

    const pos = this.bot.entity.position;
    const eq = Array.isArray(target.equipment) ? target.equipment : [];
    const mainHand = eq[0] || target.heldItem || null;
    const offHand = eq[1] || null;
    const holdingGapple = Boolean(
      (mainHand && (mainHand.name === 'golden_apple' || mainHand.name === 'enchanted_golden_apple')) ||
      (offHand && (offHand.name === 'golden_apple' || offHand.name === 'enchanted_golden_apple'))
    );
    const holdingSplash = Boolean(
      (mainHand && mainHand.name === 'splash_potion') ||
      (offHand && offHand.name === 'splash_potion')
    );

    const metaFlags = target.metadata ? Number(target.metadata[0] || 0) : 0;
    const isUsingItem = Boolean((target.metadata && (Number(target.metadata[8] || 0) & 0x01)) || (metaFlags & 0x10));
    const moveSpeed = this.oppLastPos
      ? Math.hypot(target.position.x - this.oppLastPos.x, target.position.z - this.oppLastPos.z)
      : 0;

    // Detect opponent gapping (holding gapple + using item or slowed down < 0.14 b/tick)
    const nowGapping = holdingGapple && (isUsingItem || moveSpeed < 0.14);
    if (nowGapping && !this.oppGapping) {
      this.oppGapping = true;
      this.oppGapStartedAt = now;
      this.oppGapCount++;
      const oppHp = typeof target.health === 'number' ? target.health : 20;
      if (oppHp >= 14) {
        this.oppHighHpGapCount++;
      }
    } else if (!nowGapping && this.oppGapping) {
      const gapElapsed = now - this.oppGapStartedAt;
      if (gapElapsed < 1450) {
        // Interrupted / ghost gap!
        this.oppGhostGapDetectedAt = now;
      } else {
        // Completed gap -> opponent gains saturation
        this.oppEstimatedSaturation = Math.min(20, this.oppEstimatedSaturation + 9.6);
      }
      this.oppGapping = false;
    }

    // Detect opponent turning away to splash a healing pot
    const dxToBot = pos.x - target.position.x;
    const dzToBot = pos.z - target.position.z;
    const yawToBot = Math.atan2(-dxToBot, -dzToBot);
    const oppYaw = typeof target.yaw === 'number' ? target.yaw : yawToBot;
    let yawDiff = Math.abs(oppYaw - yawToBot) % (Math.PI * 2);
    if (yawDiff > Math.PI) yawDiff = Math.PI * 2 - yawDiff;

    const turnedAway = yawDiff > (Math.PI * 0.55);
    if (turnedAway && (holdingSplash || (moveSpeed > 0.18 && yawDiff > Math.PI * 0.68))) {
      this.oppSplashTurnDetectedAt = now;
    }

    // Detect opponent positioning blunder (turned back at close range < 4.5b)
    const dist = pos.distanceTo(target.position);
    if (turnedAway && dist <= 4.5) {
      this.oppPositionBlunderAt = now;
    }

    this.oppLastPos = target.position.clone();
    this.oppLastYaw = oppYaw;
  }

  /**
   * 20-TPS state update. Returns a snapshot of current Nethpot macro & tactical metrics.
   */
  tick(target, context = {}) {
    const now = Date.now();
    this.lastUpdateAt = now;
    this._updatePingEstimate();

    const res = this._countResources();
    if (this.initialSplashPots === null) this.initialSplashPots = res.splashPots;
    if (this.initialTotems === null) this.initialTotems = res.totems;

    if (this.lastSplashCount !== null && res.splashPots < this.lastSplashCount) {
      this.splashPotsUsed += (this.lastSplashCount - res.splashPots);
    }
    if (this.lastTotemCount !== null && res.totems < this.lastTotemCount) {
      this.totemsPopped += (this.lastTotemCount - res.totems);
    }
    this.lastSplashCount = res.splashPots;
    this.lastTotemCount = res.totems;

    const armor = this._computeBotArmorDurability();
    if (this.initialBotDuraSum === null && armor.sum > 0) {
      this.initialBotDuraSum = armor.sum;
    }
    this.botDuraSum = armor.sum;
    this.botLowestArmorRatio = armor.lowestRatio;
    this.botDuraDeficit = this.initialBotDuraSum !== null ? Math.max(0, this.initialBotDuraSum - armor.sum) : 0;

    // Track mend completions
    const isXpMending = Boolean(this.survival && this.survival.isXpMending);
    if (this.wasXpMending && !isXpMending) {
      this.mendCount++;
    }
    this.wasXpMending = isXpMending;

    this._inspectOpponentBehavior(target, now);

    return {
      now,
      mendPhase: this.mendPhase,
      mendCount: this.mendCount,
      splashPots: res.splashPots,
      totems: res.totems,
      gapples: res.gapples,
      splashPotsUsed: this.splashPotsUsed,
      totemsPopped: this.totemsPopped,
      botDuraSum: this.botDuraSum,
      botDuraDeficit: this.botDuraDeficit,
      botLowestArmorRatio: this.botLowestArmorRatio,
      botSaturation: typeof this.bot.saturation === 'number' ? this.bot.saturation : 10,
      pingMs: this.pingMs,
      oppGapping: this.oppGapping,
      oppHighHpGapCount: this.oppHighHpGapCount,
      oppEstimatedDura: this.oppEstimatedDura,
      oppEstimatedSaturation: this.oppEstimatedSaturation,
      oppSplashTurnRecent: (now - this.oppSplashTurnDetectedAt) <= 1200,
      oppGhostGapRecent: (now - this.oppGhostGapDetectedAt) <= 2200,
      oppBlunderRecent: (now - this.oppPositionBlunderAt) <= 1500
    };
  }
}

module.exports = {
  NethpotStateTracker,
  MEND_PHASES
};
