'use strict';

const { DEG_TO_RAD } = require('../aim');
const { getEnchantmentLevel } = require('../enchant_utils');
const { selectMaceForFall } = require('../mace_elytra');
const { DEFAULT_REACH, AERIAL_MODES } = require('./constants');

/**
 * Dedicated HT1 Spear Lunge -> Swap -> Dive Mace Skill (`modules/aerial/spear_lunge_dive.js`):
 *
 * 1. LUNGE_LAUNCH    — Equips Lunge-enchanted Spear, pitches upward-forward (+26°..+38° based on range)
 *                      with server-synced aim + sprint-jump, and fires Lunge impulse directly over the
 *                      opponent's predicted XZ (works even WITHOUT Wind Charges!).
 * 2. SWAP_GLIDE_DIVE — On tick 1 of ascent, pre-equips Attribute-Swap Sword (625ms full charge) or
 *                      4-Block Density/Breach Mace, steers 360° onto predicted hitbox, counters Shields
 *                      via Stun-Slam/Backstab, chains Pearl Catch/Elytra if opponent flees, and delivers
 *                      a full-charge Attribute-Swap Mace Smash on impact!
 * 3. Wind Burst Chain / Spear Finisher — Chains straight into `POST_SMASH_CHAIN` after smash!
 */
