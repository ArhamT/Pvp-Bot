'use strict';

const { Vec3 } = require('vec3');
const { normalizeAngle } = require('../aim');
const {
  HOTBAR_START,
  SWORD_PRIORITY,
  AXE_PRIORITY,
  isSpearItem,
  clearMovementControls,
  inspectColumnStep
} = require('../constants');
const { canSeeBlockFace } = require('../placement_los');
const {
  parseItemEnchantments,
  validateArmorInventory
} = require('../mace_elytra');
const {
  GAPPLE_PRIORITY,
  LOS_BLOCK_NAMES,
  ARMOR_SLOTS,
  ARMOR_MATERIAL_SCORE
} = require('./constants');

const kitManagerMethods = {
  /**
   * Finds a suitable solid building block for breaking line-of-sight during retreat.
   * Strictly prefers `obsidian` (then `glowstone`) for blast-resistant cover.
   */
  findLosBuildingBlock() {
    if (!this.bot.inventory) return null;
    const items = this.bot.inventory.items();
    const isCpvp = items.some((i) => i && (i.name === 'end_crystal' || i.name === 'respawn_anchor'));
    if (isCpvp) {
      const obsHotbar = items.find((i) => i.name === 'obsidian' && this._isHotbarSlot(i.slot));
      if (obsHotbar) return obsHotbar;
      const obsAny = items.find((i) => i.name === 'obsidian');
      if (obsAny) return obsAny;
      const glow = items.find((i) => i.name === 'glowstone');
      if (glow) return glow;
    } else {
      const cobbleHotbar = items.find((i) => i.name === 'cobblestone' && this._isHotbarSlot(i.slot));
      if (cobbleHotbar) return cobbleHotbar;
      const cobbleAny = items.find((i) => i.name === 'cobblestone');
      if (cobbleAny) return cobbleAny;
    }
    return items.find((i) => LOS_BLOCK_NAMES.has(i.name)) || null;
  },

  async _equipSafe(item, destination) {
    if (this.totemEquipInFlight || this.totemSwapPending || this.equipBusy || !item) return false;
    this.equipBusy = true;
    try {
      await this.bot.equip(item, destination);
      return true;
    } catch (_) {
      return false;
    } finally {
      this.equipBusy = false;
    }
  },

  _getAwayYaw(target) {
    if (!target || !target.isValid || !this.bot.entity) {
      return this.bot.entity ? this.bot.entity.yaw : 0;
    }
    const awayVec = this.bot.entity.position.minus(target.position);
    return Math.atan2(-awayVec.x, -awayVec.z);
  },

  /**
   * Returns true if a solid block already stands at feet or torso height between bot and target.
   */
  _hasCoverBetween(target) {
    if (!target || !target.isValid || !this.bot.entity || typeof this.bot.blockAt !== 'function') return false;
    const botPos = this.bot.entity.position;
    const toTarget = target.position.minus(botPos);
    const len = Math.sqrt(toTarget.x * toTarget.x + toTarget.z * toTarget.z);
    if (len < 0.2) return false;

    const ux = toTarget.x / len;
    const uz = toTarget.z / len;
    for (const d of [1.0, 1.5]) {
      const feetCheck = botPos.offset(ux * d, 0, uz * d).floored();
      const b0 = this.bot.blockAt(feetCheck);
      const b1 = this.bot.blockAt(feetCheck.offset(0, 1, 0));
      if ((b0 && b0.boundingBox === 'block') || (b1 && b1.boundingBox === 'block')) {
        return true;
      }
    }
    return false;
  },

  /**
   * Queues an Obsidian / solid cover block placement directly between the bot and opponent
   * before stepping back to eat a Golden Apple at <= 9 HP.
   */
  _tryQueueLosBlock(target) {
    if (!target || !target.isValid || !this.bot.entity) return false;
    if (this.pendingLosBlock || this.pendingSplashPotion || this.isConsuming) return false;

    const now = Date.now();
    if ((now - this.lastLosBlockTime) < (this.survCfg.losBlockCooldownMs || 950)) return false;

    const dist = this.bot.entity.position.distanceTo(target.position);
    if (dist < 1.8 || dist > 7.5) return false;
    if (this._hasCoverBetween(target)) return false;

    const blockItem = this.findLosBuildingBlock();
    if (!blockItem) return false;

    const toTarget = target.position.minus(this.bot.entity.position);
    const len = Math.sqrt(toTarget.x * toTarget.x + toTarget.z * toTarget.z);
    if (len < 0.1) return false;

    const placePos = this.bot.entity.position
      .offset((toTarget.x / len) * 1.4, 0, (toTarget.z / len) * 1.4)
      .floored();
    const refBlock = this.bot.blockAt(placePos.offset(0, -1, 0));
    const targetAir = this.bot.blockAt(placePos);

    if (!refBlock || refBlock.boundingBox !== 'block' || !targetAir || targetAir.name !== 'air') {
      return false;
    }
    const vis = canSeeBlockFace(this.bot, refBlock.position, new Vec3(0, 1, 0), { aimer: this.aimer });
    if (!vis) {
      return false;
    }

    let swappedThisTick = false;
    if (this._isHotbarSlot(blockItem.slot) && typeof this.bot.setQuickBarSlot === 'function') {
      const hotbarStart = (this.bot.inventory && this.bot.inventory.hotbarStart) || HOTBAR_START;
      const qb = blockItem.slot - hotbarStart;
      if (this.bot.quickBarSlot !== qb) {
        this.bot.setQuickBarSlot(qb);
        swappedThisTick = true;
      }
    } else {
      this._equipSafe(blockItem, 'hand');
      swappedThisTick = true;
    }

    this.pendingLosBlock = {
      item: blockItem,
      refPos: refBlock.position,
      aimPos: refBlock.position.offset(0.5, 1.0, 0.5),
      settleTicks: swappedThisTick ? 1 : 0,
      createdAt: now
    };
    return true;
  },

  _tickPendingLosBlock() {
    if (!this.pendingLosBlock) return false;

    const action = this.pendingLosBlock;
    if ((Date.now() - action.createdAt) > 900) {
      this.pendingLosBlock = null;
      return false;
    }

    this.bot.setControlState('sprint', false);
    const aimStatus = this.aimer.stepTowardsPoint(action.aimPos, {
      speedMultiplier: 1.35,
      toleranceRad: 0.18
    });

    if (action.settleTicks > 0) {
      action.settleTicks--;
      return true;
    }

    const held = this.bot.heldItem;
    if (!held || held.name !== action.item.name) {
      if (this._isHotbarSlot(action.item.slot) && typeof this.bot.setQuickBarSlot === 'function') {
        const hotbarStart = (this.bot.inventory && this.bot.inventory.hotbarStart) || HOTBAR_START;
        this.bot.setQuickBarSlot(action.item.slot - hotbarStart);
        action.settleTicks = 1;
      } else {
        this._equipSafe(action.item, 'hand');
        action.settleTicks = 1;
      }
      return true;
    }

    if (aimStatus.aligned) {
      this.pendingLosBlock = null;
      this._placeLosBlock(action);
    }
    return true;
  },

  async _placeLosBlock(action) {
    if (this.totemEquipInFlight || this.totemSwapPending) return;
    try {
      const held = this.bot.heldItem;
      if (!held || held.name !== action.item.name) return;
      const refBlock = this.bot.blockAt(action.refPos);
      if (
        refBlock &&
        refBlock.boundingBox === 'block' &&
        canSeeBlockFace(this.bot, refBlock.position, new Vec3(0, 1, 0), { aimer: this.aimer })
      ) {
        await this.bot.placeBlock(refBlock, new Vec3(0, 1, 0));
        this.lastLosBlockTime = Date.now();
      }
    } catch (_) {
      // Placement blocked by entity
    }
  },

  /**
   * 20-TPS tick handler for RETREATING state (triggered at <= 9 HP):
   * 1. Highest-priority Totem check
   * 2. Place Obsidian cover between bot and opponent before eating
   * 3. Step back behind Obsidian cover and consume Enchanted Golden Apple / Golden Apple
   * 4. Smoothly retreat away from enemy if no gapples/cover remain
   */
  tickRetreating(target) {
    if (this.totemSwapPending || this.ensureOffhandSafety()) {
      if (this._totemMovementPaused) this._pauseMovementForTotemSwap();
      return;
    }
    this.lowerShield();

    if (!this.bot.entity) return;

    const now = Date.now();

    // 1. Complete any active downward splash healing potion throw while moving forward
    if (this._tickSplashPotionDownward(target)) return;

    // 2. Complete any active Obsidian cover placement between bot and opponent
    if (this._tickPendingLosBlock()) {
      this.bot.setControlState('forward', false);
      this.bot.setControlState('back', true);
      this.bot.setControlState('sprint', false);
      return;
    }

    // 3. If currently eating a Golden Apple, keep stepping back behind cover (no sprint -> no NoSlow)
    if (this.isConsuming) {
      this._moveAwayWalk(target);
      if ((now - this.consumeStartTime) > (this.survCfg.eatTimeoutMs || 3500)) {
        try { this.bot.deactivateItem(); } catch (_) {}
        this.isConsuming = false;
        this.isDrinkingPotion = false;
      }
      return;
    }

    const safeHp = this.survCfg.safeHealthThreshold || 15;
    const rapidPotCooldown = this.survCfg.rapidPotCooldownMs || 160;
    const dist = (target && target.isValid && target.position)
      ? this.bot.entity.position.distanceTo(target.position)
      : Infinity;

    // 4. HT1 Priority #1: Instant Health II splash potion ALWAYS fires BEFORE slow 1.6s gapple eating!
    const healPotion = this.findHealingPotion();
    if (
      healPotion &&
      this.bot.health < safeHp &&
      (now - this.lastPotionTime) >= rapidPotCooldown
    ) {
      this.activePotChainUntil = now + 1400;
      this._queueSplashPotion(healPotion, false, null);
      this._tickSplashPotionDownward(target, false);
      return;
    }

    // 5. Priority Obsidian / Solid cover FIRST before starting gapple consumption when target is close
    if (target && target.isValid) {
      if (dist < 6.5 && !this._hasCoverBetween(target) && this._tryQueueLosBlock(target)) {
        this.bot.setControlState('forward', false);
        this.bot.setControlState('back', true);
        this.bot.setControlState('sprint', false);
        return;
      }
    }

    // 6. If no splash pots and no cover block, create a quick sprint-jump gap when opponent is in melee range (<4.5b)
    //    so we don't eat a slow 1.6s Golden Apple while taking 3-4 free hits!
    const allowGapple = this.canEatGoldenApple();
    const gapple = allowGapple ? this.findGoldenApple() : null;
    const hungerThreshold = Math.min(17, this.survCfg.hungerThreshold || 17);
    const hungerFood = this.bot.food <= hungerThreshold ? this.findBestHungerFood() : null;
    const chosenFood = gapple || hungerFood;
    const drinkHeal = this.findDrinkableHealPotion();
    const hasCover = target && target.isValid && this._hasCoverBetween(target);
    if (
      (chosenFood || drinkHeal) &&
      !hasCover &&
      dist < 4.5 &&
      this.retreatGapTicks < 10 &&
      this._isYawWalkable(this._getAwayYaw(target))
    ) {
      this.retreatGapTicks++;
      const awayYaw = this._getAwayYaw(target);
      const aimStatus = this.aimer.stepTowardsAngles(awayYaw, 0.0, { speedMultiplier: 1.6, force: true });
      this.bot.setControlState('forward', aimStatus.yawErrorDeg < 55);
      this.bot.setControlState('back', aimStatus.yawErrorDeg >= 55);
      this.bot.setControlState('sprint', aimStatus.yawErrorDeg < 55 && this.bot.food > 6);
      this.bot.setControlState('jump', aimStatus.yawErrorDeg < 55 && Boolean(this.bot.entity.onGround));
      this.bot.setControlState('left', false);
      this.bot.setControlState('right', false);
      return;
    }

    // 7. Consume Golden Apple (ONLY when canEatGoldenApple() passes -> ZERO gapple spam!) or Drinkable Heal
    if (gapple && this.bot.health < safeHp) {
      this.retreatGapTicks = 0;
      this._startEatingFood(gapple);
      this._moveAwayWalk(target);
      return;
    }
    if (drinkHeal && this.bot.health < safeHp) {
      this.retreatGapTicks = 0;
      this._startDrinkingPotion(drinkHeal);
      this._moveAwayWalk(target);
      return;
    }
    if (hungerFood) {
      this.retreatGapTicks = 0;
      this._startEatingFood(hungerFood);
      this._moveAwayWalk(target);
      return;
    }

    // 7. Obstacle-aware retreat around walls/pillars/corners + sprint-jump escape
    const nav = this._chooseObstacleAwareRetreatYaw(target);
    const aimStatus = this.aimer.stepTowardsAngles(nav.yaw, 0.0, { speedMultiplier: 1.65 });

    // Place Obsidian cover block behind to break line of sight when pursued closely
    if (aimStatus.yawErrorDeg < 50 && this._tryQueueLosBlock(target)) {
      return;
    }

    if (aimStatus.yawErrorDeg < 55) {
      this.bot.setControlState('forward', true);
      this.bot.setControlState('back', false);
      this.bot.setControlState('sprint', this.bot.food > 6);
      this.bot.setControlState('jump', Boolean(this.bot.entity.onGround && (nav.needsJump || !nav.detouring)));
      this.bot.setControlState('left', false);
      this.bot.setControlState('right', false);
    } else {
      this.bot.setControlState('forward', false);
      this.bot.setControlState('back', true);
      this.bot.setControlState('sprint', false);
      this.bot.setControlState('jump', false);
      this.bot.setControlState('left', false);
      this.bot.setControlState('right', false);
    }
  },

  /**
   * 20-TPS tick handler for HEALING state (used when safe distance is achieved or topping up).
   */
  tickHealing(target) {
    if (this.totemSwapPending || this.ensureOffhandSafety()) {
      if (this._totemMovementPaused) this._pauseMovementForTotemSwap();
      return;
    }
    this.lowerShield();

    const now = Date.now();

    if (this._tickSplashPotionDownward(target)) return;

    if (this.isConsuming) {
      this._moveAwayWalk(target);
      if ((now - this.consumeStartTime) > (this.survCfg.eatTimeoutMs || 3500)) {
        try { this.bot.deactivateItem(); } catch (_) {}
        this.isConsuming = false;
        this.isDrinkingPotion = false;
      }
      return;
    }

    const safeHp = this.survCfg.safeHealthThreshold || 15;
    const rapidPotCooldown = this.survCfg.rapidPotCooldownMs || 160;
    const healPotion = this.findHealingPotion();
    if (
      healPotion &&
      this.bot.health < safeHp &&
      (now - this.lastPotionTime) >= rapidPotCooldown
    ) {
      this.activePotChainUntil = now + 1400;
      this._queueSplashPotion(healPotion, false, null);
      this._tickSplashPotionDownward(target, false);
      return;
    }

    const drinkHeal = this.findDrinkableHealPotion();
    if (
      drinkHeal &&
      this.bot.health < safeHp &&
      (now - this.lastPotionTime) >= (this.survCfg.potionCooldownMs || 450)
    ) {
      this._startDrinkingPotion(drinkHeal);
      this._moveAwayWalk(target);
      return;
    }

    // Hunger refill: eat steak / golden carrots FIRST — never burn Golden Apples just for hunger!
    const hungerFood = this.bot.food <= Math.min(17, this.survCfg.hungerThreshold || 17)
      ? this.findBestHungerFood()
      : null;
    if (hungerFood) {
      this._startEatingFood(hungerFood);
      this._moveAwayWalk(target);
      return;
    }

    // Golden Apple ONLY when canEatGoldenApple() permits (strictly respects 5.5s Regen cooldown & splash pot priority!)
    if (this.canEatGoldenApple()) {
      const gapple = this.findGoldenApple();
      if (gapple) {
        this._startEatingFood(gapple);
        this._moveAwayWalk(target);
        return;
      }
    }

    this._moveAwayWalk(target);
  },

  _isYawWalkable(yaw) {
    if (!this.bot || !this.bot.entity || !this.bot.entity.position || typeof this.bot.blockAt !== 'function') {
      return true;
    }
    const pos = this.bot.entity.position;
    const fx = -Math.sin(yaw);
    const fz = -Math.cos(yaw);
    const sx = pos.x + fx * 1.1;
    const sz = pos.z + fz * 1.1;
    const col = inspectColumnStep(this.bot, sx, pos.y, sz);
    if (col.blocked || col.needsJump) return false;
    const fBlock = this.bot.blockAt(new Vec3(Math.floor(sx), Math.floor(pos.y), Math.floor(sz)));
    if (fBlock && (fBlock.name.includes('lava') || fBlock.name.includes('fire') || fBlock.name === 'cobweb')) {
      return false;
    }
    if (!col.hasFloor) {
      const below1 = this.bot.blockAt(new Vec3(Math.floor(sx), Math.floor(pos.y) - 1, Math.floor(sz)));
      const below2 = this.bot.blockAt(new Vec3(Math.floor(sx), Math.floor(pos.y) - 2, Math.floor(sz)));
      if ((!below1 || below1.boundingBox !== 'block') && (!below2 || below2.boundingBox !== 'block')) {
        return false;
      }
    }
    return true;
  },

  /**
   * 12-direction, 2-block-lookahead obstacle-aware retreat steering with live stuck detection:
   * routes cleanly around walls, pillars, fences, and arena corners and changes direction when stuck.
   */
  _chooseObstacleAwareRetreatYaw(target) {
    const pos = this.bot.entity.position;
    const awayYaw = this._getAwayYaw(target);
    const fan = [0, 0.42, -0.42, 0.85, -0.85, 1.28, -1.28, 1.72, -1.72, 2.2, -2.2, Math.PI];

    if (this._retreatLastPos) {
      const moved = Math.hypot(pos.x - this._retreatLastPos.x, pos.z - this._retreatLastPos.z);
      this._retreatStuckTicks = moved < 0.075
        ? (this._retreatStuckTicks || 0) + 1
        : Math.max(0, (this._retreatStuckTicks || 0) - 1);
    } else {
      this._retreatStuckTicks = 0;
    }
    this._retreatLastPos = pos.clone();

    const isStuck = (this._retreatStuckTicks || 0) >= 4;
    if (!isStuck && this._retreatDetourTicks > 0 && typeof this._retreatDetourYaw === 'number') {
      this._retreatDetourTicks--;
      if (this._isYawWalkable(this._retreatDetourYaw)) {
        return { yaw: this._retreatDetourYaw, needsJump: false, detouring: true };
      }
      this._retreatDetourTicks = 0;
    }

    if (!isStuck && this._isYawWalkable(awayYaw)) {
      this._retreatDetourYaw = null;
      return { yaw: awayYaw, needsJump: false, detouring: false };
    }

    const prevBad = isStuck ? (typeof this._retreatDetourYaw === 'number' ? this._retreatDetourYaw : awayYaw) : null;
    const sidePref = this.retreatStrafeDir || 1;
    let best = null;
    for (let i = 0; i < fan.length; i++) {
      const off = fan[i] * sidePref;
      const cand = normalizeAngle(awayYaw + off);
      if (!this._isYawWalkable(cand)) continue;
      let score = 20 + Math.cos(off) * 18;
      if (prevBad !== null) {
        const diffBad = Math.abs(normalizeAngle(cand - prevBad));
        score += diffBad < 0.75 ? -40 : diffBad * 6;
      }
      if (!best || score > best.score) best = { yaw: cand, score };
    }

    if (best) {
      if (isStuck) {
        this.retreatStrafeDir = -(this.retreatStrafeDir || 1);
        this._retreatStuckTicks = 0;
      }
      const offFromAway = Math.abs(normalizeAngle(best.yaw - awayYaw));
      if (isStuck || offFromAway > 0.35) {
        this._retreatDetourYaw = best.yaw;
        this._retreatDetourTicks = isStuck ? 20 : 14;
        return { yaw: best.yaw, needsJump: false, detouring: true };
      }
      return { yaw: best.yaw, needsJump: false, detouring: false };
    }

    const fallback = normalizeAngle(awayYaw + sidePref * (Math.PI * 0.75));
    this.retreatStrafeDir = -sidePref;
    this._retreatStuckTicks = 0;
    this._retreatDetourYaw = fallback;
    this._retreatDetourTicks = 14;
    return { yaw: fallback, needsJump: true, detouring: true };
  },

  /**
   * HT1 NethPot Strafe-Kite while eating a Golden Apple or drinking a buff potion:
   * Keeps facing the opponent (ready for instant sword swing the millisecond eating finishes!)
   * and strafes hard sideways (`left`/`right`) instead of slowly walking straight backwards!
   */
  _strafeKiteWhileEating(target) {
    if (!target || !target.isValid || !this.bot.entity) {
      clearMovementControls(this.bot);
      return;
    }

    this.aimer.stepTowardsEntity(target, { heightOffset: 1.15, speedMultiplier: 2.0 });
    const dist = this.bot.entity.position.distanceTo(target.position);

    this.healStrafeTicks = (this.healStrafeTicks || 0) - 1;
    if (this.healStrafeTicks <= 0) {
      this.healStrafeDir = -(this.healStrafeDir || 1);
      this.healStrafeTicks = 9 + Math.floor(Math.random() * 6);
    }

    const yaw = this.bot.entity.yaw || 0;
    const strafeYaw = yaw - (this.healStrafeDir * Math.PI) / 2;
    if (!this._isYawWalkable(strafeYaw)) {
      this.healStrafeDir = -this.healStrafeDir;
    }

    this.bot.setControlState('sprint', false); // 100% NoSlow safe while consuming
    this.bot.setControlState('jump', false);
    this.bot.setControlState('forward', dist > 5.5);
    this.bot.setControlState('back', dist < 2.6);
    this.bot.setControlState('left', this.healStrafeDir < 0);
    this.bot.setControlState('right', this.healStrafeDir > 0);
  },

  /**
   * Obstacle-aware evasive walk while eating or drinking (sprint=false for 100% NoSlow safety).
   * Automatically routes around walls, pillars, and corners and changes direction when stuck.
   */
  _moveAwayWalk(target) {
    if (!target || !target.isValid || !this.bot.entity) {
      clearMovementControls(this.bot);
      return;
    }

    const nav = this._chooseObstacleAwareRetreatYaw(target);
    this.aimer.stepTowardsAngles(nav.yaw, 0.05, { speedMultiplier: 1.75 });
    const yawDiff = Math.abs(normalizeAngle(nav.yaw - this.bot.entity.yaw));

    let left = false;
    let right = false;
    if (!nav.detouring) {
      this.healStrafeTicks = (this.healStrafeTicks || 0) - 1;
      if (this.healStrafeTicks <= 0) {
        this.healStrafeDir = -(this.healStrafeDir || 1);
        this.healStrafeTicks = 7 + Math.floor(Math.random() * 6);
      }
      if (this._isYawWalkable(nav.yaw - (this.healStrafeDir * Math.PI) / 2)) {
        left = this.healStrafeDir < 0;
        right = this.healStrafeDir > 0;
      }
    }

    this.bot.setControlState('sprint', false);
    this.bot.setControlState('jump', Boolean(nav.needsJump && this.bot.entity.onGround));
    this.bot.setControlState('back', false);
    this.bot.setControlState('forward', yawDiff < Math.PI / 2.0);
    this.bot.setControlState('left', left);
    this.bot.setControlState('right', right);
  },

  /**
   * Validates worn and carried armor against full Protection IV and Blast Protection rejection.
   */
  validateArmor() {
    return validateArmorInventory(this.bot);
  },

  /**
   * Scores an armor item by material tier + Protection IV enchantments.
   * Rejects Blast Protection pieces (-1) because Wind Charges / Wind Burst lose launch height.
   */
  scoreArmorItem(item, options = {}) {
    if (!item || !item.name) return -1;
    let score = 0;

    for (const [material, base] of Object.entries(ARMOR_MATERIAL_SCORE)) {
      if (item.name.startsWith(material + '_')) {
        score = base;
        break;
      }
    }
    if (score === 0) return -1;

    const ench = parseItemEnchantments(item);
    const isCpvp = options.isCpvp !== undefined
      ? options.isCpvp
      : Boolean(this.bot && this.bot.inventory && this.bot.inventory.items().some((i) => i && (i.name === 'end_crystal' || i.name === 'respawn_anchor')));
    if (ench.blast_protection > 0) {
      if (isCpvp && item.name.endsWith('_leggings')) {
        score += ench.blast_protection * 12;
      } else if (this.survCfg.rejectBlastProtection !== false) {
        // Soft penalty so Prot IV always wins when available, but NEVER leaves the slot naked!
        score -= 15;
      } else {
        score += ench.blast_protection * 6;
      }
    }

    if (ench.protection > 0) {
      score += Math.min(5, ench.protection) * 10;
      if (ench.protection >= 4) score += 15;
    }
    if (ench.unbreaking > 0) score += 2;
    if (ench.mending > 0) score += 2;

    return score;
  },

  /**
   * Fast synchronous scan: returns true if inventory contains any armor piece strictly better
   * than what is currently worn (or filling an empty armor slot), respecting Elytra Spear kits.
   */
  hasBetterArmorInInventory() {
    if (!this.bot || !this.bot.inventory || !this.bot.inventory.slots) return false;
    const allItems = this.bot.inventory.items();
    if (!allItems || allItems.length === 0) return false;

    for (const spec of ARMOR_SLOTS) {
      const worn = this.bot.inventory.slots[spec.slotIndex] || null;
      if (spec.dest === 'torso' && worn && worn.name === 'elytra') {
        const hasRocket = allItems.some((i) => i && i.name === 'firework_rocket');
        const hasSpear = allItems.some(isSpearItem);
        const hasMace = allItems.some((i) => i && i.name === 'mace');
        if (hasRocket && hasSpear && !hasMace) continue;
      }

      const wornScore = worn ? this.scoreArmorItem(worn) : -1;
      for (const item of allItems) {
        if (!item || !item.name) continue;
        if (item.slot === spec.slotIndex) continue;
        const matchesSlot = item.name.endsWith(spec.suffix) || spec.extra.includes(item.name);
        if (!matchesSlot) continue;
        if (this.scoreArmorItem(item) > wornScore) {
          return true;
        }
      }
    }
    return false;
  },

  /**
   * Passive background auto-wear armor loop:
   * Whenever armor is sitting in inventory (empty armor slot OR stronger upgrade), equips it
   * cleanly without conflicting with Totems, eating, sorting, or active Elytra dives.
   */
  tickAutoWearArmor(options = {}) {
    if (this.survCfg.autoWearArmor === false || !this.bot || !this.bot.inventory) return false;
    if (
      this.armorAutoEquipInFlight ||
      this.sortingInProgress ||
      this.equipBusy ||
      this.isConsuming ||
      this.pendingSplashPotion ||
      this.totemEquipInFlight ||
      this.totemSwapPending ||
      this.totemDelayTimer ||
      this.needsTotemSwap()
    ) {
      return false;
    }
    if (options.aerialBusy || (this.bot.entity && this.bot.entity.elytraFlying)) {
      return false;
    }

    const now = Date.now();
    const intervalMs = options.intervalMs !== undefined ? options.intervalMs : 900;
    if ((now - (this.lastAutoArmorCheckAt || 0)) < intervalMs) return false;
    this.lastAutoArmorCheckAt = now;

    if (!this.hasBetterArmorInInventory()) return false;

    this.armorAutoEquipInFlight = true;
    this.equipBestArmor()
      .catch(() => {})
      .finally(() => {
        this.armorAutoEquipInFlight = false;
      });
    return true;
  },

  /**
   * Equips the highest-protection armor piece for each slot (head, torso, legs, feet).
   * Always yields immediately if a Totem swap is required.
   */
  async equipBestArmor() {
    if (!this.bot || !this.bot.inventory) return;
    if (this.ensureTotemPriority() || this.totemDelayTimer || this.totemSwapPending || this.totemEquipInFlight) return;

    const clickDelayMs = this.survCfg.inventoryClickDelayMs !== undefined ? this.survCfg.inventoryClickDelayMs : 120;
    const allItems = this.bot.inventory.items();
    let consecutiveFailures = 0;

    for (const spec of ARMOR_SLOTS) {
      if (this.needsTotemSwap() || this.totemEquipInFlight || this.totemSwapPending || this.totemDelayTimer) {
        this.ensureTotemPriority();
        return;
      }
      if (consecutiveFailures >= 2) return; // Inventory likely locked (e.g. lobby)

      const worn = this.bot.inventory.slots ? this.bot.inventory.slots[spec.slotIndex] : null;
      // Preserve worn Elytra in Elytra Spear kits (Elytra + Firework Rocket + Spear/Trident, no Mace)
      if (spec.dest === 'torso' && worn && worn.name === 'elytra') {
        const hasRocket = allItems.some((i) => i && i.name === 'firework_rocket');
        const hasSpear = allItems.some(isSpearItem);
        const hasMace = allItems.some((i) => i && i.name === 'mace');
        if (hasRocket && hasSpear && !hasMace) {
          continue;
        }
      }
      let bestItem = worn;
      let bestScore = worn ? this.scoreArmorItem(worn) : -1;

      for (const item of allItems) {
        if (!item || !item.name) continue;
        const matchesSlot = item.name.endsWith(spec.suffix) || spec.extra.includes(item.name);
        if (!matchesSlot) continue;

        const score = this.scoreArmorItem(item);
        if (score > bestScore) {
          bestScore = score;
          bestItem = item;
        }
      }

      if (bestItem && bestItem !== worn) {
        try {
          await this.bot.equip(bestItem, spec.dest);
          const after = this.bot.inventory.slots ? this.bot.inventory.slots[spec.slotIndex] : null;
          if (after && after.name === bestItem.name) {
            consecutiveFailures = 0;
          } else {
            consecutiveFailures++;
          }
        } catch (_) {
          consecutiveFailures++;
        }
        if (clickDelayMs > 0) await this._sleep(clickDelayMs);
      }
    }
  },

  /**
   * Organizes hotbar slots 0–8 (inventory slots 36–44) on spawn / kit pickup:
   * - Slot 0 (36): Sword
   * - Slot 1 (37): Axe
   * - Slot 2 (38): Golden Apples
   * - Slot 3 (39): Ender Pearls
   * - Slot 4 (40): Bow / Crossbow
   * - Slot 5 (41): Cobwebs / Water Bucket
   * - Slots 6–8 (42–44): Healing Potions
   * Yields immediately if a Totem swap is needed.
   */
  async sortHotbar() {
    if (!this.survCfg.autoSortHotbar || !this.bot || !this.bot.inventory) return;
    if (this.sortingInProgress || this.totemEquipInFlight || this.totemSwapPending || this.totemDelayTimer) return;
    if (typeof this.bot.moveSlotItem !== 'function') return;

    this.sortingInProgress = true;
    const hotbarStart = this.bot.inventory.hotbarStart || HOTBAR_START;
    const offhandSlot = this._getOffhandSlotIndex();
    const claimedSlots = new Set([offhandSlot]);

    const findByPriority = (names) => {
      const items = this.bot.inventory.items().filter((i) => !claimedSlots.has(i.slot));
      for (const name of names) {
        const match = items.find((i) => i.name === name);
        if (match) return match;
      }
      return null;
    };

    const allInv = this.bot.inventory.items();
    const isMaceElytraKit = allInv.some((i) =>
      i && (i.name === 'mace' || i.name === 'wind_charge' || (i.name === 'elytra' && allInv.some((r) => r && r.name === 'firework_rocket')))
    );

    const findMaceByEnchant = (preferKey) => {
      const candidates = this.bot.inventory.items().filter((i) => i && i.name === 'mace' && !claimedSlots.has(i.slot));
      if (candidates.length === 0) return null;
      candidates.sort((a, b) => {
        const ea = parseItemEnchantments(a);
        const eb = parseItemEnchantments(b);
        return (eb[preferKey] - ea[preferKey]) || (eb.wind_burst - ea.wind_burst);
      });
      return candidates[0];
    };

    const findChestOrElytra = () => {
      const wornTorso = this.bot.inventory.slots ? this.bot.inventory.slots[6] : null;
      const items = this.bot.inventory.items().filter((i) => !claimedSlots.has(i.slot));
      if (wornTorso && wornTorso.name === 'elytra') {
        return items.find((i) => i && i.name.endsWith('_chestplate')) || items.find((i) => i && i.name === 'elytra') || null;
      }
      return items.find((i) => i && i.name === 'elytra') || items.find((i) => i && i.name.endsWith('_chestplate')) || null;
    };

    const isNethPot = this.isNethPotKit();
    const layoutPlan = isMaceElytraKit
      ? [
          { quickbarIndex: 0, picker: () => findByPriority(SWORD_PRIORITY) },
          { quickbarIndex: 1, picker: () => findMaceByEnchant('density') },
          { quickbarIndex: 2, picker: () => findMaceByEnchant('breach') || findByPriority(GAPPLE_PRIORITY) },
          // Enforce Axe strictly at a higher hotbar index (right of) Maces for stun-slam attribute swapping
          { quickbarIndex: 3, picker: () => findByPriority(AXE_PRIORITY) },
          { quickbarIndex: 4, picker: () => findByPriority(['wind_charge']) || findByPriority(GAPPLE_PRIORITY) },
          { quickbarIndex: 5, picker: () => findByPriority(['firework_rocket']) || findByPriority(GAPPLE_PRIORITY) },
          { quickbarIndex: 6, picker: () => findByPriority(['ender_pearl']) || this.findHealingPotion(claimedSlots) },
          { quickbarIndex: 7, picker: () => findChestOrElytra() || findByPriority(GAPPLE_PRIORITY) },
          { quickbarIndex: 8, picker: () => findByPriority(['totem_of_undying']) || findByPriority(GAPPLE_PRIORITY) || findByPriority(['water_bucket']) || this.findHealingPotion(claimedSlots) }
        ]
      : (isNethPot
          ? [
              { quickbarIndex: 0, picker: () => findByPriority(SWORD_PRIORITY) },
              { quickbarIndex: 1, picker: () => findByPriority(GAPPLE_PRIORITY) },
              { quickbarIndex: 2, picker: () => findByPriority(['ender_pearl']) || findByPriority(AXE_PRIORITY) },
              { quickbarIndex: 3, picker: () => findByPriority(['golden_carrot', 'cooked_beef', 'cooked_porkchop']) || this.findHealingPotion(claimedSlots) },
              { quickbarIndex: 4, picker: () => this.findHealingPotion(claimedSlots) },
              { quickbarIndex: 5, picker: () => this.findHealingPotion(claimedSlots) },
              { quickbarIndex: 6, picker: () => this.findHealingPotion(claimedSlots) },
              { quickbarIndex: 7, picker: () => this.findHealingPotion(claimedSlots) },
              { quickbarIndex: 8, picker: () => this.findHealingPotion(claimedSlots) || findByPriority(['totem_of_undying']) }
            ]
          : [
              { quickbarIndex: 0, picker: () => findByPriority(SWORD_PRIORITY) },
              { quickbarIndex: 1, picker: () => findByPriority(['obsidian']) || findByPriority(AXE_PRIORITY) },
              { quickbarIndex: 2, picker: () => findByPriority(['end_crystal']) || findByPriority(GAPPLE_PRIORITY) },
              { quickbarIndex: 3, picker: () => findByPriority(['respawn_anchor']) || findByPriority(['ender_pearl']) },
              { quickbarIndex: 4, picker: () => findByPriority(['glowstone', 'water_bucket', 'cobweb']) },
              { quickbarIndex: 5, picker: () => findByPriority(GAPPLE_PRIORITY) || this.findHealingPotion(claimedSlots) },
              { quickbarIndex: 6, picker: () => findByPriority(['ender_pearl']) || this.findHealingPotion(claimedSlots) },
              { quickbarIndex: 7, picker: () => findByPriority(AXE_PRIORITY) || this.findHealingPotion(claimedSlots) },
              { quickbarIndex: 8, picker: () => findByPriority(['totem_of_undying']) || this.findHealingPotion(claimedSlots) || findByPriority(['water_bucket']) }
            ]);

    const clickDelayMs = this.survCfg.inventoryClickDelayMs !== undefined ? this.survCfg.inventoryClickDelayMs : 120;
    let consecutiveFailures = 0;

    try {
      for (const rule of layoutPlan) {
        // Totem priority always preempts hotbar sorting
        if (this.needsTotemSwap() || this.totemEquipInFlight || this.totemSwapPending || this.totemDelayTimer) {
          this.ensureTotemPriority();
          return;
        }
        if (consecutiveFailures >= 2) {
          // Abort sorting if server rejects/reverts clicks (locked lobby inventory)
          return;
        }

        const destSlot = hotbarStart + rule.quickbarIndex;
        const chosen = rule.picker();
        if (!chosen) continue;

        if (chosen.slot !== destSlot) {
          try {
            await this.bot.moveSlotItem(chosen.slot, destSlot);
            const placed = this.bot.inventory.slots ? this.bot.inventory.slots[destSlot] : null;
            if (placed && placed.name === chosen.name) {
              consecutiveFailures = 0;
            } else {
              consecutiveFailures++;
            }
          } catch (_) {
            consecutiveFailures++;
          }
          if (clickDelayMs > 0) await this._sleep(clickDelayMs);
        }
        claimedSlots.add(destSlot);
      }
    } finally {
      this.sortingInProgress = false;
    }
  },

  /**
   * Full gear-up sequence for spawn, respawn, and !kit pickup:
   * 1. Totem / Offhand safety
   * 2. Highest-protection Armor equip
   * 3. Hotbar auto-sort (Slots 0–8)
   */
  async autoEquipAndSort() {
    this.ensureOffhandSafety();
    if (this.totemEquipPromise) {
      await this.totemEquipPromise;
    }
    await this.equipBestArmor();
    await this.sortHotbar();
    this.ensureOffhandSafety();
    if (this.totemEquipPromise) {
      await this.totemEquipPromise;
    }
  }
};

module.exports = { kitManagerMethods };
