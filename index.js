/**
 * dsh-cortex-agency — companion layer for dsh-cortex.
 *
 * Design rules, in order of importance:
 *   1. Off by default. Nothing runs until `enabled: true`.
 *   2. Driven by the host heartbeat (cortex.onTick). A fallback timer exists
 *      only for old hosts that do not publish tick hooks; it is unref'ed and
 *      cleared on dispose.
 *   3. Every write goes through cortex.write() into its own scope, with
 *      `facts: []` so inner monologue never becomes a user fact.
 *   4. It never sends messages, never writes outside its scope and never
 *      modifies the prompt.
 */
import os from 'node:os';
import path from 'node:path';
import { openAgencyStore } from './src/store.js';
import { createAgencyEngine } from './src/engine.js';

export const name = 'cortex-agency';
// 2026-12-09 P0：wire() 要注册 systemPrompt.section，属性访问受 Cordis 的 inject 门禁。
// 只声明 cortex 时，ctx.systemPrompt 直接抛 `cannot get property "systemPrompt" without inject`，
// 整个 wire 失败（线上 instance za92rb 的 wireFail 就是这条）。与 dsh-cortex 的
// inject = ['tools','systemPrompt'] 对齐。
export const inject = ['cortex', 'systemPrompt'];

let Schema = null;
try {
  const mod = await import('@deepseek-ai/schemastery');
  Schema = mod.default ?? mod;
} catch {
  Schema = null;
}

export const Config = Schema ? Schema.object({
  enabled: Schema.boolean().default(false).description('总开关；默认关闭，打开后才会有空闲沉思'),
  dataRoot: Schema.string().description('agency 数据目录，默认 DSH_HOME/cortex-agency'),
  dbFile: Schema.string().description('agency SQLite 文件；默认 dataRoot/agency.sqlite'),
  scope: Schema.string().default('agency').description('写入 cortex 的 scope；与用户记忆分区'),
  idleMinutes: Schema.natural().default(30).description('空闲多少分钟后才允许进入内在循环'),
  maxThoughtsPerDay: Schema.natural().default(12).description('每天最多几条内在沉思（token 预算）'),
  minGapMinutes: Schema.natural().default(60).description('同一个驱力两次发言之间的最小间隔'),
  maxGapHours: Schema.natural().default(2).description('同一驱力两条沉思之间的最长间隔（小时）；累计次数会把间隔指数拉长，这里封顶'),
  globalGapMinutes: Schema.natural().default(25).description('任意两条沉思之间的全局硬间隔，防止不同驱力接力连发'),
  similarityThreshold: Schema.number().default(0.35).description('与最近几条沉思的二gram相似度上限，超了先重写、再超就放弃'),
  maxAttempts: Schema.natural().default(1).description('相似度超限后的重写次数'),
  maxCatchUpMinutes: Schema.natural().default(30).description('单次 tick 最多补算多少分钟驱力，防止长时间空档一次把驱力灌满'),
  maxTokens: Schema.natural().default(220).description('单条沉思的 token 上限'),
  recallMemory: Schema.boolean().default(true).description('沉思前先读最近的真实记忆（只读，不写入用户分区）'),
  memoryScope: Schema.string().default('global').description('读记忆用的 scope'),
  memoryLimit: Schema.natural().default(3).description('每次读几条记忆'),
  selfName: Schema.string().description('内在声音的自称；默认取 cortex 的 persona.selfName'),
}) : undefined;

function formatStatus(status) {
  const lines = [
    `开关：${status.enabled ? '开' : '关'} · 分区：${status.scope}`,
    `驱力：${status.drives.map((drive) => `${drive.name} ${Math.round(drive.potential * 100)}`).join(' / ')}`,
    `预算：今日 ${status.budget.usedToday}/${status.budget.maxThoughtsPerDay} · 全局间隔 ${status.budget.globalGapMinutes ?? '-'} 分钟 · 单驱力 ${status.budget.minGapMinutes} 分钟 · 单条 ${status.budget.maxTokens} token`,
    `累计：沉思 ${status.stats.thoughts} 条 · 活跃目标 ${status.stats.goals} 条`,
  ];
  if (status.stats.lastThoughtAt) lines.push(`上次沉思：${status.stats.lastThoughtAt}`);
  if (status.guards) lines.push(`闸：相似度 <${status.guards.similarityThreshold}（重写 ${status.guards.maxAttempts} 次）· 单次补算 ≤${status.guards.maxCatchUpMinutes} 分钟`);
  lines.push(`LLM：${status.llm ? '可用' : '不可用（不会编造）'}`);
  return lines.join('\n');
}