const spearLungeDiveMethods = {
  _findLungeSpear() {
    const spear = this._findSpear();
    if (!spear || !spear.item) return null;
    const lungeLvl = getEnchantmentLevel(spear.item, 'lunge');
    if (lungeLvl < 1) return null;
    return { ...spear, lungeLevel: lungeLvl };
  },

  _canStartSpearLungeDive(target) {
    if (this.aerialCfg.spearLungeDiveEnabled === false) return false;
    if (this.postTeleportWaitTicks > 0) return false;
    if (!target || !target.isValid || !target.position) return false;

    const minHp = this.aerialCfg.spearLungeMinHealth !== undefined ? this.aerialCfg.spearLungeMinHealth : 9;
    if (typeof this.bot.health === 'number' && this.bot.health < minHp) return false;
    // MC 1.21.11+ Lunge enchantment requires hunger > 6
    if (typeof this.bot.food === 'number' && this.bot.food <= 6) return false;

    const cooldownMs = this.aerialCfg.spearLungeDiveCooldownMs !== undefined
      ? this.aerialCfg.spearLungeDiveCooldownMs
      : 1400;
    if ((Date.now() - (this.lastSpearLungeDiveTime || 0)) < cooldownMs) return false;

    const { onGround, inWater, inLava, inCobweb } = this._getEnvironmentFlags();
    if (!onGround || inWater || inLava || inCobweb) return false;

    const minRange = this.aerialCfg.spearLungeMinRange !== undefined ? this.aerialCfg.spearLungeMinRange : 3.0;
    const maxRange = this.aerialCfg.spearLungeMaxRange !== undefined ? this.aerialCfg.spearLungeMaxRange : 11.5;
    const dist = this.bot.entity.position.distanceTo(target.position);
    if (dist < minRange || dist > maxRange) return false;

    if (!this._findLungeSpear() || !this._findMace(true)) return false;
    if (!this._hasClearSkyAbove(5)) return false;

    return true;
  },

  _enterSpearLungeDive() {
    this.mode = AERIAL_MODES.SPEAR_LUNGE_DIVE;
    this.stage = 'LUNGE_LAUNCH';
    this.stageTicks = 0;
    this.spearLaunchTicks = 0;
    this.windBurstBounceTicks = 0;
    this._lungeTriggered = false;
  },

  _tickSpearLungeDive(target) {
    this.stageTicks++;

    if (this.stage === 'SWORD_RESTORE') {
      return this._tickSwordRestore();
    }

    if (!target || !target.isValid || !target.position) {
      if (this._shouldTriggerClutch(null, true)) {
        this._enterClutch();
        return this._tickClutch();
      }
      this.cancel();
      return false;
    }

    const pos = this.bot.entity.position;
    const velY = this.bot.entity.velocity ? this.bot.entity.velocity.y : 0;
    const { onGround, inWater, inLava, inCobweb } = this._getEnvironmentFlags();
    if (inWater || inLava || inCobweb) {
      this.cancel();
      return false;
    }

    const reach = this.combatCfg.reach || DEFAULT_REACH;
    const spearReach = this.combatCfg.spearReach || 4.2;
    const reachDist = this._getReachDistance(target);

    // -----------------------------------------------------------------------
    // Stage 1: LUNGE_LAUNCH — Upward-forward Lunge Spear sky-launch onto enemy XZ
    // -----------------------------------------------------------------------
    if (this.stage === 'LUNGE_LAUNCH') {
      if (this.stageTicks > 12) {
        this.cancel();
        return false;
      }

      const lungeSpear = this._findLungeSpear();
      if (!lungeSpear) {
        this.cancel();
        return false;
      }

      const predPos = this._getPredictedPosition(target, 4);
      const dx = predPos.x - pos.x;
      const dz = predPos.z - pos.z;
      const horizDist = Math.hypot(dx, dz);
      const yawToPred = Math.atan2(-dx, -dz);

      // Pitch scales with distance & Lunge level to arc cleanly over the opponent's head for a >=4b Density drop!
      const basePitchDeg = horizDist <= 5.5 ? 38 : (horizDist <= 8.5 ? 32 : 26);
      const pitchRad = basePitchDeg * DEG_TO_RAD;

      const eq = this._equipHand(lungeSpear);
      const aimStatus = this.aimer.stepTowardsAngles(yawToPred, pitchRad, {
        speedMultiplier: 2.8,
        toleranceRad: 0.14,
        force: true,
        requireServerSync: true,
        syncThresholdRad: 0.18
      });

      if (typeof this.bot.setControlState === 'function') {
        this.bot.setControlState('forward', true);
        this.bot.setControlState('back', false);
        this.bot.setControlState('sprint', true);
        this.bot.setControlState('jump', onGround);
      }

      if (eq.ready && !eq.swapped && aimStatus.aligned) {
        // Trigger MC 1.21.11+ Spear Lunge jab (attack if in spear reach, else swingArm right)
        if (reachDist <= spearReach + 0.15 && typeof this.bot.attack === 'function') {
          this.bot.attack(target);
        } else if (typeof this.bot.swingArm === 'function') {
          this.bot.swingArm('right');
        }
        this._lungeTriggered = true;
        this.lastSpearLungeDiveTime = Date.now();
        this.stage = 'SWAP_GLIDE_DIVE';
        this.stageTicks = 0;
        this.spearLaunchTicks = 0;
        return true;
      }
      return true;
    }

    // -----------------------------------------------------------------------
    // Stage 2: SWAP_GLIDE_DIVE — Pre-equip Attribute Swap / Mace on ascent, 360° air-steer, & Dive Smash!
    // -----------------------------------------------------------------------
    if (this.stage === 'SWAP_GLIDE_DIVE') {
      this.spearLaunchTicks++;

      if (this.spearLaunchTicks === 1 && typeof this.bot.setControlState === 'function') {
        this.bot.setControlState('jump', false);
      }

      if ((onGround || inWater) && this.spearLaunchTicks > 4) {
        this.windBurstChainCount = 0;
        this.stage = 'SWORD_RESTORE';
        return this._tickSwordRestore();
      }
      if (this.spearLaunchTicks > 75) {
        this.windBurstChainCount = 0;
        this.stage = 'SWORD_RESTORE';
        return this._tickSwordRestore();
      }

      // Full 360° velocity-compensated air-steering directly onto opponent's predicted hitbox
      const { aimStatus, horizDist } = this._steerAirborneToward(target, 2);

      // Dynamic Pearl Catch if opponent dodged/pearled far away mid-dive
      const pearlPlan = this._evaluatePearlCatchTrigger(target);
      if (pearlPlan) {
        this._enterPearlCatch(pearlPlan);
        return this._tickPearlCatch(target);
      }

      // Dynamic Elytra Dive transition if high above & opponent escaped horizontally
      const heightAboveTarget = pos.y - target.position.y;
      if (
        !onGround &&
        velY < -0.06 &&
        heightAboveTarget >= 4.0 &&
        horizDist >= 5.8 &&
        this._hasElytraAvailable() &&
        this._hasChestplateAvailable()
      ) {
        this._enterElytraDive();
        return this._tickElytraDive(target);
      }

      const minFall = this.aerialCfg.stunSlamMinFallDistance !== undefined
        ? this.aerialCfg.stunSlamMinFallDistance
        : 1.6;
      const effectiveFall = Math.max(this.fallDistance || 0, Math.max(0, heightAboveTarget));
      const minDensityFall = this.aerialCfg.densityMinFallDistance !== undefined
        ? this.aerialCfg.densityMinFallDistance
        : 4.0;
      const rule = this.weaponEnchantments
        ? selectMaceForFall(effectiveFall, this.weaponEnchantments, { densityMinFallDistance: minDensityFall })
        : null;
      const maceSel = (rule && rule.item)
        ? this._makeSelection(rule.item)
        : (effectiveFall >= minDensityFall ? this._findDensityMace() : this._findMace(true));

      if (velY < -0.05) {
        // Shield counter: Stun-Slam (Axe -> Mace) or Backstab if opponent raises shield!
        if (reachDist <= 4.2 && this._tryEnterStunSlam(target, minFall)) {
          return this._tickStunSlam(target);
        }

        if (maceSel) {
          const prep = this._prepareMaceWeapon(maceSel);
          if (
            prep.ready &&
            !prep.swapped &&
            this.fallDistance >= minFall &&
            reachDist <= reach + 0.3 &&
            (aimStatus.aligned || aimStatus.yawErrorDeg < 35) &&
            this._isMaceChargeReady(target)
          ) {
            this._executeMaceSmash(target, maceSel);
            this.lastSpearLungeDiveTime = Date.now();
            this.windBurstChainCount++;
            this.mode = AERIAL_MODES.SPEAR_MACE;
            this.stage = 'POST_SMASH_CHAIN';
            this.stageTicks = 0;
            this.windBurstBounceTicks = 0;
            return true;
          }
        }

        if (this._shouldTriggerClutch(target, true)) {
          this._enterClutch();
          return this._tickClutch();
        }
      } else if (
        maceSel &&
        this.spearLaunchTicks >= 1 &&
        !this.swappedThisTick &&
        this.aerialCfg.macePreEquipOnAscent !== false
      ) {
        // Pre-equip Sword (for 625ms Attribute Swap) or Mace on tick 1 of Lunge ascent for 100% charge at impact!
        this._prepareMaceWeapon(maceSel);
      }

      return true;
    }

    return false;
  }
};

module.exports = { spearLungeDiveMethods };
