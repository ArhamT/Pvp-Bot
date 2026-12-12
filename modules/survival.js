'use strict';

const { OFFHAND_SLOT, HOTBAR_START } = require('./constants');
const { totemShieldMethods } = require('./survival/totem_shield');
const { potionsFoodMethods } = require('./survival/potions_food');
const { kitManagerMethods } = require('./survival/kit_manager');

class SurvivalModule {
  constructor(bot, config, aimer) {
    this.bot = bot;
    this.config = config || {};
    this.survCfg = (config && config.survival) ? config.survival : {};
    this.aimer = aimer;

    // Priority locks & packet-rate / locked-lobby backoff state
    this.activeInCombat = true;
    this._disposed = false;
    this.totemEquipInFlight = false;
    this.totemSwapPending = false;
    this.totemPopReplenishPending = false;
    this.totemPoppedAt = 0;
    this._totemMovementPaused = false;
    this.totemDelayTimer = null;
    this._totemDelayResolve = null;
    this._totemPauseTimer = null;
    this._totemPauseResolve = null;
    this.totemEquipPromise = null;
    this.lastTotemAttemptAt = 0;
    this.totemRetryBackoffMs = 0;
    this.lastOffhandAttemptAt = 0;
    this.offhandRetryBackoffMs = 0;
    this.equipBusy = false;
    this.sortingInProgress = false;
    this.armorAutoEquipInFlight = false;
    this.lastAutoArmorCheckAt = 0;

    // Shield state
    this.isShielding = false;
    this.shieldHand = 'off-hand'; // 'off-hand' | 'main-hand'
    this.shieldingForMace = false;
    this.prevShieldHotbarSlot = -1;
    this.pendingMainhandShieldSlot = -1;
    this.shieldTicksRemaining = 0;
    this.shieldHoldTicks = 0;
    this.lastShieldEndTime = 0;
    this.lastMaceShieldEndTime = 0;
    this.maceAntiStunActive = false;
    this.maceShieldThreat = null;

    // Consumption, potion & XP armor mending state
    this.isConsuming = false;
    this.isDrinkingPotion = false;
    this.consumeStartTime = 0;
    this.lastConsumeFailAt = 0;
    this.lastPotionTime = 0;
    this.lastBuffAttemptTime = 0;
    this.pendingSplashPotion = null;
    this.pendingSplashIsBuff = false;
    this.pendingSplashKind = null;
    this.pendingSplashCreatedAt = 0;
    this.pendingSplashSettleTicks = 0;
    this.pendingSplashAimTicks = 0;
    this.pendingSplashEquipStarted = false;
    this.pendingWeaponRestore = false;
    this.pendingPotRefillTime = 0;
    this.activePotChainUntil = 0;
    this.justAteGappleAt = 0;
    this._seenNethPotSupply = false;
    this.activeBuffUntil = new Map();
    this.isXpMending = false;
    this.lastXpThrowTime = 0;

    // Retreat, evasive heal-walk & LOS block placement state
    this.retreatStrafeDir = Math.random() < 0.5 ? -1 : 1;
    this.retreatStrafeTicks = 18;
    this.retreatGapTicks = 0;
    this.healStrafeDir = Math.random() < 0.5 ? -1 : 1;
    this.healStrafeTicks = 7;
    this.lastLosBlockTime = 0;
    this.pendingLosBlock = null;

    // Bind event listeners for human-paced Totem of Undying re-equip & accurate buff tracking
    this._onUpdateSlot = this._handleUpdateSlot.bind(this);
    this._onHealth = this._handleHealth.bind(this);
    this._onEntityEffect = this._handleEntityEffect.bind(this);
    this._onEntityEffectEnd = this._handleEntityEffectEnd.bind(this);
    this._onClearBuffs = this._handleClearBuffs.bind(this);
    this._onClientEntityStatus = (packet) => {
      if (!packet || !this.bot || !this.bot.entity || packet.entityId !== this.bot.entity.id) return;
      if (packet.entityStatus === 35) {
        this._handleTotemPop();
      } else if (packet.entityStatus === 30) {
        this._handleShieldDisabledEvent(5000);
      }
    };
    this._onBotEntityStatus = (entity, status) => {
      if (!entity || !this.bot || !this.bot.entity || entity.id !== this.bot.entity.id) return;
      if (status === 35) {
        this._handleTotemPop();
      } else if (status === 30) {
        this._handleShieldDisabledEvent(5000);
      }
    };

    if (this.bot.inventory && typeof this.bot.inventory.on === 'function') {
      this.bot.inventory.on('updateSlot', this._onUpdateSlot);
    }
    if (this.bot._client && typeof this.bot._client.on === 'function') {
      this.bot._client.on('entity_status', this._onClientEntityStatus);
    }
    if (typeof this.bot.on === 'function') {
      this.bot.on('health', this._onHealth);
      this.bot.on('entityStatus', this._onBotEntityStatus);
      this.bot.on('entityEffect', this._onEntityEffect);
      this.bot.on('entityEffectEnd', this._onEntityEffectEnd);
      this.bot.on('death', this._onClearBuffs);
      this.bot.on('respawn', this._onClearBuffs);
    }
  }

