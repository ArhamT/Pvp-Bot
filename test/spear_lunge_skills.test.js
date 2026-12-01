'use strict';

const assert = require('assert');
const EventEmitter = require('events');
const { Vec3 } = require('vec3');

const {
  findLungeSpear,
  selectBestMace,
  canUseSpearLungePhysics,
  getRelativeApproachSpeed
} = require('../modules/combat/combat_utils');
const { SpearLungeSkill } = require('../modules/combat/spear_lunge');
const { LungeSwapSkill } = require('../modules/combat/lunge_swap');
const { LungeChargeMaceSkill } = require('../modules/combat/lunge_charge_mace');

function makeItem(name, slot, enchants = [], durabilityUsed = 0, maxDurability = 1561) {
  return {
    name,
    slot,
    maxDurability,
    durabilityUsed,
    enchants: enchants.map(([n, lvl]) => ({ name: n, lvl }))
  };
}

function createMockBot(overrides = {}) {
  const bot = new EventEmitter();
  bot.food = overrides.food !== undefined ? overrides.food : 20;
  bot.health = overrides.health !== undefined ? overrides.health : 20;
  bot.quickBarSlot = overrides.quickBarSlot !== undefined ? overrides.quickBarSlot : 0;
  bot.vehicle = overrides.vehicle || null;
  bot.controlStates = {};
  bot.setControlState = (k, v) => { bot.controlStates[k] = Boolean(v); };

  const slots = new Array(46).fill(null);
  const items = overrides.items || [
    makeItem('netherite_sword', 36, [['sharpness', 5]]),
    makeItem('diamond_spear', 37, [['lunge', 3]], 10, 1561),
    makeItem('mace', 38, [['density', 5]]),
    makeItem('mace', 39, [['breach', 4]]),
    makeItem('golden_apple', 40)
  ];
  for (const it of items) {
    slots[it.slot] = it;
  }

  bot.inventory = {
    hotbarStart: 36,
    slots,
    items: () => slots.filter(Boolean)
  };
  bot.heldItem = slots[36 + bot.quickBarSlot] || null;
  bot.slotHistory = [bot.quickBarSlot];
  bot.setQuickBarSlot = (idx) => {
    bot.quickBarSlot = idx;
    bot.heldItem = slots[36 + idx] || null;
    bot.slotHistory.push(idx);
  };

  bot.entity = {
    position: overrides.position ? overrides.position.clone() : new Vec3(0, 64, 0),
    velocity: overrides.velocity ? overrides.velocity.clone() : new Vec3(0, 0, 0),
    yaw: 0,
    pitch: 0,
    onGround: overrides.onGround !== undefined ? overrides.onGround : true,
    isInWater: Boolean(overrides.inWater),
    isInLava: Boolean(overrides.inLava),
    elytraFlying: Boolean(overrides.isGliding),
    vehicle: overrides.vehicle || null,
    metadata: {}
  };

  bot.blockAt = overrides.blockAt || (() => ({ name: 'air', boundingBox: 'empty' }));

  bot.attacks = [];
  bot.swings = [];
  bot.activateCount = 0;
  bot.deactivateCount = 0;
  bot.attack = (t) => { bot.attacks.push({ target: t, item: bot.heldItem && bot.heldItem.name, slot: bot.quickBarSlot }); };
  bot.swingArm = (hand) => { bot.swings.push({ hand, item: bot.heldItem && bot.heldItem.name, slot: bot.quickBarSlot }); };
  bot.activateItem = () => { bot.activateCount++; };
  bot.deactivateItem = () => { bot.deactivateCount++; };

  return bot;
}

function createMockAimer() {
  const calls = [];
  return {
    calls,
    getEyePosition() {
      return new Vec3(0, 65.62, 0);
    },
    stepTowardsAngles(yaw, pitch, opts) {
      calls.push({ yaw, pitch, opts });
      return { aligned: true, yawErrorDeg: 0, pitchErrorDeg: 0 };
    },
    stepTowardsEntity(target, opts) {
      calls.push({ target, opts });
      return { aligned: true, yawErrorDeg: 0, pitchErrorDeg: 0 };
    }
  };
}

function makeTarget(pos, vel = new Vec3(0, 0, 0)) {
  return {
    id: 99,
    isValid: true,
    position: pos.clone(),
    velocity: vel.clone(),
    width: 0.6,
    height: 1.8
  };
}

