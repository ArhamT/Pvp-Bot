'use strict';

const { Vec3 } = require('vec3');
const { inspectColumnStep } = require('../constants');
const { findInventoryItem, ensureItemHeld } = require('../inventory_utils');
const { canThrowPearl, markPearlThrown } = require('../pearl_ballistics');
const { UNBREAKABLE_BLOCKS } = require('../mining');

const RAIL_BLOCK_NAMES = new Set(['rail', 'powered_rail', 'detector_rail', 'activator_rail']);

function isTntCartEntity(entity) {
  if (!entity || !entity.isValid) return false;
  const n = String(entity.name || '').toLowerCase();
  const d = String(entity.displayName || '').toLowerCase();
  return n.includes('tnt_minecart') || n.includes('minecart_tnt') || d.includes('tnt');
}

/**
 * Rail/TNT-Cart evasion, Safe Escape Yaw search (per-step floor-verified!),
 * Embedded-Block digging, and Stall Unstick mixin (`modules/escape/rail_stall_escape.js`).
 */
const railStallEscapeMethods = {
  findNearbyRailOrCartThreat(target) {
    if (!this.bot || !this.bot.entity || !this.bot.entity.position) return null;
    const now = Date.now();

    // Per-tick cache: eliminates redundant 726-block scans when called twice in one tick
    if (this._railScanTickAt && (now - this._railScanTickAt) < 40) {
      return this._railScanResult;
    }
    this._railScanTickAt = now;

    for (const [k, exp] of this.evadedRails.entries()) {
      if (exp <= now) this.evadedRails.delete(k);
    }

    const botPos = this.bot.entity.position;
    let hasNearbyCart = false;
    if (this.bot.entities) {
      for (const ent of Object.values(this.bot.entities)) {
        if (!isTntCartEntity(ent) || !ent.position) continue;
        if (botPos.distanceSquared(ent.position) <= 4.8 * 4.8) {
          hasNearbyCart = true;
          const key = `cart:${ent.id}`;
          const exp = this.evadedRails.get(key);
          if (!exp || now >= exp) {
            this._railScanResult = { type: 'tnt_minecart', entityId: ent.id, key, pos: ent.position.clone() };
            return this._railScanResult;
          }
        }
      }
    }

    if (this.railBlockThreat) {
      const exp = this.evadedRails.get(this.railBlockThreat.key);
      if ((now - this.railBlockThreat.detectedAt) <= 1500 && (!exp || now >= exp)) {
        const radius = (this.escapeCfg.railEvadeRadius || 4.2) + 0.6;
        if (this.railBlockThreat.type === 'tnt_minecart') {
          const liveEnt = this.bot.entities && this.railBlockThreat.entityId !== undefined
            ? this.bot.entities[this.railBlockThreat.entityId]
            : null;
          if (liveEnt && isTntCartEntity(liveEnt) && botPos.distanceSquared(liveEnt.position) <= radius * radius) {
            this.railBlockThreat.pos = liveEnt.position.clone();
            this._railScanResult = this.railBlockThreat;
            return this._railScanResult;
          }
        } else if (typeof this.bot.blockAt === 'function' && this.railBlockThreat.blockPos) {
          const b = this.bot.blockAt(this.railBlockThreat.blockPos);
          if (b && RAIL_BLOCK_NAMES.has(b.name) && botPos.distanceSquared(this.railBlockThreat.pos) <= radius * radius) {
            this._railScanResult = this.railBlockThreat;
            return this._railScanResult;
          }
        }
      }
      this.railBlockThreat = null;
    }

    if (typeof this.bot.blockAt !== 'function') {
      this._railScanResult = null;
      return null;
    }

    // Throttle expensive 3D rail fallback scan to 200ms (blockUpdate catches fresh rails instantly)
    if (this._lastFullRailScanAt && (now - this._lastFullRailScanAt) < 200) {
      this._railScanResult = null;
      return null;
    }

    let enemyCartThreat = hasNearbyCart;
    if (!enemyCartThreat && target && target.isValid && target.position && botPos.distanceSquared(target.position) <= 81.0) {
      const eq = Array.isArray(target.equipment) ? target.equipment : [];
      enemyCartThreat = eq.some((item) => item && item.name && (
        RAIL_BLOCK_NAMES.has(item.name) ||
        item.name === 'tnt_minecart' ||
        item.name === 'bow' ||
        item.name === 'crossbow' ||
        item.name === 'flint_and_steel' ||
        item.name === 'fire_charge'
      ));
    }
    if (!enemyCartThreat) {
      this._railScanResult = null;
      return null;
    }

    this._lastFullRailScanAt = now;
    const radius = this.escapeCfg.railEvadeRadius || 4.2;
    const radiusSq = radius * radius;
    const rInt = Math.ceil(radius);
    const bx = Math.floor(botPos.x);
    const by = Math.floor(botPos.y);
    const bz = Math.floor(botPos.z);
    const probe = new Vec3(0, 0, 0);

    let closest = null;
    let closestDistSq = Infinity;
    for (let dx = -rInt; dx <= rInt; dx++) {
      const x = bx + dx;
      const ddx = (x + 0.5) - botPos.x;
      for (let dy = -1; dy <= 1; dy++) {
        const y = by + dy;
        const ddy = (y + 0.2) - botPos.y;
        for (let dz = -rInt; dz <= rInt; dz++) {
          const z = bz + dz;
          const ddz = (z + 0.5) - botPos.z;
          const distSq = ddx * ddx + ddy * ddy + ddz * ddz;
          if (distSq > radiusSq || distSq >= closestDistSq) continue;

          const key = `${x},${y},${z}`;
          const exp = this.evadedRails.get(key);
          if (exp && now < exp) continue;

          probe.x = x;
          probe.y = y;
          probe.z = z;
          const b = this.bot.blockAt(probe);
          if (!b || !RAIL_BLOCK_NAMES.has(b.name)) continue;

          closestDistSq = distSq;
          closest = { type: 'rail', key, pos: new Vec3(x + 0.5, y + 0.2, z + 0.5), blockPos: new Vec3(x, y, z) };
        }
      }
    }

    this._railScanResult = closest;
    return closest;
  },

  hasNearbyRailOrHazard(target) {
    if (this.escapeCfg.enabled === false) return false;
    return this.activeMode !== 'IDLE' ||
      this.isInLava() ||
      Boolean(this.isEmbeddedInSolidBlock()) ||
      Boolean(this.findNearbyRailOrCartThreat(target));
  },

  /**
   * Evaluates 8 escape directions, verifying solid floor AT EVERY STEP (fixes cliff/void-walk bug!).
   */
  _findBestEscapeYaw(avoidPos = null, allowStepUp = true, preferPos = null) {
    if (!this.bot || !this.bot.entity || !this.bot.entity.position || typeof this.bot.blockAt !== 'function') {
      return null;
    }
    const base = this.bot.entity.position;
    const probe = new Vec3(0, 0, 0);
    let best = null;

    // 16-direction (22.5° step) obstacle-aware sweep with shoulder clearance & 1-block gap jump-over
    for (let i = 0; i < 16; i++) {
      const yaw = (i * Math.PI) / 8;
      const dx = -Math.sin(yaw);
      const dz = -Math.cos(yaw);
      const rx = Math.cos(yaw);
      const rz = -Math.sin(yaw);

      let blocked = false;
      let needsJump = false;
      let hasLava = false;
      let allStepsHaveFloor = true;

      if (Math.abs(dx) > 0.25 && Math.abs(dz) > 0.25) {
        const cxCol = inspectColumnStep(this.bot, base.x + Math.sign(dx) * 0.85, base.y, base.z);
        const czCol = inspectColumnStep(this.bot, base.x, base.y, base.z + Math.sign(dz) * 0.85);
        const cxBlocked = cxCol.blocked || (cxCol.needsJump && !allowStepUp);
        const czBlocked = czCol.blocked || (czCol.needsJump && !allowStepUp);
        if (cxBlocked && czBlocked) {
          continue;
        }
      }

      // Shoulder edge clearance at 0.26b (avoids falsely rejecting parallel wall-slides when 0.30b from wall)
      const lShoulder = inspectColumnStep(this.bot, base.x + dx * 0.8 - rx * 0.26, base.y, base.z + dz * 0.8 - rz * 0.26);
      const rShoulder = inspectColumnStep(this.bot, base.x + dx * 0.8 + rx * 0.26, base.y, base.z + dz * 0.8 + rz * 0.26);
      if (lShoulder.blocked && rShoulder.blocked) {
        continue;
      }
      if (lShoulder.needsJump || rShoulder.needsJump) {
        if (!allowStepUp) continue;
        needsJump = true;
      }

      const dists = [0.6, 1.2, 2.0, 2.8];
      let missingFloorAtMid = false;
      let recoveredFloorAfterGap = false;
      let clearDist = 0;

      for (const dist of dists) {
        const sx = base.x + dx * dist;
        const sz = base.z + dz * dist;
        const bx = Math.floor(sx);
        const by = Math.floor(base.y);
        const bz = Math.floor(sz);

        const col = inspectColumnStep(this.bot, sx, base.y, sz);
        if (col.blocked || (col.needsJump && !allowStepUp)) {
          if (clearDist < 1.2) {
            blocked = true;
          }
          break;
        }
        if (col.hasHazard) {
          probe.x = bx; probe.y = by; probe.z = bz;
          const fb = this.bot.blockAt(probe);
          if (fb && fb.name === 'cobweb') {
            if (clearDist < 1.2) blocked = true;
            break;
          }
          hasLava = true;
        }
        if (col.needsJump) needsJump = true;

        // Per-step floor check (allows jumping over a 1-block trench at dist=1.2 if 2.0/2.8 has solid landing)
        let stepHasFloor = col.hasFloor;
        if (!stepHasFloor) {
          for (let down = 2; down <= 3; down++) {
            probe.x = bx; probe.y = by - down; probe.z = bz;
            const below = this.bot.blockAt(probe);
            if (below && (below.name.includes('lava') || below.name.includes('fire'))) {
              hasLava = true;
              break;
            }
            if (below && below.boundingBox === 'block') {
              stepHasFloor = true;
              break;
            }
          }
        }
        if (!stepHasFloor) {
          if (dist === 1.2 && allowStepUp && !hasLava) {
            missingFloorAtMid = true;
            needsJump = true;
          } else {
            if (clearDist < 1.2) allStepsHaveFloor = false;
            break;
          }
        } else if (missingFloorAtMid && dist >= 2.0) {
          recoveredFloorAfterGap = true;
        }
        clearDist = dist;
      }

      if (blocked || !allStepsHaveFloor || clearDist < 1.2 || (missingFloorAtMid && !recoveredFloorAfterGap)) continue;

      let score = (hasLava ? -50 : 20) + clearDist * 2.5 - (needsJump ? 1.2 : 0) - (missingFloorAtMid ? 1.5 : 0);
      if (lShoulder.blocked || rShoulder.blocked) score -= 2.5;
      if (avoidPos) {
        const ex = base.x + dx * 2.4 - avoidPos.x;
        const ez = base.z + dz * 2.4 - avoidPos.z;
        score += Math.sqrt(ex * ex + ez * ez) * 3.8;
      }
      if (preferPos) {
        const px = preferPos.x - (base.x + dx * 2.4);
        const pz = preferPos.z - (base.z + dz * 2.4);
        const curDx = preferPos.x - base.x;
        const curDz = preferPos.z - base.z;
        const progress = Math.sqrt(curDx * curDx + curDz * curDz) - Math.sqrt(px * px + pz * pz);
        score += progress * 2.2;
      }
      if (!best || score > best.score) {
        best = { yaw, needsJump, score, hasLava };
      }
    }

    return best;
  },

  _tickBlockStuckEscape(obstructingBlock, isCobweb) {
    this._setActiveMode('BLOCK_STUCK');
    this.modeTicks++;

    if (!isCobweb && !this.miner.digging && this.modeTicks <= 3) {
      const openExit = this._findBestEscapeYaw(null, true);
      if (openExit && !openExit.hasLava) {
        if (this.aimer) {
          this.aimer.stepTowardsAngles(openExit.yaw, 0.0, { speedMultiplier: 1.4 });
        }
        if (typeof this.bot.setControlState === 'function') {
          this.bot.setControlState('sneak', false);
          this.bot.setControlState('forward', true);
          this.bot.setControlState('jump', true);
        }
        return true;
      }
    }

    if (
      this.escapeCfg.allowBlockDig !== false &&
      obstructingBlock &&
      this._canDigBlock(obstructingBlock) &&
      typeof this.bot.dig === 'function'
    ) {
      const digRes = this.miner.mineBlockTick(obstructingBlock, { allowEmbedded: true });
      this.diggingInProgress = this.miner.digging;
      if (digRes.status === 'preparing' || digRes.status === 'digging' || digRes.status === 'done') {
        return true;
      }
    }

    const now = Date.now();
    const pearl = canThrowPearl(this.bot, { emergency: true, cooldownMs: 2000, now })
      ? findInventoryItem(this.bot, 'ender_pearl')
      : null;
    if (pearl) {
      const openExit = this._findBestEscapeYaw(null, true);
      const yaw = openExit ? openExit.yaw : this.bot.entity.yaw;
      const aim = this.aimer
        ? this.aimer.stepTowardsAngles(yaw, 28 * (Math.PI / 180), { speedMultiplier: 1.7, toleranceRad: 0.25 })
        : { aligned: true };
      const eq = ensureItemHeld(this.bot, pearl);
      if (!eq.swapped && eq.held && aim.aligned && typeof this.bot.activateItem === 'function') {
        this.bot.activateItem(false);
        markPearlThrown(this.bot, 'block_stuck_escape', now);
      }
      return true;
    }

    return false;
  },

  _tickRailCartEvade(threat) {
    this._setActiveMode('RAIL_EVADE');
    this.modeTicks++;
    if (threat && threat.pos) {
      this.evadeTargetPos = threat.pos;
    }

    const threatPos = this.evadeTargetPos || (threat && threat.pos);
    if (!threatPos) {
      this._setActiveMode('IDLE');
      return false;
    }

    const botPos = this.bot.entity.position;
    const dist = botPos.distanceTo(threatPos);
    const maxTicks = this.escapeCfg.railEvadeTicks || 12;

    if (dist >= 4.8 || this.modeTicks >= maxTicks) {
      if (threat && threat.key) {
        this.evadedRails.set(threat.key, Date.now() + 2500);
      }
      this.railBlockThreat = null;
      this.evadeTargetPos = null;
      this._setActiveMode('IDLE');
      return false;
    }

    const best = this._findBestEscapeYaw(threatPos, true);
    const awayYaw = best
      ? best.yaw
      : Math.atan2(-(botPos.x - threatPos.x), -(botPos.z - threatPos.z));

    if (this.aimer) {
      this.aimer.stepTowardsAngles(awayYaw, 0.0, { speedMultiplier: 1.6, toleranceRad: 0.25 });
    }
    if (typeof this.bot.setControlState === 'function') {
      this.bot.setControlState('sneak', false);
      this.bot.setControlState('forward', true);
      this.bot.setControlState('back', false);
      this.bot.setControlState('left', false);
      this.bot.setControlState('right', false);
      this.bot.setControlState('sprint', this.bot.food > 6);
      this.bot.setControlState('jump', Boolean(this.bot.entity.onGround));
    }
    return true;
  },

  _tickStallUnstick(target, context) {
    const now = Date.now();
    if (this.activeMode === 'STALL_UNSTICK') {
      if (this.pillarActive) {
        return this._tickPillarOut();
      }
      this.detourTicks--;

      // 3D A* LocalNavigator unstick route (cleanly jumps over 1-high blocks & walks around walls/cobwebs!)
      if (this._stallNavActive && this.localNav) {
        const navGoal = (target && target.isValid && target.position) ? target.position : null;
        const movedFromOrigin = (this._stallOrigin && this.bot.entity && this.bot.entity.position)
          ? this.bot.entity.position.distanceTo(this._stallOrigin)
          : 0;
        const reachedGoal = Boolean(navGoal && this.bot.entity.position.distanceTo(navGoal) <= 2.2);
        if (this.detourTicks <= 0 || !navGoal || reachedGoal || (movedFromOrigin >= 2.6 && !this.bot.entity.isCollidedHorizontally)) {
          this._stallNavActive = false;
          this._stallOrigin = null;
          this.localNav.reset();
          this._setActiveMode('IDLE');
          return false;
        }
        if (this.localNav.stepTowardsGoal(navGoal, { maxNodes: 180, maxRadius: 14, goalTolerance: 1.8, returnPartial: true })) {
          return true;
        }
        this._stallNavActive = false;
        this._stallOrigin = null;
        this.localNav.reset();
        this._setActiveMode('IDLE');
        return false;
      }

      if (this.detourTicks <= 0) {
        this._setActiveMode('IDLE');
        this.detourYaw = null;
        return false;
      }
      if (this.detourYaw !== null && this.aimer) {
        this.aimer.stepTowardsAngles(this.detourYaw, 0.0, { speedMultiplier: 1.8 });
      }
      // If still horizontally colliding during detour (scraping a block side!), re-route away from the block immediately!
      if (this.bot.entity && this.bot.entity.isCollidedHorizontally) {
        this._detourCollideTicks = (this._detourCollideTicks || 0) + 1;
        if (this._detourCollideTicks >= 2 && this.bot.entity.position) {
          this._detourCollideTicks = 0;
          const p = this.bot.entity.position;
          const fx = -Math.sin(this.detourYaw || this.bot.entity.yaw);
          const fz = -Math.cos(this.detourYaw || this.bot.entity.yaw);
          const avoidHere = new Vec3(p.x + fx * 0.6, p.y, p.z + fz * 0.6);
          const preferPos = target && target.isValid && target.position ? target.position : null;
          const reroute = this._findBestEscapeYaw(avoidHere, true, preferPos);
          if (reroute && !reroute.hasLava) {
            this.detourYaw = reroute.yaw;
            this._detourNeedsJump = Boolean(reroute.needsJump);
          } else {
            this.detourYaw = (this.detourYaw || this.bot.entity.yaw) + (Math.PI / 2);
          }
        }
      } else {
        this._detourCollideTicks = 0;
      }

      // Live per-tick ledge/gap check along detourYaw so jumps fire right at the block edge
      let liveJump = Boolean(this._detourNeedsJump);
      if (this.detourYaw !== null && this.bot.entity && this.bot.entity.position) {
        const p = this.bot.entity.position;
        const fx = -Math.sin(this.detourYaw);
        const fz = -Math.cos(this.detourYaw);
        const aheadNear = inspectColumnStep(this.bot, p.x + fx * 0.55, p.y, p.z + fz * 0.55);
        const ahead = inspectColumnStep(this.bot, p.x + fx * 1.05, p.y, p.z + fz * 1.05);
        const far = inspectColumnStep(this.bot, p.x + fx * 2.1, p.y, p.z + fz * 2.1);
        liveJump = Boolean(
          aheadNear.needsJump ||
          ahead.needsJump ||
          (!ahead.hasFloor && !ahead.blocked && far.hasFloor) ||
          (this.bot.entity.isCollidedHorizontally && !aheadNear.blocked)
        );
      }
      if (typeof this.bot.setControlState === 'function') {
        this.bot.setControlState('sneak', false);
        this.bot.setControlState('forward', true);
        this.bot.setControlState('back', false);
        this.bot.setControlState('left', false);
        this.bot.setControlState('right', false);
        this.bot.setControlState('sprint', this.bot.food > 6 && !this.isInWater());
        this.bot.setControlState('jump', Boolean((liveJump && this.bot.entity.onGround) || this.isInWater()));
      }
      return true;
    }

    if (!context || !context.canTrackStall) {
      this.stallTicks = 0;
      this._posHistory = [];
      this.lastCheckPos = this.bot.entity.position.clone();
      return false;
    }

    const ctrl = this.bot.controlState || this.bot.controlStates || {};
    const movingIntent = Boolean(ctrl.forward || ctrl.back || ctrl.left || ctrl.right);
    if (!movingIntent) {
      this.stallTicks = 0;
      this._posHistory = [];
      this.lastCheckPos = this.bot.entity.position.clone();
      return false;
    }

    const pos = this.bot.entity.position;
    if (!Array.isArray(this._posHistory)) this._posHistory = [];
    this._posHistory.push({ x: pos.x, z: pos.z });
    if (this._posHistory.length > 6) this._posHistory.shift();

    let netWindowStalled = false;
    if (this._posHistory.length >= 6) {
      const oldest = this._posHistory[0];
      const ndx = pos.x - oldest.x;
      const ndz = pos.z - oldest.z;
      if (Math.sqrt(ndx * ndx + ndz * ndz) < 0.34) {
        netWindowStalled = true;
      }
    }

    if (this.lastCheckPos) {
      const dx = pos.x - this.lastCheckPos.x;
      const dz = pos.z - this.lastCheckPos.z;
      const moved = Math.sqrt(dx * dx + dz * dz);
      // Fast-detect block-side snags: colliding horizontally with low speed adds 2x stall weight!
      if (this.bot.entity.isCollidedHorizontally && moved < 0.11) {
        this.stallTicks += 2;
      } else if (moved < 0.06) {
        this.stallTicks += 1;
      } else if (!netWindowStalled) {
        this.stallTicks = Math.max(0, this.stallTicks - 1);
      }
    }
    this.lastCheckPos = pos.clone();

    const threshold = Math.min(5, this.escapeCfg.stallTicksThreshold || 5);
    if ((!netWindowStalled && this.stallTicks < threshold) || (now - this.lastStallRecoveryAt) < 450) {
      return false;
    }

    this.stallTicks = 0;
    this._posHistory = [];
    this._detourCollideTicks = 0;
    this.lastStallRecoveryAt = now;

    // Compute wall/barrier contact centroid so _findBestEscapeYaw pushes AWAY from any touched wall or barrier!
    let wallSumX = 0;
    let wallSumZ = 0;
    let wallCount = 0;
    if (typeof this.bot.blockAt === 'function') {
      for (const [ox, oz] of [[0.55, 0], [-0.55, 0], [0, 0.55], [0, -0.55], [0.5, 0.5], [-0.5, 0.5], [0.5, -0.5], [-0.5, -0.5]]) {
        const b0 = this.bot.blockAt(new Vec3(Math.floor(pos.x + ox), Math.floor(pos.y), Math.floor(pos.z + oz)));
        const b1 = this.bot.blockAt(new Vec3(Math.floor(pos.x + ox), Math.floor(pos.y + 1), Math.floor(pos.z + oz)));
        if ((b0 && b0.boundingBox === 'block') || (b1 && b1.boundingBox === 'block')) {
          wallSumX += pos.x + ox;
          wallSumZ += pos.z + oz;
          wallCount++;
        }
      }
    }
    const wallAvoidPos = wallCount > 0 ? new Vec3(wallSumX / wallCount, pos.y, wallSumZ / wallCount) : null;
    const preferPos = target && target.isValid && target.position ? target.position : null;

    // First try 3D jump-aware A* LocalNavigator to route cleanly over 1-high blocks or around walls/cobwebs!
    if (preferPos && this.localNav) {
      const astarPath = this.localNav.computePath(preferPos, {
        maxNodes: 180,
        maxRadius: 14,
        goalTolerance: 1.8,
        returnPartial: true
      });
      if (astarPath && astarPath.length > 0) {
        this.localNav.path = astarPath;
        this.localNav.waypointIndex = 0;
        this.localNav.lastGoalPos = preferPos.clone();
        this.localNav.lastComputeAt = now;
        this._stallNavActive = true;
        this._stallOrigin = pos.clone();
        this.detourTicks = 24;
        this._setActiveMode('STALL_UNSTICK');
        return this._tickStallUnstick(target, context);
      }
    }

    const exit = this._findBestEscapeYaw(wallAvoidPos, true, preferPos);
    if (exit && !exit.hasLava) {
      this._setActiveMode('STALL_UNSTICK');
      this.detourYaw = exit.yaw;
      this._detourNeedsJump = Boolean(exit.needsJump);
      this.detourTicks = 12;
      return this._tickStallUnstick(target, context);
    }

    const wallMinePlan = this._planForwardWallMine(target);
    if (wallMinePlan) {
      this.boxMinePlan = wallMinePlan;
      this._setActiveMode('BOX_MINE');
      return this._tickBoxBreakout(target, context);
    }

    if (this._tickPillarOut()) {
      this._setActiveMode('STALL_UNSTICK');
      return true;
    }

    if (typeof this.bot.blockAt === 'function' && typeof this.bot.dig === 'function') {
      const feet = pos.floored();
      for (const [ox, oz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const adj = this.bot.blockAt(feet.offset(ox, 0, oz));
        if (adj && adj.boundingBox === 'block' && this._canDigBlock(adj)) {
          return this._tickBlockStuckEscape(adj, false);
        }
      }
    }

    const pearl = canThrowPearl(this.bot, { emergency: true, cooldownMs: 2200, now })
      ? findInventoryItem(this.bot, 'ender_pearl')
      : null;
    if (pearl) {
      const aim = this.aimer
        ? this.aimer.stepTowardsAngles(this.bot.entity.yaw, 38 * (Math.PI / 180), { speedMultiplier: 1.7, toleranceRad: 0.25 })
        : { aligned: true };
      const eq = ensureItemHeld(this.bot, pearl);
      if (!eq.swapped && eq.held && aim.aligned && typeof this.bot.activateItem === 'function') {
        this.bot.activateItem(false);
        markPearlThrown(this.bot, 'stall_unstick', now);
      }
      return true;
    }

    return false;
  }
};

module.exports = {
  railStallEscapeMethods,
  RAIL_BLOCK_NAMES,
  UNBREAKABLE_BLOCKS,
  isTntCartEntity
};