  /**
   * Unbinds inventory, health, and effect listeners and cancels pending timers cleanly on disconnect.
   */
  dispose() {
    this._disposed = true;
    this.activeInCombat = false;
    this.totemPopReplenishPending = false;
    this._cancelPendingTotemTimers();
    this.totemEquipInFlight = false;
    this.totemEquipPromise = null;

    if (this.bot && this.bot.inventory && typeof this.bot.inventory.removeListener === 'function') {
      this.bot.inventory.removeListener('updateSlot', this._onUpdateSlot);
    }
    if (this.bot && this.bot._client && typeof this.bot._client.removeListener === 'function') {
      this.bot._client.removeListener('entity_status', this._onClientEntityStatus);
    }
    if (this.bot && typeof this.bot.removeListener === 'function') {
      this.bot.removeListener('health', this._onHealth);
      this.bot.removeListener('entityStatus', this._onBotEntityStatus);
      this.bot.removeListener('entityEffect', this._onEntityEffect);
      this.bot.removeListener('entityEffectEnd', this._onEntityEffectEnd);
      this.bot.removeListener('death', this._onClearBuffs);
      this.bot.removeListener('respawn', this._onClearBuffs);
    }
    this.activeBuffUntil.clear();
    this.stopConsumption();
  }

  /**
   * Enables or disables automatic inventory/offhand management.
   * Disabled in IDLE lobbies so locked lobby selector items never trigger click-packet storms.
   */
  setCombatActive(active) {
    this.activeInCombat = Boolean(active);
    if (active) {
      this.totemRetryBackoffMs = 0;
      this.offhandRetryBackoffMs = 0;
    } else {
      this._cancelPendingTotemTimers();
    }
  }

  /**
   * Configures mineflayer-auto-eat v5 according to config.json.
   */
  configureAutoEat() {
    if (!this.bot.autoEat) return;
    this.bot.autoEat.setOpts({
      priority: 'saturation',
      minHunger: this.survCfg.hungerThreshold || 16,
      minHealth: this.survCfg.healHealthThreshold || 13,
      bannedFood: [
        'rotten_flesh',
        'spider_eye',
        'poisonous_potato',
        'pufferfish',
        'chorus_fruit',
        'suspicious_stew',
        'golden_apple',
        'enchanted_golden_apple'
      ],
      offhand: false,
      returnToLastItem: true,
      eatingTimeout: this.survCfg.eatTimeoutMs || 3500,
      strictErrors: true
    });
  }

  /**
   * Enables/disables background auto-eat (disabled during active combat to prevent NoSlow flags).
   */
  setAutoEatEnabled(enabled) {
    if (!this.bot.autoEat) return;
    if (enabled && !this.bot.autoEat.enabled) {
      this.bot.autoEat.enableAuto();
    } else if (!enabled && this.bot.autoEat.enabled) {
      if (this.bot.autoEat.isEating) {
        this.bot.autoEat.cancelEat();
      }
      this.bot.autoEat.disableAuto();
    }
  }

  /**
   * Returns true if the bot is fighting in a NethPot / PotPvP kit:
   * Sword + Splash Healing Potions (not merely drinkable Strength/Speed buffs like MoneySMP/SMP!),
   * without Crystal/Anchor/Mace gear.
   * Remembers `_seenNethPotSupply` for the current life once a splash healing potion is seen so
   * emptying all splash pots still keeps NethPot inline-fighting discipline.
   */
  isNethPotKit() {
    if (!this.bot || !this.bot.inventory) return false;
    const items = this.bot.inventory.items();
    let hasSword = false;
    let hasGapple = false;
    for (const i of items) {
      if (!i || !i.name) continue;
      if (i.name === 'end_crystal' || i.name === 'respawn_anchor' || i.name === 'mace') return false;
      if (i.name.endsWith('_sword')) hasSword = true;
      else if (i.name === 'golden_apple' || i.name === 'enchanted_golden_apple') hasGapple = true;
    }
    const hasSplashHeal = Boolean(this.findHealingPotion());
    if (hasSplashHeal) this._seenNethPotSupply = true;
    return hasSword && (hasSplashHeal || (this._seenNethPotSupply && hasGapple));
  }

