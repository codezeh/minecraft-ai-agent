/**
 * 任务板热路径 **A/B 耗时对比**（P2 dao 收口用，**不是单测**）。
 *
 * 为什么不能只用 `board_dao_parity.mjs` 的两次数值：那两次是**两个进程、先后跑**，
 * 机器负载/热噪声会让"后跑的那个"系统性偏慢 —— 本仓历史上就因为这种对比
 * 得出过"优化了其实没优化"的结论。
 *
 * 做法：**同一个进程**里同时加载两个实现（迁移前 / 迁移后），各建一份**同构夹具**，
 * 然后**交替**测量（每轮换顺序），取各自中位数。这样两边吃的是同一台机器、同一时刻的
 * 抖动，差异只剩实现本身。
 *
 * 用法：
 *   node tools/board_dao_ab.mjs --before <abs path to 迁移前的 board_store.js> \
 *                              [--after <abs path to 现役 board_store.js>] [--rounds 11]
 *
 * 判据（任务书："性能不得退化"）：三条热路径的 A/B 差值都应在噪声内（|Δ| 小于约 10%）。
 * 若某条超过 10%，先看是不是语句被重复 prepare（迁移时最容易丢的就是"循环外 prepare"）。
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const argOf = (name, dflt = null) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const BEFORE = argOf('--before');
const AFTER = argOf('--after', join(process.cwd(), 'src/agent/library/board_store.js'));
const ROUNDS = Math.max(3, Number(argOf('--rounds', '11')) || 11);
const PER_ROUND = 120;
const T0 = 1_700_000_000_000;

if (!BEFORE) {
    console.log('用法：node tools/board_dao_ab.mjs --before <迁移前的 board_store.js 绝对路径>');
    process.exit(2);
}

const [before, after] = await Promise.all([
    import(pathToFileURL(BEFORE).href),
    import(pathToFileURL(AFTER).href),
]);

/** 一份同构夹具：N 张 ready 单（一部分缺物品领不到），外加 m 张已领到 `hb` 名下的单。 */
function fixture(S, tag) {
    const dir = mkdtempSync(join(tmpdir(), `p2ab-${tag}-`));
    const db = S.openBoard(join(dir, 'db')).db;
    for (let i = 0; i < 600; i++) {
        S.addJob(db, {
            skill: i % 7 === 0 ? 'craft' : 'mine',
            title: `${tag}-${i}`,
            priority: (i % 9) + 1,
            requires: i % 5 === 0 ? { items: ['iron_pickaxe'] } : null,
        }, { now: T0 + i });
    }
    const hb = [];
    for (let guard = 0; guard < 200 && hb.length < 40; guard++) {
        const got = S.claimFor(db, 'hb', { now: T0 + 1000, leaseMs: 3_600_000, items: [] });
        if (got) hb.push(got);
    }
    return { db, hb };
}

const A = fixture(before, 'before');
const B = fixture(after, 'after');
const NOW = T0 + 5_000_000;

/** 三条热路径（与 board_dao_parity 的口径一致：认领扫描 / 认领物品 / 租约续期）。 */
const paths = {
    'claim.scan': (S, f, i) => {
        const job = S.claimFor(f.db, `btn${i % 4}`, { now: NOW + i, leaseMs: 30_000, items: [] });
        if (job) S.release(f.db, job.id, `btn${i % 4}`, null, { now: NOW + i });
    },
    'claim.items': (S, f, i) => {
        const job = f.hb[i % f.hb.length];
        S.reserve(f.db, job.id, `btn${i % 4}`, ['block:1,64,1', 'block:2,64,2'], { now: NOW + i, ttlMs: 30_000 });
        S.release(f.db, job.id, `btn${i % 4}`, null, { now: NOW + i });
    },
    'lease.renew': (S, f, i) => S.heartbeat(f.db, f.hb[i % f.hb.length].id, 'hb', {
        now: NOW + i, progress: { count: 1, want: 99 },
    }),
};

const median = (xs) => {
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
};
const timeBlock = (S, f, path, offset) => {
    const t = process.hrtime.bigint();
    for (let i = 0; i < PER_ROUND; i++) paths[path](S, f, offset + i);
    return Number(process.hrtime.bigint() - t) / 1000 / PER_ROUND;
};

console.log(`A/B：before=${BEFORE}\n     after=${AFTER}\n     rounds=${ROUNDS} perRound=${PER_ROUND}`);
const result = {};
for (const path of Object.keys(paths)) {
    // 热身（两边都跑，避免 JIT 只偏袒先跑的一方）
    for (let i = 0; i < 40; i++) { paths[path](before, A, i); paths[path](after, B, i); }
    const sa = [];
    const sb = [];
    for (let r = 0; r < ROUNDS; r++) {
        // ★ 每轮**交替顺序**：抖动是系统性的（越跑越热/越忙），固定顺序会把偏差全算给一方
        if (r % 2 === 0) {
            sa.push(timeBlock(before, A, path, r * PER_ROUND));
            sb.push(timeBlock(after, B, path, r * PER_ROUND));
        } else {
            sb.push(timeBlock(after, B, path, r * PER_ROUND));
            sa.push(timeBlock(before, A, path, r * PER_ROUND));
        }
    }
    const ma = median(sa);
    const mb = median(sb);
    const delta = ((mb - ma) / ma) * 100;
    result[path] = { beforeUs: Number(ma.toFixed(2)), afterUs: Number(mb.toFixed(2)), deltaPct: Number(delta.toFixed(1)) };
    console.log(`  ${path.padEnd(13)} before ${ma.toFixed(2).padStart(8)} µs │ after ${mb.toFixed(2).padStart(8)} µs │ Δ ${(delta >= 0 ? '+' : '') + delta.toFixed(1)}%`);
}
A.db.close();
B.db.close();
console.log(`ABJSON ${JSON.stringify(result)}`);
