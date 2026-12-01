'use strict';

const { getAttackSpeed } = require('mineflayer-pvp');
const {
  SWORD_PRIORITY,
  AXE_PRIORITY,
  isSpearItem,
  sampleBodyHazards
} = require('../constants');
const {
  getEnchantmentLevel,
  getItemDurabilityInfo
} = require('../enchant_utils');
const {
  getHotbarStart,
  getInventoryItems,
  ensureItemHeld
} = require('../inventory_utils');

const ATTACK_SPEED_OVERRIDES = Object.freeze({
  mace: 0.6,
  trident: 1.1
});

const LOW_COOLDOWN_ANCHOR_NAMES = new Set([
  'wind_charge',
  'golden_apple',
  'enchanted_golden_apple',
  'cooked_beef',
  'golden_carrot',
  'cooked_porkchop',
  'bread',
  'cobblestone',
  'obsidian',
  'end_stone',
  'ender_pearl'
]);

const SPEAR_TIER_SCORE = Object.freeze({
  netherite_spear: 6,
  diamond_spear: 5,
  iron_spear: 4,
  golden_spear: 3,
  copper_spear: 2,
  stone_spear: 2,
  wooden_spear: 1
});

/**
 * Returns remaining durability (or Infinity if unbreakable / unknown max durability).
 */
function getRemainingDurability(bot, item) {
  if (!item) return 0;
  const regItem = bot && bot.registry && bot.registry.itemsByName && bot.registry.itemsByName[item.name];
  const fallbackMax = (regItem && typeof regItem.maxDurability === 'number') ? regItem.maxDurability : 0;
  const info = getItemDurabilityInfo(item, fallbackMax);
  if (!info || !info.valid || typeof info.remaining !== 'number') return Infinity;
  return info.remaining;
}

/**
 * Finds the best Lunge-enchanted `*_spear` in hotbar or main inventory whose remaining durability
 * is strictly above `minDurability`.
 */
function findLungeSpear(bot, opts = {}) {
  const minDurability = opts.minDurability !== undefined ? opts.minDurability : 8;
  const items = getInventoryItems(bot);
  const hotbarStart = getHotbarStart(bot);

  let best = null;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || !isSpearItem(item)) continue;
    const lungeLevel = getEnchantmentLevel(item, 'lunge');
    if (lungeLevel < 1) continue;

    const remaining = getRemainingDurability(bot, item);
    if (remaining < minDurability) continue;

    const inHotbar = item.slot >= hotbarStart && item.slot < hotbarStart + 9;
    const hotbarIndex = inHotbar ? (item.slot - hotbarStart) : -1;
    const tier = SPEAR_TIER_SCORE[item.name] || 1;
    // Prefer higher lunge level, then already-in-hotbar, then higher material tier
    const score = lungeLevel * 100 + (inHotbar ? 25 : 0) + tier * 2;
    if (!best || score > best.score) {
      best = { item, slot: item.slot, hotbarIndex, inHotbar, lungeLevel, remaining, score };
    }
  }
  return best;
}

/**
 * Finds the best `*_spear` (enchanted with Lunge or plain) above `minDurability`.
 */
function findBestSpear(bot, opts = {}) {
  const lunge = findLungeSpear(bot, opts);
  if (lunge) return lunge;

  const minDurability = opts.minDurability !== undefined ? opts.minDurability : 5;
  const items = getInventoryItems(bot);
  const hotbarStart = getHotbarStart(bot);
  let best = null;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || !isSpearItem(item)) continue;
    const remaining = getRemainingDurability(bot, item);
    if (remaining < minDurability) continue;
    const inHotbar = item.slot >= hotbarStart && item.slot < hotbarStart + 9;
    const hotbarIndex = inHotbar ? (item.slot - hotbarStart) : -1;
    const tier = SPEAR_TIER_SCORE[item.name] || 1;
    const score = (inHotbar ? 20 : 0) + tier * 3;
    if (!best || score > best.score) {
      best = { item, slot: item.slot, hotbarIndex, inHotbar, lungeLevel: 0, remaining, score };
    }
  }
  return best;
}

/**
 * Selects the optimal Mace from inventory/hotbar:
 * - Airborne & falling (`isAirborne && fallDistance >= 1.5`): prefers `density` (unless priority === 'breach')
 * - Grounded / low drop: prefers `breach` (unless priority === 'density')
 */