  /**
   * Returns true if the bot currently has Absorption hearts active (from a Golden Apple or Totem).
   */
  hasAbsorptionEffect() {
    if (!this.bot || !this.bot.entity) return false;
    if (typeof this.bot.entity.absorption === 'number' && this.bot.entity.absorption > 0) return true;
    const effects = this.bot.entity.effects;
    if (!effects) return false;
    const zeroBased = typeof this._usesZeroBasedEffectIds === 'function' ? this._usesZeroBasedEffectIds() : true;
    const absId = zeroBased ? 21 : 22;
    for (const eff of Object.values(effects)) {
      if (!eff) continue;
      if (eff.id === absId && (eff.duration === undefined || eff.duration < 0 || eff.duration > 20)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Returns true if eating a Golden Apple is genuinely smart right now (ZERO gapple spamming!):
   * - Enforces a 5.5s gapple cooldown after finishing a gapple (lets Regeneration II + Absorption work).
   * - Never eats another gapple while Regeneration is already active (unless critical HP <= 6 with no splash pots).
   * - Never eats a gapple to heal HP while Splash Instant Health II potions are available!
   */
  canEatGoldenApple(options = {}) {
    if (!this.bot || !this.bot.entity) return false;
    const gapple = this.findGoldenApple();
    if (!gapple) return false;

    const now = Date.now();
    const gappleCd = this.survCfg.gappleCooldownMs !== undefined ? this.survCfg.gappleCooldownMs : 5500;
    const hasSplashHeal = Boolean(this.findHealingPotion());
    const baseCriticalHp = this.survCfg.criticalHealthThreshold !== undefined ? this.survCfg.criticalHealthThreshold : 6;
    // In SMP/MoneySMP/Sword/Crystal/Mace kits (no instant splash heals), Sharpness V + Strength II crits
    // can deal 6-8 HP per hit, so override Regen/cooldown at <= 8 HP to avoid dying holding gapples.
    const criticalHp = hasSplashHeal ? baseCriticalHp : Math.max(baseCriticalHp, 8);
    const regenActive = this.isBuffActive('regen');
    const hasAbs = this.hasAbsorptionEffect();
    const recentlyAte = (now - (this.justAteGappleAt || 0)) < gappleCd;

    // Strategic Absorption Golden Apple (keep +4 Absorption hearts + Regen II active before clashes!)
    if (options.preGap) {
      if (recentlyAte || regenActive || hasAbs) return false;
      const preGapInterval = this.isNethPotKit() ? 6500 : 9500;
      if ((now - (this.justAteGappleAt || 0)) < preGapInterval) return false;
      return this.bot.health >= 10;
    }

    // In NethPot: NEVER slow-eat a 1.6s gapple for HP while Instant Health II splash pots are available!
    if (hasSplashHeal && !options.allowWithSplashPots) {
      return false;
    }

    // Never chain-spam gapples back-to-back while Regen II / Absorption from our last gapple is still active,
    // EXCEPT when HP drops to critical (<= 8 without splash pots) or Absorption was shredded & Regen expired.
    if (this.bot.health > criticalHp) {
      if (regenActive) return false;
      if (recentlyAte && (hasAbs || this.bot.health > 12)) return false;
    }

    const safeHp = this.survCfg.safeHealthThreshold || 16;
    return this.bot.health < safeHp;
  }

  /**
   * Critical HP Reset trigger (Priority 2):
   * - In NethPot (when Splash Instant Health II potions are available): STAY in ENGAGING and inline
   *   snap-pot / double-pot! Only retreat if HP drops to extreme emergency (<= 4.5 HP) so we never
   *   turn our back and take free crits while holding 20 healing pots!
   * - Without splash pots (Sword / Axe / Crystal / Mace): retreat at <= retreatHealthThreshold (default 9 HP),
   *   UNLESS we just ate a Golden Apple and have Regeneration II + Absorption ticking above critical HP.
   */
  needsRetreat() {
    if (!this.bot.entity) return false;
    // Never retreat / run away on low HP in kits with NO dedicated healing supplies (fight to the death / kill!)
    if (!this.hasCombatHealing()) return false;

    // HT1 NethPot rule: NEVER run backwards / enter RETREATING in a NethPot fight!
    // (Splash potting AND post-pot Golden Apple eating both happen inline while strafe-kiting in ENGAGING.)
    if (this.isNethPotKit()) {
      return false;
    }

    const hasSplashHeal = Boolean(this.findHealingPotion());
    if (hasSplashHeal) {
      const potEmergencyHp = this.survCfg.nethpotEmergencyRetreatHp !== undefined
        ? this.survCfg.nethpotEmergencyRetreatHp
        : 4.5;
      return this.bot.health <= potEmergencyHp;
    }

    // Don't keep retreating right after eating a gapple when Regen II + Absorption are protecting us
    const baseCriticalHp = this.survCfg.criticalHealthThreshold !== undefined ? this.survCfg.criticalHealthThreshold : 6;
    const criticalHp = Math.max(baseCriticalHp, 8);
    const gappleCd = this.survCfg.gappleCooldownMs !== undefined ? this.survCfg.gappleCooldownMs : 5500;
    if (((Date.now() - this.justAteGappleAt) < gappleCd || this.isBuffActive('regen')) && this.bot.health > criticalHp) {
      return false;
    }

    const retreatHp = this.survCfg.retreatHealthThreshold !== undefined ? this.survCfg.retreatHealthThreshold : 9;
    return this.bot.health <= retreatHp;
  }

  /**
   * Returns true when bot needs a brief Golden Apple / potion heal (no instant splash pots available).
   * In NethPot kits OR no-healing kits (food-only / gear-only), returns false so ALL potting,
   * gappling, and regular hunger-food eating run inline inside ENGAGING without retreating!
   */
  needsHealing() {
    if (!this.bot.entity) return false;
    if (this.isNethPotKit()) return false;
    if (!this.hasCombatHealing()) return false;

    const criticalHp = this.survCfg.criticalHealthThreshold !== undefined ? this.survCfg.criticalHealthThreshold : 6;
    const gappleCd = this.survCfg.gappleCooldownMs !== undefined ? this.survCfg.gappleCooldownMs : 5500;

    // Need normal saturation food if hunger is low while carrying combat healing
    const lowFood = this.bot.food <= Math.min(12, this.survCfg.hungerThreshold || 16);
    if (lowFood && Boolean(this.findBestHungerFood())) {
      return true;
    }

    // If we have a splash healing potion ready, stay in ENGAGING and quick-pot inline!
    if (this.findHealingPotion()) {
      return false;
    }

    // Don't re-enter HEALING right after finishing a gapple while Regeneration II / Absorption are active
    const gappleCriticalHp = Math.max(criticalHp, 8);
    if (((Date.now() - this.justAteGappleAt) < gappleCd || this.isBuffActive('regen')) && this.bot.health > gappleCriticalHp) {
      return false;
    }

    const healHp = this.survCfg.healHealthThreshold !== undefined ? this.survCfg.healHealthThreshold : 10;
    const lowHealth = this.bot.health <= healHp;
    return lowHealth && Boolean(this.findDrinkableHealPotion() || this.canEatGoldenApple());
  }

  /**
   * Returns true when health and hunger are safely restored to re-engage combat.
   */
  isRecovered() {
    if (!this.bot.entity) return true;
    if (!this.hasCombatHealing()) return true;
    const safeHp = this.survCfg.safeHealthThreshold || 16;
    const gappleCd = this.survCfg.gappleCooldownMs !== undefined ? this.survCfg.gappleCooldownMs : 5500;

    // Immediately re-engage after finishing 1 Golden Apple once HP >= 9 (Regen II + 4 Absorption = 17+ effective HP!)
    if (
      ((Date.now() - this.justAteGappleAt) < gappleCd || this.isBuffActive('regen')) &&
      this.bot.health >= 9 &&
      !this.findHealingPotion()
    ) {
      return true;
    }
    const healthOk = this.bot.health >= safeHp;
    const foodOk = this.bot.food >= Math.min(14, this.survCfg.hungerThreshold || 16) || !this.findBestHungerFood();
    return healthOk && foodOk;
  }

  /**
   * Returns true ONLY if dedicated HP-healing supplies exist (Splash Health Pots, Drinkable Heal Pots, or Golden Apples).
   */
  hasCombatHealing() {
    return Boolean(this.findHealingPotion() || this.findDrinkableHealPotion() || this.findGoldenApple());
  }

  hasHealingSupplies() {
    return this.hasCombatHealing();
  }

  stopConsumption() {
    if (this.isConsuming) {
      try { this.bot.deactivateItem(); } catch (_) {}
      this.isConsuming = false;
      this.isDrinkingPotion = false;
    }
    if (this.bot) this.bot._isConsuming = false;
    this.isXpMending = false;
    this.pendingSplashPotion = null;
    this.pendingSplashIsBuff = false;
    this.pendingSplashKind = null;
    this.pendingSplashCreatedAt = 0;
    this.pendingSplashSettleTicks = 0;
    this.pendingSplashAimTicks = 0;
    this.pendingSplashEquipStarted = false;
    this.pendingWeaponRestore = false;
    this.activePotChainUntil = 0;
    this.retreatGapTicks = 0;
    this.pendingLosBlock = null;
    this.lowerShield();
  }
}

Object.assign(
  SurvivalModule.prototype,
  totemShieldMethods,
  potionsFoodMethods,
  kitManagerMethods
);

module.exports = { SurvivalModule, OFFHAND_SLOT, HOTBAR_START };