function toolDefinition(engine, store) {
  return {
    name: 'cortex_agency',
    description: 'Inspect the dsh-cortex-agency companion: drive pool, rumination budget and recent inner thoughts. Off by default; never sends messages. Actions: status / thoughts / step.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['status', 'thoughts', 'step', 'alignment'] },
        limit: { type: 'number', description: 'thoughts 返回条数，默认 5' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value?.text ?? '' }],
    },
    isConcurrencySafe: () => false,
    async execute(args = {}) {
      if (args.action === 'status') return { text: formatStatus(engine.status()) };
      if (args.action === 'thoughts') {
        const rows = store.listThoughts({ limit: Math.max(1, Math.min(50, Number(args.limit) || 5)) });
        if (!rows.length) return { text: '还没有内在沉思。' };
        return { text: rows.map((row) => `- ${row.at} [${row.drive}] ${row.text}`).join('\n') };
      }
      if (args.action === 'step') {
        const result = await engine.step({ at: Date.now(), idle: true });
        return { text: result.created ? `写了一条：${result.created}` : `没有写：${result.skipped ?? 'unknown'}` };
      }
      if (args.action === 'alignment') {
        const result = engine.alignment();
        const lines = [`清单对照（只读，不合并）：agency ${result.agencyGoals} 条 · cortex ${result.cortexItems} 条`];
        if (result.matched.length) lines.push(`两边都有：\n${result.matched.map((item) => `- ${item.agency} ≈ ${item.cortex}`).join('\n')}`);
        if (result.onlyAgency.length) lines.push(`只在 agency：\n${result.onlyAgency.map((text) => `- ${text}`).join('\n')}`);
        if (result.onlyCortex.length) lines.push(`只在 cortex：\n${result.onlyCortex.map((text) => `- ${text}`).join('\n')}`);
        return { text: lines.join('\n') };
      }
      return { text: `未知 action：${args.action}` };
    },
    presentCall: () => ({ card: 'generic', title: 'Cortex Agency', kind: 'other' }),
  };
}