function selectBestMace(bot, opts = {}) {
  const isAirborne = Boolean(opts.isAirborne);
  const fallDistance = typeof opts.fallDistance === 'number' ? opts.fallDistance : 0;
  const priority = String(opts.maceEnchantPriority || 'auto').toLowerCase();
  const wantDensity = priority === 'density' || (priority !== 'breach' && isAirborne && fallDistance >= 1.5);

  const items = getInventoryItems(bot);
  const hotbarStart = getHotbarStart(bot);
  let best = null;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || item.name !== 'mace') continue;
    const inHotbar = item.slot >= hotbarStart && item.slot < hotbarStart + 9;
    const hotbarIndex = inHotbar ? (item.slot - hotbarStart) : -1;
    const density = getEnchantmentLevel(item, 'density');
    const breach = getEnchantmentLevel(item, 'breach');
    const windBurst = getEnchantmentLevel(item, 'wind_burst');

    const primaryScore = wantDensity
      ? (density * 30 + windBurst * 8 + breach * 4)
      : (breach * 30 + density * 6 + windBurst * 4);
    const score = primaryScore + (inHotbar ? 15 : 0) + 1;

    if (!best || score > best.score) {
      best = {
        item,
        slot: item.slot,
        hotbarIndex,
        inHotbar,
        density,
        breach,
        windBurst,
        kind: wantDensity && density > 0 ? 'density' : (breach > 0 ? 'breach' : 'plain'),
        score
      };
    }
  }
  return best;
}

/**
 * Finds the best primary melee return weapon (sword > axe > mace) in hotbar,
 * honoring `preferredSlot` when it holds a valid melee weapon.
 */
function findPrimaryWeaponSlot(bot, preferredSlot = -1) {
  if (!bot || !bot.inventory || !Array.isArray(bot.inventory.slots)) return -1;
  const hotbarStart = getHotbarStart(bot);

  if (preferredSlot >= 0 && preferredSlot < 9) {
    const prefItem = bot.inventory.slots[hotbarStart + preferredSlot];
    if (prefItem && (SWORD_PRIORITY.includes(prefItem.name) || AXE_PRIORITY.includes(prefItem.name) || prefItem.name === 'mace')) {
      return preferredSlot;
    }
  }

  for (let i = 0; i < SWORD_PRIORITY.length; i++) {
    for (let h = 0; h < 9; h++) {
      const it = bot.inventory.slots[hotbarStart + h];
      if (it && it.name === SWORD_PRIORITY[i]) return h;
    }
  }
  for (let i = 0; i < AXE_PRIORITY.length; i++) {
    for (let h = 0; h < 9; h++) {
      const it = bot.inventory.slots[hotbarStart + h];
      if (it && it.name === AXE_PRIORITY[i]) return h;
    }
  }
  for (let h = 0; h < 9; h++) {
    const it = bot.inventory.slots[hotbarStart + h];
    if (it && it.name === 'mace') return h;
  }
  return -1;
}

/**
 * Finds a low/no-cooldown anchor hotbar slot (food, wind charges, blocks, or empty slot)
 * to reset weapon cooldown posture before a Mobility Lunge Swap.
 */
function findLowCooldownAnchorSlot(bot, preferredSlot = -1, excludeSlot = -1) {
  if (!bot || !bot.inventory || !Array.isArray(bot.inventory.slots)) return -1;
  const hotbarStart = getHotbarStart(bot);

  if (preferredSlot >= 0 && preferredSlot < 9 && preferredSlot !== excludeSlot) {
    const it = bot.inventory.slots[hotbarStart + preferredSlot];
    if (!it || LOW_COOLDOWN_ANCHOR_NAMES.has(it.name)) return preferredSlot;
  }

  // Prefer food / wind_charge / utility, then empty slot
  let emptyFallback = -1;
  for (let h = 0; h < 9; h++) {
    if (h === excludeSlot) continue;
    const it = bot.inventory.slots[hotbarStart + h];
    if (!it) {
      if (emptyFallback === -1) emptyFallback = h;
      continue;
    }
    if (LOW_COOLDOWN_ANCHOR_NAMES.has(it.name)) return h;
  }
  return emptyFallback;
}