// =========================================================================
// 1. combat_utils tests
// =========================================================================
{
  const bot = createMockBot();
  const spear = findLungeSpear(bot, { minDurability: 10 });
  assert(spear && spear.lungeLevel === 3 && spear.hotbarIndex === 1, 'Should detect Lunge III spear in hotbar slot 1');

  const densityMace = selectBestMace(bot, { isAirborne: true, fallDistance: 2.0, maceEnchantPriority: 'auto' });
  assert.strictEqual(densityMace.hotbarIndex, 2, 'Airborne falling >=1.5b should select Density mace');

  const breachMace = selectBestMace(bot, { isAirborne: false, fallDistance: 0, maceEnchantPriority: 'auto' });
  assert.strictEqual(breachMace.hotbarIndex, 3, 'Grounded should select Breach mace');

  const target = makeTarget(new Vec3(0, 64, -6));
  bot.entity.velocity = new Vec3(0, 0, -0.30); // 6.0 blocks/sec toward -Z
  const relSpeed = getRelativeApproachSpeed(bot, target);
  assert(Math.abs(relSpeed - 6.0) < 0.01, `Expected ~6.0 b/s relative approach speed, got ${relSpeed}`);

  // Physics precondition failures
  assert.strictEqual(canUseSpearLungePhysics(createMockBot({ food: 5 })).reason, 'low_hunger');
  assert.strictEqual(canUseSpearLungePhysics(createMockBot({ inWater: true })).reason, 'in_water');
  assert.strictEqual(canUseSpearLungePhysics(createMockBot({ isGliding: true })).reason, 'gliding');
  assert.strictEqual(canUseSpearLungePhysics(createMockBot({ vehicle: { id: 1 } })).reason, 'riding');
}

// =========================================================================
// 2. SpearLungeSkill tests (gap-close, disengage, durability/hunger/abort)
// =========================================================================
{
  const bot = createMockBot({ quickBarSlot: 0 });
  const aimer = createMockAimer();
  const skill = new SpearLungeSkill(bot, { minHungerReserve: 8, minSpearDurability: 10, lungeCooldownMs: 1000 }, aimer);
  const target = makeTarget(new Vec3(0, 64, -6));

  assert.strictEqual(skill.start(target, { mode: 'GAP_CLOSE', now: 1000 }), true);
  // Tick 1: equips spear slot 1 (swapped = true -> MUST NOT jab on same tick!)
  skill.tick(target, { now: 1050 });
  assert.strictEqual(bot.quickBarSlot, 1);
  assert.strictEqual(bot.swings.length, 0, 'Must never swap and jab on the same tick');
  assert.strictEqual(aimer.calls[0].pitch, 0.0, 'Must aim horizontally (~0 rad) for max lunge impulse');

  // Tick 2 (100ms): Spear cooldown not yet charged -> holds spear without spamming
  skill.tick(target, { now: 1150 });
  assert.strictEqual(bot.swings.length, 0, 'Must wait for Spear attack cooldown before firing Lunge');

  // After 950ms charge -> fires lunge jab and completes
  skill.tick(target, { now: 2000 });
  assert.strictEqual(bot.swings.length, 1, 'Should jab once Spear cooldown is charged');
  assert.strictEqual(skill.isBusy(), false);

  // Cooldown gate
  assert.strictEqual(skill.canStart(target, { mode: 'GAP_CLOSE', now: 2500 }).reason, 'cooldown');

  // Durability safety floor gate
  const lowDurBot = createMockBot({
    items: [makeItem('diamond_spear', 37, [['lunge', 2]], 1556, 1561)] // remaining = 5 < 10
  });
  const lowDurSkill = new SpearLungeSkill(lowDurBot, { minSpearDurability: 10 }, aimer);
  assert.strictEqual(lowDurSkill.canStart(target, { mode: 'GAP_CLOSE' }).reason, 'no_lunge_spear');

  // Heavy knockback abort mid-lunge
  const kbBot = createMockBot({ quickBarSlot: 0 });
  const kbSkill = new SpearLungeSkill(kbBot, {}, aimer);
  assert.strictEqual(kbSkill.start(target, { mode: 'GAP_CLOSE', now: 5000 }), true);
  kbBot.entity.velocity = new Vec3(0, 0.2, 0.8); // knocked away from target at -Z
  kbSkill.tick(target, { now: 5050 });
  assert.strictEqual(kbSkill.isBusy(), false);
  assert.strictEqual(kbSkill.lastAbortReason, 'heavy_knockback');
}

