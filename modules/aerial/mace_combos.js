'use strict';

const { DEG_TO_RAD } = require('../aim');
const { evaluateShieldCounter } = require('../mace_elytra');
const { DEFAULT_REACH, AERIAL_MODES } = require('./constants');

const maceComboMethods = {
  /**
   * Shared 3-Branch Shield Countering handoff helper (used across Mace, Spear-Mace, Elytra-Mace, & Pearl Catch).
   * Returns true if it transitioned into STUN_SLAM (AXE_BREAK).
   */
  _tryEnterStunSlam(target, minFall = 1.8) {
    if (this.aerialCfg.stunSlamEnabled === false) return false;
    const { onGround } = this._getEnvironmentFlags();
    const counter = evaluateShieldCounter(this.bot, this.targetState, {
      hasAxe: Boolean(this._findAxe()),
      hasMace: Boolean(this._findMace(true)),
      isAirborne: !onGround,
      isGliding: Boolean(this.bot.entity && this.bot.entity.elytraFlying)
    });
    if (this.fallDistance >= minFall && counter.strategy === 'STUN_SLAM') {
      this.mode = AERIAL_MODES.STUN_SLAM;
      this.stage = 'AXE_BREAK';
      this.stageTicks = 0;
      return true;
    }
    return false;
  },

  _canStartOpportunisticMaceSmash(target) {
    if (!target || !target.isValid || !this.bot.entity) return false;
    const { onGround, inWater, inLava } = this._getEnvironmentFlags();
    if (onGround || inWater || inLava) return false;
    const velY = this.bot.entity.velocity ? this.bot.entity.velocity.y : 0;
    const minFall = this.aerialCfg.stunSlamMinFallDistance !== undefined
      ? this.aerialCfg.stunSlamMinFallDistance
      : 1.8;
    const heightAboveTarget = this.bot.entity.position.y - target.position.y;
    if (velY >= -0.05) return false;
    if (this.fallDistance < minFall && heightAboveTarget < 3.2) return false;
    if (!this._findMace(true, target)) return false;
    return this.bot.entity.position.distanceTo(target.position) <= 7.5;
  },

  _canStartMaceLaunch(target) {
    if (this.aerialCfg.maceLaunchEnabled === false) return false;
    if (!target || !target.isValid || !this.bot.entity) return false;
    const { onGround, inWater, inLava } = this._getEnvironmentFlags();
    if (!onGround || inWater || inLava) return false;

    const now = Date.now();
    const cooldown = this.aerialCfg.maceLaunchCooldownMs !== undefined ? this.aerialCfg.maceLaunchCooldownMs : 650;
    if ((now - this.lastMaceLaunchTime) < cooldown) return false;

    const pos = this.bot.entity.position;
    const dx = target.position.x - pos.x;
    const dz = target.position.z - pos.z;
    const horizDist = Math.hypot(dx, dz);
    const enemyAbove = target.position.y - pos.y;
    const dist = pos.distanceTo(target.position);
    if (dist < 1.6 || dist > 14.5) return false;

    // HT1 Anti-Underneath Guard: NEVER Wind-Charge straight up underneath a higher airborne opponent!
    // (That hands them a free Density Mace one-shot. Let Anti-Air Wind Charge / lateral evade make them whiff first!)
    if (enemyAbove >= 1.6 && horizDist < 5.5) return false;

    if (!this._findMace(true) || !this._findItemByName('wind_charge')) return false;
    if (!this._hasClearSkyAbove(4)) return false;

    return true;
  },

  /**
   * High-tier Mace Launch + 3D Air Steering + Wind Burst Chaining + Pearl Catching:
   * 1. JUMP_INIT: Face target, sprint-jump off ground first while equipping wind_charge & pitching down.
   * 2. WIND_CHARGE_LAUNCH: Fire angled wind_charge 1–2 ticks AFTER leaving ground (full 7–10b launch up + toward enemy!).
   * 3. AIRBORNE_DESCENT: 3D air-steer onto predicted target, check Pearl Catch if enemy dodges/pearls,
   *    Stun Slam if shielded, or pre-equip Wind Burst/Breach/Density Mace and SMASH!
   * 4. WIND_BURST_BOUNCE: Detects upward Wind Burst bounce (`velY > 0.35`) after smash and immediately chains!
   */
  _tickMaceLaunch(target) {
    this.stageTicks++;
    if (this.stage === 'SWORD_RESTORE') {
      return this._tickSwordRestore();
    }

    if (!target || !target.isValid) {
      if (this._shouldTriggerClutch(null, true)) {
        this._enterClutch();
        return this._tickClutch();
      }
      this.cancel();
      return false;
    }

    const { onGround, inWater } = this._getEnvironmentFlags();
    const reach = this.combatCfg.reach || DEFAULT_REACH;
    const reachDist = this._getReachDistance(target);
    const velY = this.bot.entity.velocity ? this.bot.entity.velocity.y : 0;
    const pos = this.bot.entity.position;
    const predPos = this._getPredictedPosition(target, 3);
    const dx = predPos.x - pos.x;
    const dz = predPos.z - pos.z;
    const horizDist = Math.sqrt(dx * dx + dz * dz);
    const yawToTarget = Math.atan2(-dx, -dz);

    // Compute angled downward pitch so Wind Charge propels us UP AND OVER the opponent (never under them!):
    // Close (<3.4b): back-step diagonal + -83° vertical launch; Mid (3.4-7.5b): -77° forward-up; Far (>7.5b): -71°
    const tooCloseToUnder = horizDist < 3.4;
    const launchPitchDeg = tooCloseToUnder ? -83 : (horizDist < 7.5 ? -77 : -71);
    const launchPitchRad = launchPitchDeg * DEG_TO_RAD;

    // Stage 1: Fast 1-tick Flank/Sprint-Jump + Wind Charge Pre-Equip (fires right at jump apex for max 9-11b height!)
    if (this.stage === 'JUMP_INIT') {
      this.maceJumpTicks++;
      const windSel = this._findItemByName('wind_charge');
      if (!windSel || this.maceJumpTicks > 8) {
        this.cancel();
        return false;
      }

      // Abort launch if enemy already launched higher above us at close range -> switch to Anti-Air Counter!
      if ((target.position.y - pos.y) >= 1.8 && horizDist < 5.2) {
        this.cancel();
        return false;
      }

      const eq = this._equipHand(windSel);
      const aimStatus = this.aimer.stepTowardsAngles(yawToTarget, launchPitchRad, {
        speedMultiplier: 3.0,
        toleranceRad: 0.22,
        force: true
      });

      if (typeof this.bot.setControlState === 'function') {
        this.bot.setControlState('forward', !tooCloseToUnder);
        this.bot.setControlState('back', tooCloseToUnder);
        this.bot.setControlState('left', tooCloseToUnder && (this.stageTicks % 2 === 0));
        this.bot.setControlState('right', tooCloseToUnder && (this.stageTicks % 2 !== 0));
        this.bot.setControlState('sprint', !tooCloseToUnder);
        this.bot.setControlState('jump', onGround);
      }

      // If already airborne, settled, and pitched down -> fire immediately on peak takeoff velocity (0 extra delay!)
      if (eq.ready && !eq.swapped && !onGround && aimStatus.aligned && aimStatus.pitchErrorDeg <= 18) {
        if (typeof this.bot.setControlState === 'function') {
          this.bot.setControlState('jump', false);
        }
        if (typeof this.bot.activateItem === 'function') {
          this.bot.activateItem(false);
        }
        this.lastMaceLaunchTime = Date.now();
        this.stage = 'AIRBORNE_DESCENT';
        this.stageTicks = 0;
        this.spearLaunchTicks = 0;
        return true;
      }

      // Otherwise transition to WIND_CHARGE_LAUNCH as soon as equip settles or jump starts
      if (eq.ready && !eq.swapped && (!onGround || this.maceJumpTicks >= 1)) {
        this.stage = 'WIND_CHARGE_LAUNCH';
        this.stageTicks = 0;
      }
      return true;
    }

    // Stage 2: Fire server-synced angled Wind Charge right after jump (no aim-stall drift!)
    if (this.stage === 'WIND_CHARGE_LAUNCH') {
      if (this.stageTicks > 7) {
        this.cancel();
        return false;
      }
      const windSel = this._findItemByName('wind_charge');
      if (!windSel) {
        this.cancel();
        return false;
      }

      const eq = this._equipHand(windSel);
      const aimStatus = this.aimer.stepTowardsAngles(yawToTarget, launchPitchRad, {
        speedMultiplier: 3.0,
        toleranceRad: 0.22,
        force: true,
        requireServerSync: true,
        syncThresholdRad: 0.28
      });

      if (typeof this.bot.setControlState === 'function') {
        this.bot.setControlState('jump', false);
        this.bot.setControlState('forward', !tooCloseToUnder);
        this.bot.setControlState('back', tooCloseToUnder);
      }

      if (eq.ready && !eq.swapped && aimStatus.aligned && aimStatus.pitchErrorDeg <= 18) {
        if (typeof this.bot.activateItem === 'function') {
          this.bot.activateItem(false);
        }
        this.lastMaceLaunchTime = Date.now();
        this.stage = 'AIRBORNE_DESCENT';
        this.stageTicks = 0;
        this.spearLaunchTicks = 0;
        return true;
      }
      return true;
    }

    // Stage 3: Post-Smash Wind Burst Bounce Detection -> Chains straight into next aerial smash / Pearl Catch!
    if (this.stage === 'WIND_BURST_BOUNCE') {
      this.windBurstBounceTicks++;
      this._steerAirborneToward(target, 2);

      // Check immediately if opponent dodged/pearled during our Wind Burst bounce -> Pearl Catch!
      const pearlPlan = this._evaluatePearlCatchTrigger(target);
      if (pearlPlan) {
        this._enterPearlCatch(pearlPlan);
        return this._tickPearlCatch(target);
      }

      // Detected Wind Burst I/II/III sky-bounce (upward velocity spike) -> chain next descent immediately!
      if (!onGround && velY > 0.28 && this.aerialCfg.windBurstChainEnabled !== false) {
        this.fallDistance = 0;
        this.stage = 'AIRBORNE_DESCENT';
        this.stageTicks = 0;
        this.spearLaunchTicks = 1;
        return true;
      }

      if (onGround || inWater || this.windBurstBounceTicks >= 5) {
        this.windBurstChainCount = 0;
        this.stage = 'SWORD_RESTORE';
        return this._tickSwordRestore();
      }
      return true;
    }

    // Stage 4: Airborne Ascent + Descent (3D Air-Steering, Pearl Catching, Stun Slam, Wind Burst Smash)
    if (this.stage === 'AIRBORNE_DESCENT') {
      this.spearLaunchTicks++;
      if (this.spearLaunchTicks === 1 && typeof this.bot.setControlState === 'function') {
        this.bot.setControlState('jump', false);
      }

      if ((onGround || inWater) && this.spearLaunchTicks > 2) {
        this.windBurstChainCount = 0;
        this.stage = 'SWORD_RESTORE';
        return this._tickSwordRestore();
      }
      // Fast exit if Wind Charge launch fizzled without gaining meaningful height
      if (this.spearLaunchTicks >= 5 && velY < 0.05 && this.fallDistance < 1.3 && this._getHeightAboveGround(4) < 1.8) {
        this.windBurstChainCount = 0;
        this.stage = 'SWORD_RESTORE';
        return this._tickSwordRestore();
      }
      if (this.spearLaunchTicks > 85) {
        this.windBurstChainCount = 0;
        this.stage = 'SWORD_RESTORE';
        return this._tickSwordRestore();
      }

      // Full 3D air-steering directly onto target's predicted hitbox
      const { aimStatus } = this._steerAirborneToward(target, 2);

      // Wind Burst Pearl Catch check if enemy ran/dodged out from under us OR threw an escape pearl!
      const pearlPlan = this._evaluatePearlCatchTrigger(target);
      if (pearlPlan) {
        this._enterPearlCatch(pearlPlan);
        return this._tickPearlCatch(target);
      }

      const minFall = this.aerialCfg.stunSlamMinFallDistance !== undefined
        ? this.aerialCfg.stunSlamMinFallDistance
        : 1.8;
      const preferWb = this.aerialCfg.windBurstChainEnabled !== false;
      // Pass `target` so effective fall height (peakY - targetY) selects Density Mace even from 4-block height!
      const maceSel = this._findMace(preferWb, target);

      if (velY < -0.05) {
        if (this._tryEnterStunSlam(target, minFall)) {
          return this._tickStunSlam(target);
        }

        // Branch B: Density (>=3.5-4b height) / Breach (<3.5b) Mace Smash with HT1 Late-Smash maximizer!
        if (maceSel) {
          const prep = this._prepareMaceWeapon(maceSel);
          const heightAboveTarget = pos.y - target.position.y;
          const heightAboveGround = this._getHeightAboveGround(8);
          // HT1 Late-Smash: when using Density Mace from >= 3.5b height, hold smash 1-3 ticks if still high
          // above target's head so we gain maximum fallDistance (+2-3 extra blocks of Density V damage!)
          const waitForMaxDensity = Boolean(
            maceSel.isDensity &&
            heightAboveTarget > 2.35 &&
            heightAboveGround > 2.35 &&
            reachDist > 2.35 &&
            horizDist < 2.2
          );
          if (
            !waitForMaxDensity &&
            prep.ready &&
            !prep.swapped &&
            this.fallDistance >= minFall &&
            reachDist <= reach + 0.20 &&
            (aimStatus.aligned || aimStatus.yawErrorDeg < 35) &&
            this._isMaceChargeReady(target)
          ) {
            this._executeMaceSmash(target, maceSel);
            this.windBurstChainCount++;
            this.stage = maceSel.isWindBurst ? 'WIND_BURST_BOUNCE' : 'SWORD_RESTORE';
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
        // Pre-equip Sword (for 625ms Attribute Swap) or Mace IMMEDIATELY on ascent so it is 100% charged at impact!
        this._prepareMaceWeapon(maceSel);
      }

      return true;
    }

    return false;
  },

  _canStartStunSlam(target) {
    if (this.aerialCfg.stunSlamEnabled === false) return false;
    if (!target || !target.isValid) return false;

    const { onGround, inWater, inLava } = this._getEnvironmentFlags();
    if (onGround || inWater || inLava) return false;

    const minFall = this.aerialCfg.stunSlamMinFallDistance !== undefined
      ? this.aerialCfg.stunSlamMinFallDistance
      : 1.8;
    const maxRange = this.aerialCfg.stunSlamRange !== undefined
      ? this.aerialCfg.stunSlamRange
      : 4.5;

    const velY = this.bot.entity.velocity ? this.bot.entity.velocity.y : 0;
    if (this.fallDistance <= minFall || velY >= -0.05) return false;

    const dist = this.bot.entity.position.distanceTo(target.position);
    const reachDist = this._getReachDistance(target);
    if (Math.min(dist, reachDist) > maxRange) return false;

    if (!this._isTargetRaisingShield(target)) return false;
    if (!this._findAxe() || !this._findMace()) return false;

    return true;
  },

  _tickStunSlam(target) {
    this.stageTicks++;

    if (!target || !target.isValid || !target.position) {
      this._finishToSwordRestore();
      return this._tickSwordRestore();
    }

    const { onGround, inWater } = this._getEnvironmentFlags();
    const reach = this.combatCfg.reach || DEFAULT_REACH;
    const reachDist = this._getReachDistance(target);
    const velY = this.bot.entity.velocity ? this.bot.entity.velocity.y : 0;

    if (this.stage === 'SWORD_RESTORE') {
      return this._tickSwordRestore();
    }

    // If we already landed before completing smash, swap back to sword cleanly
    if (onGround || inWater) {
      this.stage = 'SWORD_RESTORE';
      return this._tickSwordRestore();
    }

    // Timeout guard
    if (this.stageTicks > 40) {
      this.stage = 'SWORD_RESTORE';
      return this._tickSwordRestore();
    }

    const { aimStatus } = this._steerAirborneToward(target, 1);

    // 3-Branch Shield Countering: BACKSTAB (preferred airborne) bypasses shield without Axe swap
    const shieldCounter = evaluateShieldCounter(this.bot, this.targetState, {
      hasAxe: Boolean(this._findAxe()),
      hasMace: Boolean(this._findMace(true)),
      isAirborne: !onGround,
      isGliding: Boolean(this.bot.entity && this.bot.entity.elytraFlying)
    });
    if (shieldCounter.strategy === 'BACKSTAB') {
      this.stage = 'MACE_SMASH';
    }

    // --- Stage 1: Equip hotbar Axe & break target's shield (STUN_SLAM / SHIELD_DRAIN) ---
    if (this.stage === 'AXE_BREAK') {
      const axeSel = this._findAxe();
      if (!axeSel) {
        this.stage = 'MACE_SMASH';
        return true;
      }

      const projectedReach = reachDist - Math.abs(velY);
      const readyToEquipAxe = reachDist <= 3.2 || projectedReach <= reach;

      if (readyToEquipAxe) {
        const eq = this._equipHand(axeSel);
        if (eq.ready && !eq.swapped && reachDist <= reach && aimStatus.aligned) {
          // Single clean Axe shield-break swing (NEVER double-attack in one tick!) -> next-tick Mace Smash
          this.bot.attack(target);
          this._markShieldDisabled();
          this.stage = shieldCounter.strategy === 'SHIELD_DRAIN' ? 'AXE_BREAK' : 'MACE_SMASH';
          return true;
        }
      }
      return true;
    }

    // --- Stage 2: Swap to 7-Block Mace & land smash before ground (1-tick settled!) ---
    if (this.stage === 'MACE_SMASH') {
      const maceSel = this._findMace(this.aerialCfg.windBurstChainEnabled !== false);
      if (!maceSel) {
        this.stage = 'SWORD_RESTORE';
        return this._tickSwordRestore();
      }

      const eq = this._equipHand(maceSel);
      if (eq.ready && !eq.swapped && reachDist <= reach + 0.15 && (aimStatus.aligned || aimStatus.yawErrorDeg < 30)) {
        this._executeMaceSmash(target, maceSel, { allowAttributeSwap: false });
        if (this.aerialCfg.windBurstChainEnabled !== false && maceSel.isWindBurst) {
          this.windBurstChainCount++;
          this.mode = AERIAL_MODES.MACE_LAUNCH;
          this.stage = 'WIND_BURST_BOUNCE';
          this.stageTicks = 0;
          this.windBurstBounceTicks = 0;
        } else {
          this.stage = 'SWORD_RESTORE';
        }
        return true;
      }

      // Clutch fallback if smash misses and lethal ground impact is imminent
      if (this._shouldTriggerClutch(target, true)) {
        this._enterClutch();
        return this._tickClutch();
      }

      return true;
    }

    return false;
  },

  _finishToSwordRestore() {
    this.stage = 'SWORD_RESTORE';
  },

  _tickSwordRestore() {
    const swordSel = this._findSword();
    if (swordSel) {
      this._equipHand(swordSel);
    }
    if (this.bot && typeof this.bot.setControlState === 'function') {
      this.bot.setControlState('jump', false);
    }
    this._resetState();
    return true;
  }
};

module.exports = { maceComboMethods };