/**
 * Switches hotbar slot cleanly via `bot.setQuickBarSlot` (or promotes from main inventory via `ensureItemHeld`).
 * Returns `{ held, swapped, hotbarIndex }`.
 * Invariant: whenever `swapped === true`, callers MUST wait >= 1 tick before attacking/activating.
 */
function equipItemRecord(bot, record, preferredHotbarIndex = -1) {
  if (!bot || !record || !record.item) {
    return { held: false, swapped: false, hotbarIndex: -1 };
  }
  if (record.inHotbar && record.hotbarIndex >= 0 && record.hotbarIndex < 9) {
    const alreadyHeld = bot.quickBarSlot === record.hotbarIndex &&
      bot.heldItem &&
      bot.heldItem.name === record.item.name;
    if (alreadyHeld) {
      return { held: true, swapped: false, hotbarIndex: record.hotbarIndex };
    }
    if (typeof bot.setQuickBarSlot === 'function') {
      bot.setQuickBarSlot(record.hotbarIndex);
      return { held: true, swapped: true, hotbarIndex: record.hotbarIndex };
    }
  }

  // Item is in main inventory -> promote via non-blocking WeakMap-locked ensureItemHeld
  const eq = ensureItemHeld(bot, {
    item: record.item,
    inHotbar: false,
    hotbarIndex: preferredHotbarIndex >= 0 && preferredHotbarIndex < 9 ? preferredHotbarIndex : -1
  });
  return {
    held: Boolean(eq.held),
    swapped: Boolean(eq.swapped),
    hotbarIndex: typeof bot.quickBarSlot === 'number' ? bot.quickBarSlot : -1
  };
}

/**
 * Direct hotbar index switch (`0..8`) with anti-cheat 1-tick swap reporting.
 */
function switchHotbarSlot(bot, hotbarIndex) {
  if (!bot || hotbarIndex < 0 || hotbarIndex > 8 || typeof bot.setQuickBarSlot !== 'function') {
    return { held: false, swapped: false };
  }
  if (bot.quickBarSlot === hotbarIndex) {
    return { held: true, swapped: false };
  }
  bot.setQuickBarSlot(hotbarIndex);
  return { held: true, swapped: true };
}

/**
 * Computes exact 1.9+ attack cooldown duration in milliseconds for an item.
 */
function getWeaponAttackCooldownMs(item, defaultMs = 625) {
  if (!item || !item.name) return 250; // Bare hand / utility (4.0 attack speed)
  if (isSpearItem(item)) return 1000;  // MC 1.21.11+ spear baseline
  if (ATTACK_SPEED_OVERRIDES[item.name]) {
    return Math.round(1000 / ATTACK_SPEED_OVERRIDES[item.name]);
  }
  try {
    const speed = getAttackSpeed(item.name);
    if (typeof speed === 'number' && speed > 0) {
      return Math.round(1000 / speed);
    }
  } catch (_) {}
  return defaultMs;
}

function getCooldownRatio(lastSwingTime, item, now = Date.now()) {
  const cdMs = getWeaponAttackCooldownMs(item);
  if (cdMs <= 0) return 1.0;
  return Math.max(0, Math.min(1, (now - (lastSwingTime || 0)) / cdMs));
}

/**
 * Consolidates bot physics & hazard flags for fast, single-pass skill precondition and abort checks.
 */
function getEnvironmentState(bot) {
  if (!bot || !bot.entity) {
    return {
      onGround: false,
      inWater: false,
      inLava: false,
      inCobweb: false,
      isRiding: false,
      isGliding: false,
      food: 0,
      health: 0
    };
  }
  const haz = sampleBodyHazards(bot);
  const ent = bot.entity;
  const metaFlags = ent.metadata ? Number(ent.metadata[0] || 0) : 0;
  const isGliding = Boolean(ent.elytraFlying || ent.isGliding || (metaFlags & 0x80));
  const isRiding = Boolean(ent.vehicle || bot.vehicle);
  return {
    onGround: Boolean(ent.onGround),
    inWater: Boolean(haz.inWater),
    inLava: Boolean(haz.inLava),
    inCobweb: Boolean(haz.cobweb),
    isRiding,
    isGliding,
    food: typeof bot.food === 'number' ? bot.food : 20,
    health: typeof bot.health === 'number' ? bot.health : 20
  };
}