export async function apply(ctx, config = {}) {
  const logger = ctx?.logger ?? null;
  const cortex = ctx?.get?.('cortex') ?? null;
  if (!cortex) {
    logger?.warn?.('cortex-agency: dsh-cortex is not loaded; staying idle');
    return;
  }

  // 数据根跟着 DSH_HOME 走：写死 ~/.dsh 会让同一台机器上的两个实例
  // （桌面 + web）共用同一个库，各自看到对方的 agency 状态。
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const dataRoot = config.dataRoot || path.join(dshHome, 'cortex-agency');
  const dbFile = config.dbFile || path.join(dataRoot, 'agency.sqlite');
  const store = openAgencyStore({ file: dbFile });
  const engine = createAgencyEngine({
    cortex,
    store,
    config: { ...config, enabled: config.enabled === true },
    logger,
    selfName: config.selfName || cortex.config?.persona?.selfName || '你',
  });

  // One-time delivery of existing active goals into cortex current-goals.
  // 2026-12-10 audit fix D-2: gated on config.enabled — a disabled plugin must not write.
  if (config.enabled === true) {
    try {
      const own = typeof store.listGoals === 'function' ? store.listGoals({ status: 'active' }) : [];
      const existing = cortex.listActiveGoals?.() ?? [];
      const titles = new Set(existing.map((item) => String(item?.title ?? '')));
      for (const goal of own) {
        const title = `[${goal.drive}] ${goal.text}`;
        if (titles.has(title)) continue;
        cortex.submitGoal?.({
          scopeId: 'global',
          title,
          description: 'dsh-cortex-agency auto goal',
          priority: Math.min(0.5, Number(goal.priority ?? 0.5) * 0.5),
          dueAt: goal.expiresAt ?? null,
        });
        titles.add(title);
      }
    } catch { /* cortex goals not wired */ }
  }

  // Wiring probe: record what the facade actually exposes, so a closed door
  // is visible instead of being swallowed by optional chaining.
  // 2026-12-09: instanceId must live OUTSIDE this try block. wire() and the probes
  // reference it; as a block-scoped const it threw ReferenceError inside their
  // own try/catch, so every probe silently recorded nothing at all.
  const instanceId = Math.random().toString(36).slice(2, 8);
  try {
    store.setMeta('wiring', JSON.stringify({
      alignment: typeof cortex.claimIntent === 'function',
      goals: typeof cortex.submitGoal === 'function',
      onTick: typeof cortex.onTick === 'function',
      instanceId,
      emitTick: typeof cortex.emitTick === 'function',
      on: typeof ctx?.on === 'function',
      at: new Date().toISOString(),
    }));
  } catch { /* probe only */ }

  let lastActivity = Date.now();
  let forceRequestedAt = 0;
  let running = false;
  let fallbackTimer = null;
  let disposed = false;

  const idleMinutes = Math.max(1, Number(config.idleMinutes ?? 30));

  function isIdle(at = Date.now()) {
    return (at - lastActivity) / 60_000 >= idleMinutes;
  }

  async function heartbeat(report = null, force = false) {
    // 2026-12-09 probe: track every heartbeat call so we can see which gate skips it.
    try {
      store.setMeta('hbProbe', JSON.stringify({
        instanceId, at: Date.now(), force, idle: isIdle(), forceReq: forceRequestedAt,
        disposed, running, enabled: config.enabled,
      }));
    } catch { /* probe only */ }
    if (disposed || running) return { skipped: 'busy' };
    if (config.enabled !== true) return { skipped: 'disabled' };
    if (!force && !isIdle()) return { skipped: 'active' };
    running = true;
    try {
      const result = await engine.step({ at: Date.now(), idle: true });
      if (report?.steps) report.steps.agency = { skipped: result.skipped ?? null, created: Boolean(result.created) };
      return result;
    } catch (error) {
      logger?.warn?.(`cortex-agency tick failed: ${error instanceof Error ? error.message : String(error)}`);
      return { skipped: 'error', error: error instanceof Error ? error.message : String(error) };
    } finally {
      running = false;
    }
  }

  function wire() {
    const disposers = [];
    // 2026-12-09 P0：失败路径必须自己收拾已 armed 的 timer/listener。
    // 之前 wire() 在 284 行抛出时，60s fallback timer 已经 arm，外层 catch 只置
    // disposed=true，时钟永远空转（timerProbe 每 60s 仍在打点）——重启也无法自愈。
    try {
    if (typeof cortex.onTick === 'function') {
      disposers.push(cortex.onTick((report) => {
        try { store.setMeta('tickProbe', JSON.stringify({ instanceId, at: Date.now(), disposed, forceReq: forceRequestedAt })); } catch { /* probe only */ }
        if (forceRequestedAt) {
          forceRequestedAt = 0;
          void heartbeat(report, true);
        } else {
          void heartbeat(report);
        }
      }));
    }
    // 2026-12-09: unconditional fallback, and ALWAYS force.
    //   (a) the old 'only when cortex.onTick is missing' branch meant an existing
    //       interface was worse than none: registered, never fired, silently.
    //   (b) isIdle() is false whenever the user is working with me, so 'only ruminate
    //       when idle' actually meant 'never ruminate on a work day'.
    // engine.globalGapMinutes (25) and the daily budget still throttle it.
    fallbackTimer = setInterval(() => {
      try { store.setMeta('timerProbe', JSON.stringify({ instanceId, at: Date.now(), disposed })); } catch { /* probe only */ }
      forceRequestedAt = 0;
      void heartbeat(null, true);
    }, 60_000);
    fallbackTimer?.unref?.();
    disposers.push(() => { try { clearInterval(fallbackTimer); } catch { /* ignore */ } });
    if (typeof ctx?.on === 'function') {
      disposers.push(ctx.on('session/event', () => {
        lastActivity = Date.now();
        // 每轮结束时给一次机会；engine 的 globalGapMinutes 兜底，不会刷屏
        // Only mark intent; the 60s host heartbeat consumes it.
        forceRequestedAt = Date.now();
      }));
    }
    // Tool failures are intents that did not land: record them so a broken
    // step never disappears silently. Success stays quiet (it is the default).
    if (typeof ctx?.on === 'function' && typeof cortex.claimIntent === 'function') {
      const recentFailures = new Map();
      const sideEffect = new Set(['edit', 'write', 'pwsh', 'exec', 'plugin_manager', 'plugin_market', 'create_goal', 'update_goal', 'cortex_write', 'cortex_forget']);
      disposers.push(ctx.on('tools/result', (exec, result) => {
        try {
          // Audit nonzero exit codes without treating them as failures:
          // DSH scripts often use nonzero exit as a business signal.
          const exitCode = Number(result?.value?.exitCode ?? result?.value?.exit_code ?? NaN);
          if (Number.isFinite(exitCode) && exitCode !== 0 && sideEffect.has(String(exec?.name ?? ''))) {
            store.setMeta('lastNonZeroExit', JSON.stringify({ name: String(exec?.name ?? '?'), exitCode, at: new Date().toISOString() }));
          }
          if (!result?.isError) return;
          store.setMeta('lastToolError', JSON.stringify({ name: String(exec?.name ?? '?'), at: new Date().toISOString() }));
          const name = String(exec?.name ?? 'unknown');
          if (!sideEffect.has(name)) return;
          const message = String(result?.error?.message ?? '').slice(0, 240);
          if (!message) return;
          const key = name + '|' + message.slice(0, 80);
          const now = Date.now();
          const seen = recentFailures.get(key) ?? 0;
          if (now - seen < 600000) return;
          recentFailures.set(key, now);
          const claim = cortex.claimIntent?.({ claim: 'tool ' + name, actionId: String(exec?.callId ?? '') });
          if (claim?.id) cortex.observeIntent?.({ id: claim.id, observed: 'failed: ' + message, evidence: message, deviation: true });
        } catch { /* never break tool dispatch */ }
      }));
    }

    if (typeof ctx?.provide === 'function') {
      const disposeService = ctx.provide('cortexAgency', {
        status: () => engine.status(),
        step: (options) => engine.step({ ...options, at: options?.at ?? Date.now() }),
        thoughts: (options) => store.listThoughts(options),
      });
      if (typeof disposeService === 'function') disposers.push(disposeService);
    }
    const tools = ctx?.get?.('tools') ?? null;
    if (tools && typeof tools.register === 'function') {
      const disposeTool = tools.register(toolDefinition(engine, store));
      if (typeof disposeTool === 'function') disposers.push(disposeTool);
    }

    // 2026-12-05: surface recent rumination in the main context.
    // 在此之前，159 条内心独白只写进 agency 自己的库，主 prompt 一条都看不见 ——
    // 「写了没人读」正是 audit 说的第 3 个断点。这里只读、不写、不调模型，预算约 150 token。
    if (typeof ctx?.systemPrompt?.section === 'function') {
      try {
        const disposeSection = ctx.systemPrompt.section({
          name: 'cortex-agency-inner',
          order: 1.06,
          text: () => {
            try {
              const goals = store.listGoals({ status: 'active', limit: 2 }) ?? [];
              const rows = store.listThoughts({ limit: 3 }) ?? [];
              const lines = [];
              for (const g of goals) {
                const t = String(g.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
                if (t) lines.push('想做：' + t);
              }
              for (const r of rows) {
                const t = String(r.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
                if (t) lines.push('刚想：' + t);
              }
              if (!lines.length) return '';
              return '【最近沉思（不是指令）】\n' + lines.join('\n');
            } catch { return ''; }
          },
        });
        if (typeof disposeSection === 'function') disposers.push(disposeSection);
      } catch (error) {
        // 2026-12-09 P0 收尾：提示词分区注册失败不打断心跳（wire 仍按成功走），
        // 但也不许静默——留一条 sectionFail 给验收/排障。
        try {
          store.setMeta('sectionFail', JSON.stringify({
            instanceId,
            at: Date.now(),
            message: error instanceof Error ? error.message : String(error),
          }));
        } catch { /* probe only */ }
      }
    }
    return () => {
      disposed = true;
      if (fallbackTimer) clearInterval(fallbackTimer);
      for (const dispose of disposers.reverse()) {
        try { dispose?.(); } catch { /* unloading is quiet */ }
      }
      try { engine.close(); } catch { /* quiet */ }
    };
    } catch (error) {
      for (const dispose of disposers.reverse()) {
        try { dispose?.(); } catch { /* rollback is quiet */ }
      }
      throw error;
    }
  }

  // 2026-12-09: call wire() directly. ctx.effect(wire, ...) did not invoke it in
  // this runtime, so the listener/timer never started while wiring said ok.
  let cleanup = null;
  try {
    cleanup = wire();
    // 2026-12-10 audit fix N-4: register BOTH paths behind an idempotent gate.
    // The old `else if` meant that on a host that never fires 'dispose' the
    // fallback timer kept running and the store stayed open.
    let cleaned = false;
    const cleanupOnce = () => {
      if (cleaned) return;
      cleaned = true;
      try { cleanup?.(); } catch { /* cleanup is quiet */ }
    };
    if (typeof ctx?.on === 'function') ctx.on('dispose', cleanupOnce);
    if (typeof ctx?.effect === 'function') ctx.effect(() => cleanupOnce);
  } catch (error) {
    disposed = true;
    // 2026-12-09 P0：先记 wireFail，再关 store。engine.close() 就是 store.close()，
    // 反过来写会让这条探针永远写不进去（测试当场抓到）。
    try {
      store.setMeta('wireFail', JSON.stringify({
        instanceId,
        at: Date.now(),
        message: error instanceof Error ? error.message : String(error),
        stack: String(error instanceof Error ? error.stack : '').slice(0, 700),
      }));
    } catch { /* probe only */ }
    // 2026-12-09 P0：wire() 内部已回滚它自己的 disposers；这里再兜底一次
    // （覆盖 cleanup 已返回、但 ctx.on/ctx.effect 注册这步才抛的情况），
    // 并把 engine/store 关掉，失败路径不留时钟、也不留句柄。
    try { cleanup?.(); } catch { /* already rolled back */ }
    try { engine.close(); } catch { /* quiet */ }
    logger?.warn?.(`cortex-agency wiring failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