// =========================================================================
// 3. LungeSwapSkill tests (Mobility Swap with Anchor + Spear Reach Swap)
// =========================================================================
{
  // Mobility Lunge Swap starting from high-cooldown Mace (slot 2) -> Anchor (slot 4) -> Spear (slot 1) -> Return Sword (slot 0)
  const bot = createMockBot({ quickBarSlot: 2 });
  const aimer = createMockAimer();
  const swap = new LungeSwapSkill(bot, { lungeSwapDelayTicks: 2 }, aimer);
  const target = makeTarget(new Vec3(0, 64, -7));

  assert.strictEqual(swap.startMobilitySwap(target, { now: 1000 }), true);
  assert.strictEqual(swap.state, 'ANCHOR_PRE', 'Holding high-cooldown mace should tap low-cooldown anchor first');

  swap.tick(target, { now: 1050 }); // taps anchor slot 4
  assert.strictEqual(bot.quickBarSlot, 4);
  swap.tick(target, { now: 1100 }); // equips spear slot 1 (1-tick settle + starts cooldown charge)
  assert.strictEqual(bot.quickBarSlot, 1);
  assert.strictEqual(bot.swings.length, 0);
  swap.tick(target, { now: 2050 }); // cooldown charged -> fires lunge jab -> SWAP_BACK_WAIT (2 ticks)
  assert.strictEqual(bot.swings.length, 1);
  swap.tick(target, { now: 2100 }); // wait tick 1
  assert.strictEqual(bot.quickBarSlot, 1);
  swap.tick(target, { now: 2150 }); // wait tick 2 -> swaps back to Sword (slot 0)
  assert.strictEqual(bot.quickBarSlot, 0, 'Should return to primary sword slot after lungeSwapDelayTicks');
  assert.strictEqual(swap.isBusy(), false);

  // Spear Reach Swap: rejects < 2.0b deadzone, succeeds at 3.8b
  const deadTarget = makeTarget(new Vec3(0, 64, -1.5));
  assert.strictEqual(swap.canStartReachSwap(deadTarget, { now: 3000 }).reason, 'deadzone');

  const reachTarget = makeTarget(new Vec3(0, 64, -3.8));
  assert.strictEqual(swap.startReachSwap(reachTarget, { now: 3000 }), true);
  swap.tick(reachTarget, { now: 3050 }); // equips spear slot 1
  assert.strictEqual(bot.quickBarSlot, 1);
  swap.tick(reachTarget, { now: 3950 }); // cooldown charged -> attacks target with spear
  assert.strictEqual(bot.attacks.length, 1);
  assert.strictEqual(bot.attacks[0].item, 'diamond_spear');
  swap.tick(reachTarget, { now: 4000 }); // delay tick 1
  swap.tick(reachTarget, { now: 4050 }); // swaps back to sword slot 0
  assert.strictEqual(bot.quickBarSlot, 0);
  assert.strictEqual(swap.isBusy(), false);
}

