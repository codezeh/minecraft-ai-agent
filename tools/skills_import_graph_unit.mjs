/**
 * W5.0 composite manifest / always_show / catalog 指纹基线。
 *
 * 锁定 18 个复合技能的注册顺序、等级、参数描述、超时和错误码，
 * 以及 SkillLibrary 的 always-show 精确名单。纯离线。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SKILL_NAMES, getSkill, validateRegistry } from '../src/agent/library/composite_registry.js';
import { SkillLibrary } from '../src/agent/library/skill_library.js';

const EXPECTED_MANIFEST_NAMES = [
  "collect",
  "follow",
  "pickup",
  "platform",
  "escape",
  "craft",
  "smelt",
  "store",
  "fetch",
  "eat",
  "mine",
  "farm",
  "fight",
  "build",
  "shelter",
  "obtain",
  "tool_tier",
  "first_night"
];
const EXPECTED_MANIFESTS = [
  {
    "name": "collect",
    "level": "flow",
    "params": {
      "block": "block",
      "count": "int 1..64 = 1",
      "radius": "int 4..128 = 48"
    },
    "timeoutMs": 480000,
    "codes": [
      "NO_TARGET",
      "NO_TOOL",
      "NO_PATH",
      "NO_REACH",
      "OUT_OF_REACH",
      "STUCK",
      "TIMEOUT",
      "INTERRUPTED"
    ]
  },
  {
    "name": "follow",
    "level": "flow",
    "params": {
      "player": "string",
      "distance": "int 1..16 = 3"
    },
    "timeoutMs": 1800000,
    "codes": [
      "NO_TARGET",
      "NO_PATH",
      "NO_REACH",
      "STUCK",
      "TIMEOUT",
      "INTERRUPTED"
    ]
  },
  {
    "name": "pickup",
    "level": "flow",
    "params": {
      "at": "pos?",
      "radius": "int 1..32 = 8"
    },
    "timeoutMs": 180000,
    "codes": [
      "NO_TARGET",
      "NO_PATH",
      "TIMEOUT",
      "INTERRUPTED"
    ]
  },
  {
    "name": "platform",
    "level": "flow",
    "params": {
      "item": "item",
      "at": "pos"
    },
    "timeoutMs": 600000,
    "codes": [
      "NO_ITEM",
      "NO_TARGET",
      "OCCUPIED",
      "OUT_OF_REACH",
      "NO_SUPPORT",
      "TIMEOUT",
      "INTERRUPTED"
    ]
  },
  {
    "name": "escape",
    "level": "flow",
    "params": {
      "timeoutMs": "int 1000..600000 = 120000"
    },
    "timeoutMs": 120000,
    "codes": [
      "NO_TARGET",
      "NO_TOOL",
      "STUCK",
      "NO_ITEM",
      "TIMEOUT",
      "INTERRUPTED"
    ]
  },
  {
    "name": "craft",
    "level": "flow",
    "params": {
      "item": "item",
      "count": "int 1..64 = 1"
    },
    "timeoutMs": 300000,
    "codes": [
      "NO_RECIPE",
      "NO_ITEM",
      "NO_WORKSTATION",
      "OUT_OF_REACH",
      "OCCUPIED",
      "TIMEOUT",
      "INTERRUPTED",
      "INTERNAL"
    ]
  },
  {
    "name": "smelt",
    "level": "flow",
    "params": {
      "input": "item",
      "count": "int 1..64 = 1",
      "fuel": "item?"
    },
    "timeoutMs": 600000,
    "codes": [
      "NO_ITEM",
      "NO_WORKSTATION",
      "NOT_READY",
      "INVENTORY_FULL",
      "OUT_OF_REACH",
      "OCCUPIED",
      "TIMEOUT",
      "INTERRUPTED",
      "INTERNAL"
    ]
  },
  {
    "name": "store",
    "level": "flow",
    "params": {
      "item": "item",
      "count": "int 1..64 = 1"
    },
    "timeoutMs": 180000,
    "codes": [
      "NO_TARGET",
      "NO_ITEM",
      "WINDOW_CLOSED",
      "INVENTORY_FULL",
      "OUT_OF_REACH",
      "TIMEOUT",
      "INTERRUPTED",
      "INTERNAL"
    ]
  },
  {
    "name": "fetch",
    "level": "flow",
    "params": {
      "item": "item",
      "count": "int 1..64 = 1"
    },
    "timeoutMs": 180000,
    "codes": [
      "NO_TARGET",
      "NO_ITEM",
      "WINDOW_CLOSED",
      "INVENTORY_FULL",
      "OUT_OF_REACH",
      "TIMEOUT",
      "INTERRUPTED",
      "INTERNAL"
    ]
  },
  {
    "name": "eat",
    "level": "flow",
    "params": {
      "food": "item?",
      "targetFood": "int 1..20 = 20"
    },
    "timeoutMs": 60000,
    "codes": [
      "NO_ITEM",
      "NOT_READY",
      "TIMEOUT",
      "INTERRUPTED",
      "INTERNAL"
    ]
  },
  {
    "name": "mine",
    "level": "flow",
    "params": {
      "ore": "string",
      "count": "int 1..64 = 1",
      "maxDepth": "int 1..128 = 64"
    },
    "timeoutMs": 480000,
    "codes": [
      "NO_TARGET",
      "NO_TOOL",
      "NOT_READY",
      "OUT_OF_REACH",
      "NO_PATH",
      "NO_FLOOR",
      "LIQUID_RISK",
      "TIMEOUT",
      "INTERRUPTED",
      "INTERNAL"
    ]
  },
  {
    "name": "farm",
    "level": "flow",
    "params": {
      "area": "area",
      "crop": "string?",
      "seed": "item?"
    },
    "timeoutMs": 240000,
    "codes": [
      "NO_TARGET",
      "NO_DATA",
      "NO_ITEM",
      "NO_TOOL",
      "NOT_READY",
      "OUT_OF_REACH",
      "OCCUPIED",
      "BLOCKED",
      "TIMEOUT",
      "INTERRUPTED",
      "INTERNAL"
    ]
  },
  {
    "name": "fight",
    "level": "flow",
    "params": {
      "target": "string",
      "maxKills": "int 1..16 = 1",
      "retreatHp": "int 1..20 = 8"
    },
    "timeoutMs": 180000,
    "codes": [
      "NO_TARGET",
      "OUT_OF_REACH",
      "NOT_READY",
      "BLOCKED",
      "TIMEOUT",
      "INTERRUPTED",
      "INTERNAL"
    ]
  },
  {
    "name": "build",
    "level": "flow",
    "params": {
      "blocks": "string",
      "radius": "int 1..16 = 8"
    },
    "timeoutMs": 900000,
    "codes": [
      "NO_ITEM",
      "NO_TARGET",
      "OCCUPIED",
      "NO_SUPPORT",
      "OUT_OF_REACH",
      "UNSAFE",
      "TIMEOUT",
      "INTERRUPTED",
      "INTERNAL"
    ]
  },
  {
    "name": "shelter",
    "level": "flow",
    "params": {
      "block": "string?",
      "size": "int 3..7 = 3",
      "floor": "string?"
    },
    "timeoutMs": 300000,
    "codes": [
      "NO_ITEM",
      "NO_TARGET",
      "NO_DATA",
      "NO_SUPPORT",
      "UNSAFE",
      "OUT_OF_REACH",
      "TIMEOUT",
      "INTERRUPTED",
      "INTERNAL"
    ]
  },
  {
    "name": "obtain",
    "level": "strat",
    "params": {
      "item": "string",
      "count": "int 1..256 = 1"
    },
    "timeoutMs": 600000,
    "codes": [
      "OK",
      "NO_ITEM",
      "NO_TARGET",
      "NO_RECIPE",
      "INTERRUPTED",
      "INTERNAL",
      "TIMEOUT"
    ]
  },
  {
    "name": "tool_tier",
    "level": "strat",
    "params": {
      "target": "string",
      "kinds": "string?"
    },
    "timeoutMs": 600000,
    "codes": [
      "OK",
      "NO_ITEM",
      "NO_TARGET",
      "INTERRUPTED",
      "INTERNAL"
    ]
  },
  {
    "name": "first_night",
    "level": "strat",
    "params": {
      "maxJobs": "int 1..40 = 12"
    },
    "timeoutMs": 1200000,
    "codes": [
      "OK",
      "NO_ITEM",
      "NO_TARGET",
      "NO_RECIPE",
      "NO_WORKSTATION",
      "INTERRUPTED",
      "INTERNAL",
      "TIMEOUT"
    ]
  }
];
const EXPECTED_ALWAYS_SHOW = [
  "skills.placeBlockWithoutBreaking",
  "skills.breakBlockAt",
  "skills.wait",
  "skills.surveyInventory",
  "skills.reportStatus",
  "skills.makeRoomForBot",
  "skills.surveyArea",
  "skills.planRoute",
  "skills.ensureNearbyBlock",
  "skills.checkItems",
  "skills.waitUntil"
];
const EXPECTED_CATALOG_HASH = '455442488f2f4ac602fee10d1328a4c8cce87c32376badb34c82204393b28807';
const EXPECTED_IMPORT_HASH = 'e7fb85becd53026b775200d53258cc5b34d77e5d7abcdb58e977d4f18492f853';
const HERE = dirname(fileURLToPath(import.meta.url));
const SKILLS_SOURCE = resolve(HERE, '..', 'src', 'agent', 'library', 'skills.js');

let pass = 0;
let fail = 0;
const ok = (name, evidence = '') => { pass++; console.log('PASS ' + name + ' ' + evidence); };
const bad = (name, actual) => { fail++; console.log('FAIL ' + name + ' ' + actual); };
const check = (name, condition, evidence = '', actual = null) => {
    if (condition) ok(name, evidence);
    else bad(name, actual ?? evidence);
};
const sameArray = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const digest = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

const registry = validateRegistry();
check('composite registry 启动校验通过', registry.ok, JSON.stringify(registry.problems ?? []));
const importLines = readFileSync(SKILLS_SOURCE, 'utf8').split(/\r?\n/).filter((line) => /^import\s/.test(line));
check('skills.js 顶层 import 行数量 = 35', importLines.length === 35, '实际 ' + importLines.length);
check('skills.js import graph sha256', digest(importLines.join(String.fromCharCode(10))) === EXPECTED_IMPORT_HASH, 'sha256 ' + digest(importLines.join(String.fromCharCode(10))));
check('18 个 manifest 名称与顺序', sameArray(SKILL_NAMES, EXPECTED_MANIFEST_NAMES), SKILL_NAMES.join(','));
check('registry 名称索引数量 = 18', registry.byName.size === 18, '实际 ' + registry.byName.size);

for (let i = 0; i < EXPECTED_MANIFESTS.length; i++) {
    const expected = EXPECTED_MANIFESTS[i];
    const actual = getSkill(EXPECTED_MANIFEST_NAMES[i])?.manifest ?? null;
    const normalized = actual ? {
        name: actual.name, level: actual.level, params: actual.params,
        timeoutMs: actual.timeoutMs, codes: actual.codes,
    } : null;
    check(
        'manifest ' + (i + 1) + ' ' + EXPECTED_MANIFEST_NAMES[i],
        sameJson(normalized, expected),
        'name/level/params/timeoutMs/codes',
        JSON.stringify(normalized)
    );
}

const lib = new SkillLibrary(null, null);
await lib.initSkillLibrary();
check('always_show_skills 名称与顺序', sameArray(lib.always_show_skills, EXPECTED_ALWAYS_SHOW), lib.always_show_skills.join(','));
check(
    'always_show 文档全部解析到',
    lib.always_show_skills.every((name) => typeof lib.always_show_skills_docs[name] === 'string' && lib.always_show_skills_docs[name].startsWith(name + String.fromCharCode(10))),
    'always_show 文档 ' + Object.keys(lib.always_show_skills_docs).length
);
check('catalog 条目数量 = 103', lib.skill_index.length === 103, '实际 ' + lib.skill_index.length);
check('catalog 文本 sha256', digest(lib.getSkillCatalog()) === EXPECTED_CATALOG_HASH, 'sha256 ' + digest(lib.getSkillCatalog()));

console.log('============================================');
console.log(fail === 0 ? 'ALL PASS: ' + pass + ' passed' : pass + ' passed, ' + fail + ' FAILED');
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
