'use strict';

const {
  BLAST_SHIELD_BLOCK_PRIORITY,
  COVER_BLOCK_PRIORITY,
  posKey,
  sameBlockPos,
  isAirLike,
  isNonNullAir
} = require('../constants');

const CRYSTAL_POWER = 6.0;
const ANCHOR_POWER = 5.0;

// Blast-resistant solid blocks ONLY (NEVER cobweb — cobwebs have empty boundingBox and don't block blast rays!)
const DEFENSE_BLOCK_PRIORITY = [
  ...BLAST_SHIELD_BLOCK_PRIORITY,
  ...COVER_BLOCK_PRIORITY.filter((b) => !BLAST_SHIELD_BLOCK_PRIORITY.includes(b))
];

function isCrystalEntity(entity) {
  if (!entity || !entity.isValid) return false;
  const name = String(entity.name || '').toLowerCase();
  const display = String(entity.displayName || '').toLowerCase();
  return name === 'end_crystal' || name === 'ender_crystal' || name === 'endercrystal' || display === 'end crystal';
}

const ARMOR_STATS = {
  netherite_helmet: { armor: 3, toughness: 3 },
  netherite_chestplate: { armor: 8, toughness: 3 },
  netherite_leggings: { armor: 6, toughness: 3 },
  netherite_boots: { armor: 3, toughness: 3 },
  diamond_helmet: { armor: 3, toughness: 2 },
  diamond_chestplate: { armor: 8, toughness: 2 },
  diamond_leggings: { armor: 6, toughness: 2 },
  diamond_boots: { armor: 3, toughness: 2 },
  iron_helmet: { armor: 2, toughness: 0 },
  iron_chestplate: { armor: 6, toughness: 0 },
  iron_leggings: { armor: 5, toughness: 0 },
  iron_boots: { armor: 2, toughness: 0 },
  turtle_helmet: { armor: 2, toughness: 0 },
  chainmail_helmet: { armor: 2, toughness: 0 },
  chainmail_chestplate: { armor: 5, toughness: 0 },
  chainmail_leggings: { armor: 4, toughness: 0 },
  chainmail_boots: { armor: 1, toughness: 0 },
  golden_helmet: { armor: 2, toughness: 0 },
  golden_chestplate: { armor: 5, toughness: 0 },
  golden_leggings: { armor: 3, toughness: 0 },
  golden_boots: { armor: 1, toughness: 0 },
  leather_helmet: { armor: 1, toughness: 0 },
  leather_chestplate: { armor: 3, toughness: 0 },
  leather_leggings: { armor: 2, toughness: 0 },
  leather_boots: { armor: 1, toughness: 0 }
};

const FACE_TO_DIRECTION = (face) => {
  if (!face) return 1;
  if (face.y < 0) return 0; // -Y (bottom)
  if (face.y > 0) return 1; // +Y (top)
  if (face.z < 0) return 2; // -Z (north)
  if (face.z > 0) return 3; // +Z (south)
  if (face.x < 0) return 4; // -X (west)
  if (face.x > 0) return 5; // +X (east)
  return 1;
};

const _botBlockPlaceSeq = new WeakMap();

/**
 * Synchronous, version-safe `block_place` packet sender for HT1 Crystal & Anchor PvP.
 * Avoids Mineflayer's async `bot.activateBlock` / `bot.placeBlock` internal `await bot.lookAt()`,
 * which overrides SmoothAimer top-face aiming and hangs 1–2 ticks while hotbar slots change.
 * Falls back cleanly to `bot.activateBlock` / `bot.placeBlock` in headless mock environments.
 */
function sendInstantBlockPlace(bot, targetBlockOrPos, faceVec, aimPos = null, options = {}) {
  if (!bot || !targetBlockOrPos) return false;
  const pos = targetBlockOrPos.position ? targetBlockOrPos.position : targetBlockOrPos;
  const dir = FACE_TO_DIRECTION(faceVec);

  if (bot._client && typeof bot._client.write === 'function') {
    const ver = String(bot.version || (bot._client && bot._client.version) || '');
    const major = parseInt(ver.split('.')[0], 10);
    const hand = major >= 26 ? 'main_hand' : 0;

    let cx = 0.5 + (faceVec ? faceVec.x * 0.5 : 0);
    let cy = 0.5 + (faceVec ? faceVec.y * 0.5 : 0.5);
    let cz = 0.5 + (faceVec ? faceVec.z * 0.5 : 0);
    if (aimPos && typeof aimPos.x === 'number') {
      cx = Math.max(0, Math.min(1, aimPos.x - pos.x));
      cy = Math.max(0, Math.min(1, aimPos.y - pos.y));
      cz = Math.max(0, Math.min(1, aimPos.z - pos.z));
    }

    const seq = ((_botBlockPlaceSeq.get(bot) || 0) + 1) & 0x7fffffff;
    _botBlockPlaceSeq.set(bot, seq);

    try {
      bot._client.write('block_place', {
        hand,
        location: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
        direction: dir,
        cursorX: cx,
        cursorY: cy,
        cursorZ: cz,
        insideBlock: false,
        worldBorderHit: false,
        sequence: seq
      });
      if (typeof bot.swingArm === 'function') {
        bot.swingArm('right');
      }
      return true;
    } catch (_) {
      // Fall through to high-level Mineflayer API
    }
  }

  const blockObj = targetBlockOrPos.position
    ? targetBlockOrPos
    : (typeof bot.blockAt === 'function' ? bot.blockAt(pos) : null);
  if (!blockObj) return false;

  if (options.preferActivate && typeof bot.activateBlock === 'function') {
    Promise.resolve(bot.activateBlock(blockObj, faceVec)).catch(() => {});
    return true;
  }
  if (typeof bot.placeBlock === 'function') {
    Promise.resolve(bot.placeBlock(blockObj, faceVec)).catch(() => {});
    return true;
  }
  if (typeof bot.activateBlock === 'function') {
    Promise.resolve(bot.activateBlock(blockObj, faceVec)).catch(() => {});
    return true;
  }
  return false;
}

module.exports = {
  CRYSTAL_POWER,
  ANCHOR_POWER,
  BLAST_SHIELD_BLOCK_PRIORITY,
  COVER_BLOCK_PRIORITY,
  DEFENSE_BLOCK_PRIORITY,
  ARMOR_STATS,
  posKey,
  sameBlockPos,
  isAirLike,
  isNonNullAir,
  isCrystalEntity,
  sendInstantBlockPlace
};