// =========================================================================
// 4. LungeChargeMaceSkill tests (Mode A: Jump-Lunge Insta-Slam + Mode B: Charge into Mace + Aborts)
// =========================================================================
{
  // Mode A: Jump-Lunge Insta-Slam (from +0.5b ledge or with Wind Charge)
  const bot = createMockBot({ quickBarSlot: 0, position: new Vec3(0, 64.5, 0) });
  const aimer = createMockAimer();
  const combo = new LungeChargeMaceSkill(bot, { maceEnchantPriority: 'auto' }, aimer);
  const target = makeTarget(new Vec3(0, 64, -3.5));

  assert.strictEqual(combo.start(target, { mode: 'JUMP_LUNGE_SLAM', now: 1000 }), true);
  combo.tick(target, { now: 1050 }); // equips spear
  assert.strictEqual(bot.quickBarSlot, 1);

  combo.tick(target, { now: 2050 }); // cooldown charged -> sets jump=true & fires synchronized lunge jab -> SLAM_AIRBORNE
  assert.strictEqual(bot.controlStates.jump, true);
  assert.strictEqual(combo.state, 'SLAM_AIRBORNE');

  // Simulate ascent to peakY = 66.0 (+2.0b), then descent to y = 64.3 (fallDistance = 1.7b >= 1.5b)
  bot.entity.onGround = false;
  bot.entity.position.y = 66.0;
  bot.entity.velocity.y = 0.05;
  combo.tick(target, { now: 2100 }); // apex -> pre-equips Density Mace (slot 2)
  assert.strictEqual(bot.quickBarSlot, 2, 'Should pre-equip Density Mace at apex');

  bot.entity.position.y = 64.3;
  bot.entity.position.z = -1.2; // within 3.3b smash reach
  bot.entity.velocity.y = -0.35;
  combo.tick(target, { now: 2150 }); // descending with 1.7b fall -> executes Density Mace smash!
  assert(bot.attacks.some((a) => a.item === 'mace' && a.slot === 2), 'Should execute Density Mace smash before landing');
  assert.strictEqual(combo.state, 'RECOVER');

  combo.tick(target, { now: 2200 }); // swaps back to primary sword (slot 0)
  assert.strictEqual(bot.quickBarSlot, 0);
  assert.strictEqual(combo.isBusy(), false);

  // Mode B: Lunge-Boosted Spear Charge into Mace Finish
  const botB = createMockBot({ quickBarSlot: 0 });
  const comboB = new LungeChargeMaceSkill(botB, { chargeUseWindCharge: false }, aimer);
  const targetB = makeTarget(new Vec3(0, 64, -6.5));

  assert.strictEqual(comboB.start(targetB, { mode: 'CHARGE_MACE_FINISH', now: 5000 }), true);
  comboB.tick(targetB, { now: 5050 }); // equips spear
  comboB.tick(targetB, { now: 6050 }); // cooldown charged -> fires horizontal lunge jab -> CHARGE_HOLD
  assert.strictEqual(comboB.state, 'CHARGE_HOLD');

  // High-speed approach: 6.0 blocks/sec (>= 5.1 b/s KB & >= 4.6 b/s damage thresholds)
  botB.entity.velocity = new Vec3(0, 0, -0.30);
  botB.entity.position.z = -3.0; // reachDist ~ 3.2b (inside 2.0..3.6b charge hit window)
  comboB.tick(targetB, { now: 6100 }); // activates spear charge
  assert.strictEqual(botB.activateCount, 1);
  assert.strictEqual(comboB.isChargingSpear, true);

  comboB.tick(targetB, { now: 6150 }); // chargeTick 1
  comboB.tick(targetB, { now: 6200 }); // chargeTick 2 -> charge registers, calls deactivateItem() -> MACE_FINISH
  assert.strictEqual(botB.deactivateCount, 1, 'Must call deactivateItem() immediately after charge registers');
  assert.strictEqual(comboB.state, 'MACE_FINISH');

  botB.entity.position.z = -4.2; // close-range grounded finish -> Breach Mace (slot 3)
  comboB.tick(targetB, { now: 6250 }); // equips Breach Mace (slot 3)
  assert.strictEqual(botB.quickBarSlot, 3);
  comboB.tick(targetB, { now: 6300 }); // attacks with Breach Mace -> RECOVER
  assert(botB.attacks.some((a) => a.item === 'mace' && a.slot === 3), 'Should finish with Breach Mace when grounded');
  comboB.tick(targetB, { now: 6350 }); // restores sword slot 0
  assert.strictEqual(botB.quickBarSlot, 0);
  assert.strictEqual(comboB.isBusy(), false);

  // Regression: CombatModule must NOT ping-pong slot back to sword while a spear skill is busy
  const { CombatModule } = require('../modules/combat');
  const combatBot = createMockBot({ quickBarSlot: 0 });
  const combat = new CombatModule(combatBot, { combat: { spearSkills: { lungeChargeMaceEnabled: false } } }, aimer);
  const cTarget = makeTarget(new Vec3(0, 64, -7.0));
  combat.tick(cTarget);
  assert.strictEqual(combat.isSpearSkillBusy(), true, 'CombatModule should engage spear skill at 7b');
  assert.strictEqual(combatBot.quickBarSlot, 1, 'CombatModule should hold spear slot without sword ping-pong');
  combat.tick(cTarget);
  assert.strictEqual(combatBot.quickBarSlot, 1, 'Tick 2 must stay on spear slot (no sword override!)');
  combat.releaseControl();

  // Abort condition: entering water mid-charge MUST call deactivateItem() and cancel cleanly
  const botW = createMockBot({ quickBarSlot: 1 });
  const comboW = new LungeChargeMaceSkill(botW, { chargeUseWindCharge: false }, aimer);
  const targetW = makeTarget(new Vec3(0, 64, -7.0));
  assert.strictEqual(comboW.start(targetW, { mode: 'CHARGE_MACE_FINISH', now: 9000 }), true);
  comboW.tick(targetW, { now: 9050 }); // already holding spear -> fires jab -> CHARGE_HOLD
  comboW.tick(targetW, { now: 9100 }); // starts charging (activateItem)
  assert.strictEqual(comboW.isChargingSpear, true);
  botW.entity.isInWater = true;
  comboW.tick(targetW, { now: 9150 });
  assert.strictEqual(botW.deactivateCount, 1, 'Water abort must call deactivateItem()');
  assert.strictEqual(comboW.isBusy(), false);
  assert.strictEqual(comboW.lastAbortReason, 'in_water');
}

console.log('ALL SPEAR LUNGE / LUNGE SWAP / LUNGE CHARGE MACE UNIT TESTS PASSED!');