/**
 * Checks whether MC 1.21.11+ Spear Lunge preconditions are satisfied:
 * `food >= max(6, minHungerReserve)`, not in water/lava, not riding, not gliding with Elytra.
 */
function canUseSpearLungePhysics(bot, opts = {}) {
  const env = getEnvironmentState(bot);
  const minFood = Math.max(6, opts.minHungerReserve !== undefined ? opts.minHungerReserve : 6);
  if (env.food < minFood) return { ok: false, reason: 'low_hunger', env };
  if (env.inWater) return { ok: false, reason: 'in_water', env };
  if (env.inLava) return { ok: false, reason: 'in_lava', env };
  if (env.isRiding) return { ok: false, reason: 'riding', env };
  if (env.isGliding) return { ok: false, reason: 'gliding', env };
  return { ok: true, reason: null, env };
}

/**
 * Computes exact 3D eye-to-target-AABB closest-point reach distance in blocks.
 */
function getReachDistance(bot, target) {
  if (!bot || !bot.entity || !bot.entity.position || !target || !target.position) return Infinity;
  const eyeX = bot.entity.position.x;
  const eyeY = bot.entity.position.y + 1.62;
  const eyeZ = bot.entity.position.z;

  const halfW = (typeof target.width === 'number' && target.width > 0) ? target.width * 0.5 : 0.3;
  const height = (typeof target.height === 'number' && target.height > 0) ? target.height : 1.8;

  const cx = Math.max(target.position.x - halfW, Math.min(eyeX, target.position.x + halfW));
  const cy = Math.max(target.position.y, Math.min(eyeY, target.position.y + height));
  const cz = Math.max(target.position.z - halfW, Math.min(eyeZ, target.position.z + halfW));

  const dx = eyeX - cx;
  const dy = eyeY - cy;
  const dz = eyeZ - cz;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/**
 * Computes relative closing speed along the bot -> target direction vector in **blocks/second**
 * (Mineflayer velocity is in blocks/tick at 20 TPS, so `* 20`).
 */
function getRelativeApproachSpeed(bot, target) {
  if (!bot || !bot.entity || !bot.entity.position || !target || !target.position) return 0;
  const dx = target.position.x - bot.entity.position.x;
  const dy = target.position.y - bot.entity.position.y;
  const dz = target.position.z - bot.entity.position.z;
  const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (len < 1e-4) return 0;

  const bv = bot.entity.velocity || { x: 0, y: 0, z: 0 };
  const tv = target.velocity || { x: 0, y: 0, z: 0 };
  const rvx = (bv.x || 0) - (tv.x || 0);
  const rvy = (bv.y || 0) - (tv.y || 0);
  const rvz = (bv.z || 0) - (tv.z || 0);

  const closingPerTick = (rvx * dx + rvy * dy + rvz * dz) / len;
  return closingPerTick * 20.0;
}

/**
 * Detects whether the bot just received heavy knockback (e.g. sudden strong impulse opposing approach
 * or high velocity spike) to cleanly abort fragile multi-tick combos.
 */
function hasHeavyKnockback(bot, target = null, thresholdPerTick = 0.55) {
  if (!bot || !bot.entity || !bot.entity.velocity) return false;
  const v = bot.entity.velocity;
  const horiz = Math.hypot(v.x || 0, v.z || 0);
  if (horiz < thresholdPerTick) return false;
  if (!target || !target.position || !bot.entity.position) return horiz >= thresholdPerTick * 1.2;

  const dx = target.position.x - bot.entity.position.x;
  const dz = target.position.z - bot.entity.position.z;
  const len = Math.hypot(dx, dz);
  if (len < 1e-4) return false;
  // Negative dot product means being knocked AWAY from the target
  const dot = ((v.x || 0) * dx + (v.z || 0) * dz) / len;
  return dot <= -thresholdPerTick;
}

module.exports = {
  LOW_COOLDOWN_ANCHOR_NAMES,
  getRemainingDurability,
  findLungeSpear,
  findBestSpear,
  selectBestMace,
  findPrimaryWeaponSlot,
  findLowCooldownAnchorSlot,
  equipItemRecord,
  switchHotbarSlot,
  getWeaponAttackCooldownMs,
  getCooldownRatio,
  getEnvironmentState,
  canUseSpearLungePhysics,
  getReachDistance,
  getRelativeApproachSpeed,
  hasHeavyKnockback
};
