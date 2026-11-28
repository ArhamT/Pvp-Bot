'use strict';

const { Vec3 } = require('vec3');
const { COVER_BLOCK_PRIORITY, isAirLike } = require('./constants');
const { findInventoryItem, ensureItemHeld } = require('./inventory_utils');
const { findVisiblePlacementRef, canSeeBlockFace } = require('./placement_los');

/**
 * Competitive Combat Block Tactics (`modules/block_tactics.js`) for kits with building blocks
 * (UHC, SMP, Sword+Blocks, Axe+Blocks, Build PvP):
 * 1. Sprint Cut-Off / Block-Stop: places a solid block directly along a sprinting/fleeing
 *    opponent's predicted trajectory (2.6–4.3b) to kill their sprint momentum for a free combo.
 * 2. Anti-Bow Cover Wall: when opponent draws a bow/crossbow at 5–18b and we aren't shielding,
 *    places a 1–2 block shield wall between us and the archer.
 * 3. Step-Up High-Ground Block: when opponent is 1.4–2.6b above us at 1.8–4.5b horizontal range,
 *    places a step-up block ahead to climb cleanly onto their elevation.
 */
class BlockTacticsModule {
  constructor(bot, config, aimer, prediction = null, survival = null) {
    this.bot = bot;
    this.config = config || {};
    this.cfg = (config && config.blockTactics) || {};
    this.aimer = aimer;
    this.prediction = prediction;
    this.survival = survival;

    this.pending = null;
    this.lastActionAt = 0;
    this.inFlight = false;
  }

  isBusy() {
    return Boolean(this.pending || this.inFlight);
  }

  cancel() {
    this.pending = null;
    this.inFlight = false;
  }

  dispose() {
    this.cancel();
  }

  _findBlockItem() {
    // Always prioritize cobblestone first for non-crystal combat tactics;
    // NEVER waste Obsidian / Crying Obsidian / Glowstone / Respawn Anchors!
    const forbidden = new Set(['obsidian', 'crying_obsidian', 'glowstone', 'respawn_anchor']);
    const custom = (this.config && this.config.escape && Array.isArray(this.config.escape.buildableBlocks))
      ? this.config.escape.buildableBlocks
      : [];
    const pool = ['cobblestone', ...custom, ...COVER_BLOCK_PRIORITY]
      .filter((name, idx, arr) => !forbidden.has(name) && arr.indexOf(name) === idx);
    if (pool.length === 0) return null;
    // Prefer hotbar blocks for zero-click combat tactics
    return findInventoryItem(this.bot, pool, { hotbarOnly: true });
  }

  _overlapsEntity(blockPos, entityPos, height = 1.8) {
    if (!blockPos || !entityPos) return false;
    const minX = entityPos.x - 0.35;
    const maxX = entityPos.x + 0.35;
    const minY = entityPos.y;
    const maxY = entityPos.y + height;
    const minZ = entityPos.z - 0.35;
    const maxZ = entityPos.z + 0.35;
    return (
      blockPos.x < maxX && (blockPos.x + 1) > minX &&
      blockPos.y < maxY && (blockPos.y + 1) > minY &&
      blockPos.z < maxZ && (blockPos.z + 1) > minZ
    );
  }

  _isPlaceableAir(pos, target) {
    if (!pos || !this.bot || typeof this.bot.blockAt !== 'function') return false;
    const b = this.bot.blockAt(pos);
    if (!b || !isAirLike(b)) return false;
    if (this._overlapsEntity(pos, this.bot.entity.position, 1.8)) return false;
    if (target && target.position && this._overlapsEntity(pos, target.position, target.height || 1.8)) return false;
    return true;
  }

