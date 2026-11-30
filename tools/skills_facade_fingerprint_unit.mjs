/**
 * W5.0 skills facade / catalog 指纹基线。
 *
 * 目的：在迁移 skills.js 前冻结模型可见面，任何导出名、文档名或 JSDoc 顺序变化都必须显式更新本快照。
 * 纯离线：不启动 bot、不读 map、不访问网络。
 */
import { createHash } from 'node:crypto';
import * as skills from '../src/agent/library/skills.js';
import { getSkillDocs } from '../src/agent/library/index.js';

const EXPECTED_SKILL_KEYS = [
  "WAREHOUSE",
  "activateNearestBlock",
  "attackEntity",
  "attackNearest",
  "avoidEnemies",
  "breakBlockAt",
  "buildFromSchematic",
  "buildHouse",
  "buildMovements",
  "buildStorageRoom",
  "buildStorageWarehouse",
  "canClimbHere",
  "canReach",
  "checkItems",
  "checkLoadout",
  "checkWindow",
  "clearNearestFurnace",
  "clearTask",
  "climbLadder",
  "collectBlock",
  "consume",
  "craftRecipe",
  "createStorageChests",
  "defendSelf",
  "describeSchematic",
  "digDown",
  "digTunnel",
  "discard",
  "ensureNearbyBlock",
  "equip",
  "eyePosition",
  "facingName",
  "fillAreaSafely",
  "fillRoomWithChests",
  "findBuildingSite",
  "findFlatBuildingSpot",
  "findItemInStorage",
  "findStorageSite",
  "followEntity",
  "furnaceStatus",
  "giveToPlayer",
  "goToBed",
  "goToGoal",
  "goToNearestBlock",
  "goToNearestEntity",
  "goToPlayer",
  "goToPosition",
  "goToSurface",
  "guardInventory",
  "isSafeHere",
  "levelGround",
  "listBlueprints",
  "listKnownSites",
  "listStorage",
  "loadFurnace",
  "log",
  "makeRoomForBot",
  "markDanger",
  "modesIsOn",
  "modesPause",
  "modesUnpause",
  "moveAway",
  "moveAwayFromEntity",
  "pickupNearbyItems",
  "placeBlock",
  "placeBlockWithoutBreaking",
  "planMaterials",
  "planRoute",
  "planTreeChop",
  "prepareBuildingSite",
  "prepareForBuilding",
  "putInChest",
  "reachDistanceTo",
  "recordDeath",
  "recordTaskProgress",
  "recoverDeathItems",
  "reportStatus",
  "resetHazardCache",
  "resumeTask",
  "scanTreeAt",
  "setupStorage",
  "showVillagerTrades",
  "smeltItem",
  "stay",
  "storeItem",
  "surveyArea",
  "surveyInventory",
  "takeFromChest",
  "takeFromFurnace",
  "tidyInventory",
  "tillAndSow",
  "tradeWithVillager",
  "useDoor",
  "useToolOn",
  "useToolOnBlock",
  "verifyChest",
  "viewChest",
  "wait",
  "waitForSmelt",
  "waitUntil"
];
const EXPECTED_DOC_NAMES = [
  "skills.activateNearestBlock",
  "skills.attackEntity",
  "skills.attackNearest",
  "skills.avoidEnemies",
  "skills.breakBlockAt",
  "skills.buildFromSchematic",
  "skills.buildHouse",
  "skills.buildStorageRoom",
  "skills.buildStorageWarehouse",
  "skills.canClimbHere",
  "skills.checkItems",
  "skills.checkLoadout",
  "skills.clearNearestFurnace",
  "skills.clearTask",
  "skills.climbLadder",
  "skills.collectBlock",
  "skills.consume",
  "skills.craftRecipe",
  "skills.createStorageChests",
  "skills.defendSelf",
  "skills.describeSchematic",
  "skills.digDown",
  "skills.digTunnel",
  "skills.discard",
  "skills.ensureNearbyBlock",
  "skills.equip",
  "skills.fillAreaSafely",
  "skills.fillRoomWithChests",
  "skills.findBuildingSite",
  "skills.findFlatBuildingSpot",
  "skills.findItemInStorage",
  "skills.findStorageSite",
  "skills.followEntity",
  "skills.furnaceStatus",
  "skills.giveToPlayer",
  "skills.goToBed",
  "skills.goToGoal",
  "skills.goToNearestBlock",
  "skills.goToNearestEntity",
  "skills.goToPlayer",
  "skills.goToPosition",
  "skills.goToSurface",
  "skills.guardInventory",
  "skills.isSafeHere",
  "skills.levelGround",
  "skills.listBlueprints",
  "skills.listKnownSites",
  "skills.listStorage",
  "skills.loadFurnace",
  "skills.makeRoomForBot",
  "skills.markDanger",
  "skills.moveAway",
  "skills.moveAwayFromEntity",
  "skills.pickupNearbyItems",
  "skills.placeBlock",
  "skills.placeBlockWithoutBreaking",
  "skills.planMaterials",
  "skills.planRoute",
  "skills.planTreeChop",
  "skills.prepareBuildingSite",
  "skills.prepareForBuilding",
  "skills.putInChest",
  "skills.recordTaskProgress",
  "skills.recoverDeathItems",
  "skills.reportStatus",
  "skills.resumeTask",
  "skills.scanTreeAt",
  "skills.setupStorage",
  "skills.showVillagerTrades",
  "skills.smeltItem",
  "skills.stay",
  "skills.storeItem",
  "skills.surveyArea",
  "skills.surveyInventory",
  "skills.takeFromChest",
  "skills.takeFromFurnace",
  "skills.tidyInventory",
  "skills.tillAndSow",
  "skills.tradeWithVillager",
  "skills.useDoor",
  "skills.useToolOn",
  "skills.useToolOnBlock",
  "skills.verifyChest",
  "skills.viewChest",
  "skills.wait",
  "skills.waitForSmelt",
  "skills.waitUntil",
  "world.getBiomeName",
  "world.getBlockAtPosition",
  "world.getCraftableItems",
  "world.getFirstBlockAboveHead",
  "world.getInventoryCounts",
  "world.getNearbyBlockTypes",
  "world.getNearbyEntityTypes",
  "world.getNearbyPlayerNames",
  "world.getNearestBlock",
  "world.getNearestBlocks",
  "world.getNearestBlocksWhere",
  "world.getNearestFreeSpace",
  "world.getPosition",
  "world.getSurroundingBlocks",
  "world.isClearPath",
  "world.isEntityType"
];
const EXPECTED_DOCS_HASH = '7f83c079693933b18c10b525ea64fd26ab3873aa140b887afc4c929912d0c6b3';

