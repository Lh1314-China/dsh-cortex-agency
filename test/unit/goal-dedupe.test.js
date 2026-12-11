/**
 * P4：agency 往 cortex 投目标要查重。
 *
 * 原来每天重新投同一模板（`[curiosity] 把还没想明白的那件事，多看一层。`），
 * agency 自己的 24h 过期一过就再投一次；cortex 的 goals 没有查重，
 * 于是「当前目标」里一天多 4 条同文，20 条上限被自己的回声占满。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openAgencyStore } from '../../src/store.js';
import { createAgencyEngine } from '../../src/engine.js';

function fakeCortex(activeTitles = []) {
  const submitted = [];
  return {
    submitted,
    config: { persona: { selfName: '汐儿' } },
    self: () => null,
    write: (input) => ({ trace: { id: `trc_${input?.title ?? 'x'}` } }),
    search: () => ({ items: [] }),
    // 真实的 cortex 会把投进去的目标列出来；假体也必须是这样，
    // 否则「第二次投递会被查重拦下」根本无从发生。
    listActiveGoals: () => [...activeTitles, ...submitted.map((g) => g.title)].map((title) => ({ title })),
    submitGoal: (input) => { submitted.push(input); return { id: `gol_${submitted.length}` }; },
    llm: { available: () => false, complete: async () => '' },
  };
}

const DRIVES = [
  { id: 'curiosity', name: '好奇', potential: 1, threshold: 0.6, fillPerMin: 0.004, release: 0.3 },
  { id: 'connection', name: '联结', potential: 1, threshold: 0.6, fillPerMin: 0.003, release: 0.3 },
  { id: 'order', name: '安定', potential: 1, threshold: 0.6, fillPerMin: 0.005, release: 0.4 },
  { id: 'expression', name: '表达', potential: 1, threshold: 0.6, fillPerMin: 0.0035, release: 0.3 },
];

function makeEngine({ activeTitles = [], maxThoughtsPerDay = 0 } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cortex-agency-dedupe-'));
  const store = openAgencyStore({ file: path.join(dir, 'agency.sqlite') });
  store.saveDrives(DRIVES, new Date().toISOString());
  const cortex = fakeCortex(activeTitles);
  const engine = createAgencyEngine({
    cortex,
    store,
    config: {
      enabled: true,
      scope: 'agency',
      maxThoughtsPerDay, // 默认 0：只测目标投递，不跑沉思
      minGapMinutes: 0,
      globalGapMinutes: 0,
      recallMemory: false,
      maxCatchUpMinutes: 30,
    },
  });
  return { dir, store, engine, cortex };
}

test('同一模板目标不会重复投进 cortex', async () => {
  const { dir, store, engine, cortex } = makeEngine();
  try {
    const t0 = Date.now();
    await engine.step({ at: t0, idle: true });
    const first = cortex.submitted.length;
    assert.ok(first >= 1, '第一次应当投目标');

    // 25 小时后再跑：agency 自己的 24h 过期已过（activeGoalFor=false），会再次尝试投递
    await engine.step({ at: t0 + 25 * 3_600_000, idle: true });
    const second = cortex.submitted.length;

    const titles = cortex.submitted.map((g) => g.title);
    const dup = titles.filter((t, i) => titles.indexOf(t) !== i);
    assert.deepEqual(dup, [], `不应出现重复标题，实际重复：${dup.join(' | ')}`);
    assert.equal(second, first, '第二轮的投递应当被 listActiveGoals 查重拦下');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cortex 里已有同名目标时，一开始就不投', async () => {
  const { dir, store, engine, cortex } = makeEngine({
    activeTitles: ['[curiosity] 把还没想明白的那件事，多看一层。'],
  });
  try {
    await engine.step({ at: Date.now(), idle: true });
    const curiosity = cortex.submitted.filter((g) => String(g.title).startsWith('[curiosity]'));
    assert.equal(curiosity.length, 0, '已有同名目标就不该再投');
    // 其它驱力不受影响
    assert.ok(cortex.submitted.length >= 1, '别的驱力仍应投递');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('沉思待办投递时带 48h due', async () => {
  const { dir, store, engine, cortex } = makeEngine({ maxThoughtsPerDay: 3 });
  try {
    // 用一份能解析出「待办：…」的沉思文本
    cortex.llm.available = () => true;
    cortex.llm.complete = async () => '夜里翻到一条旧记录，停在那儿看了很久。\n待办：把 12-03 那三条时间线并排写成一页';
    const at = Date.now();
    const result = await engine.step({ at, idle: true, auto: true });
    assert.ok(result.created, `应当产出一条沉思，实际 skipped=${result.skipped}`);
    const todo = cortex.submitted.find((g) => String(g.description) === 'from rumination');
    assert.ok(todo, '应当把待办投成目标');
    assert.ok(todo.dueAt, '沉思待办必须带 dueAt（否则永远 active）');
    const hours = (Date.parse(todo.dueAt) - at) / 3_600_000;
    assert.ok(Math.abs(hours - 48) < 0.1, `due 应当是 +48h，实际 ${hours.toFixed(1)}h`);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