  _planTactic(target) {
    const pos = this.bot.entity.position;
    const tPos = target.position;
    const dx = tPos.x - pos.x;
    const dy = tPos.y - pos.y;
    const dz = tPos.z - pos.z;
    const horizDist = Math.hypot(dx, dz);
    const dist = Math.hypot(dx, dy, dz);
    if (horizDist < 0.2) return null;

    const ux = dx / horizDist;
    const uz = dz / horizDist;

    // Tactic 1: Anti-Bow / Anti-Crossbow Cover Wall (5..18b when opponent is drawing & we have no shield)
    const enemyBow = Boolean(
      this.survival &&
      typeof this.survival.isEnemyDrawingBow === 'function' &&
      this.survival.isEnemyDrawingBow(target)
    );
    const hasShield = Boolean(
      this.survival &&
      typeof this.survival.getOffhandItem === 'function' &&
      this.survival.getOffhandItem() &&
      this.survival.getOffhandItem().name === 'shield'
    );
    if (enemyBow && !hasShield && dist >= 5.0 && dist <= 18.0) {
      const wallBase = pos.offset(ux * 1.45, 0, uz * 1.45).floored();
      for (const cand of [wallBase, wallBase.offset(0, 1, 0)]) {
        if (!this._isPlaceableAir(cand, target)) continue;
        const vis = findVisiblePlacementRef(this.bot, cand, { aimer: this.aimer, maxReach: 4.2 });
        if (vis) return { kind: 'bow_cover', placePos: cand, vis };
      }
    }

    // Tactic 2: Sprint Cut-Off / Block-Stop Trap (2.5..4.3b, breaks chasing or fleeing opponent's sprint!)
    if (dist >= 2.5 && dist <= 4.3 && Math.abs(dy) <= 1.2) {
      let vel = target.velocity || new Vec3(0, 0, 0);
      if (this.prediction && typeof this.prediction.getTargetKinematics === 'function') {
        const kin = this.prediction.getTargetKinematics(target);
        if (kin && kin.velocity) vel = kin.velocity;
      }
      const hSpeed = Math.hypot(vel.x || 0, vel.z || 0);
      if (hSpeed >= 0.14) {
        const vx = vel.x / hSpeed;
        const vz = vel.z / hSpeed;
        const leadDist = Math.min(2.2, Math.max(1.1, hSpeed * 7.0));
        const trapPos = new Vec3(
          Math.floor(tPos.x + vx * leadDist),
          Math.floor(tPos.y),
          Math.floor(tPos.z + vz * leadDist)
        );
        if (this._isPlaceableAir(trapPos, target)) {
          const vis = findVisiblePlacementRef(this.bot, trapPos, { aimer: this.aimer, maxReach: 4.3 });
          if (vis) return { kind: 'sprint_cutoff', placePos: trapPos, vis };
        }
      }
    }

    // Tactic 3: Step-Up High-Ground Block (opponent 1.4..2.6b above us at 1.8..4.5b horizontal range)
    if (dy >= 1.4 && dy <= 2.6 && horizDist >= 1.8 && horizDist <= 4.5 && this.bot.entity.onGround) {
      const stepPos = pos.offset(ux * 1.35, 0, uz * 1.35).floored();
      if (this._isPlaceableAir(stepPos, target)) {
        const vis = findVisiblePlacementRef(this.bot, stepPos, { aimer: this.aimer, maxReach: 4.0 });
        if (vis) return { kind: 'step_up', placePos: stepPos, vis };
      }
    }

    return null;
  }

  tick(target) {
    if (this.cfg.enabled === false || !this.bot || !this.bot.entity || !target || !target.isValid) {
      this.cancel();
      return false;
    }
    if (this.inFlight) return true;

    const now = Date.now();
    if (this.pending) {
      if ((now - this.pending.createdAt) > 600) {
        this.pending = null;
        return false;
      }
      return this._executePending(target, now);
    }

    const minHp = this.cfg.minHealth !== undefined ? this.cfg.minHealth : 10;
    if (this.bot.health < minHp) return false;

    const cooldownMs = this.cfg.cooldownMs !== undefined ? this.cfg.cooldownMs : 2400;
    if ((now - this.lastActionAt) < cooldownMs) return false;

    const blockSel = this._findBlockItem();
    if (!blockSel) return false;

    const plan = this._planTactic(target);
    if (!plan) return false;

    this.pending = {
      ...plan,
      blockSel,
      createdAt: now
    };
    return this._executePending(target, now);
  }

  _executePending(target, now) {
    const p = this.pending;
    if (!p) return false;

    if (!this._isPlaceableAir(p.placePos, target)) {
      this.pending = null;
      return false;
    }

    const vis = p.vis;
    const aimPos = vis.aimPos || vis.refBlock.position.offset(
      0.5 + vis.face.x * 0.5,
      0.5 + vis.face.y * 0.5,
      0.5 + vis.face.z * 0.5
    );
    const aimStatus = this.aimer
      ? this.aimer.stepTowardsPoint(aimPos, { force: true, requireServerSync: true })
      : { aligned: true };
    const eq = ensureItemHeld(this.bot, p.blockSel);
    if (eq.swapped || !eq.held || !aimStatus.aligned) {
      return true;
    }

    if (!canSeeBlockFace(this.bot, vis.refBlock.position, vis.face, { aimer: this.aimer, maxReach: 4.5 })) {
      this.pending = null;
      return false;
    }

    this.pending = null;
    this.lastActionAt = now;
    if (typeof this.bot.placeBlock === 'function') {
      this.inFlight = true;
      Promise.resolve(this.bot.placeBlock(vis.refBlock, vis.face))
        .catch(() => {})
        .finally(() => { this.inFlight = false; });
    }
    return true;
  }
}

module.exports = { BlockTacticsModule };