let pass = 0;
let fail = 0;
const ok = (name, evidence = '') => { pass++; console.log('PASS ' + name + ' ' + evidence); };
const bad = (name, actual) => { fail++; console.log('FAIL ' + name + ' ' + actual); };
const check = (name, condition, evidence = '', actual = null) => {
    if (condition) ok(name, evidence);
    else bad(name, actual ?? evidence);
};
const sameArray = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const firstDiff = (a, b) => {
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i++) if (a[i] !== b[i]) return JSON.stringify({ index: i, expected: b[i], actual: a[i] });
    return '';
};
const digest = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

const actualSkillKeys = Object.keys(skills);
const actualDocs = getSkillDocs();
const actualDocNames = actualDocs.map((doc) => doc.split(String.fromCharCode(10), 1)[0]);

check(
    'skills 导出键序与集合（100 个键）',
    sameArray(actualSkillKeys, EXPECTED_SKILL_KEYS),
    '导出数量 ' + actualSkillKeys.length,
    firstDiff(actualSkillKeys, EXPECTED_SKILL_KEYS)
);
check(
    'skills 函数导出数量 = 99',
    Object.values(skills).filter((v) => typeof v === 'function').length === 99,
    '函数导出数量 ' + Object.values(skills).filter((v) => typeof v === 'function').length
);
check(
    'skills 非函数导出仅 WAREHOUSE',
    sameArray(Object.keys(skills).filter((k) => typeof skills[k] !== 'function'), ['WAREHOUSE']),
    '非函数导出 ' + JSON.stringify(Object.keys(skills).filter((k) => typeof skills[k] !== 'function'))
);
check(
    'getSkillDocs 名称与顺序（103 条）',
    sameArray(actualDocNames, EXPECTED_DOC_NAMES),
    '文档数量 ' + actualDocNames.length,
    firstDiff(actualDocNames, EXPECTED_DOC_NAMES)
);
check(
    'getSkillDocs 名称唯一',
    new Set(actualDocNames).size === actualDocNames.length,
    '唯一数量 ' + new Set(actualDocNames).size
);
check(
    'getSkillDocs 全文 sha256',
    digest(actualDocs.join(String.fromCharCode(10))) === EXPECTED_DOCS_HASH,
    'sha256 ' + digest(actualDocs.join(String.fromCharCode(10)))
);

console.log('============================================');
console.log(fail === 0 ? 'ALL PASS: ' + pass + ' passed' : pass + ' passed, ' + fail + ' FAILED');
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
