/**
 * P0: Cordis gates service properties behind `inject`.
 * The agency plugin registers a systemPrompt section, so it must declare
 * `systemPrompt` in inject; otherwise `ctx.systemPrompt` throws inside wire().
 *
 * This test emulates the gate with a Proxy: declared services resolve,
 * undeclared service properties throw. It also asserts the fallback timer
 * stays armed after a successful wire (and, on the failure path, is cleaned up).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, inject } from '../../index.js';
import { openAgencyStore } from '../../src/store.js';

function createGatedContext(services, declared, { throwOn = null } = {}) {
  const handlers = new Map();
  const target = {
    logger: { warn() {}, info() {}, debug() {} },
    get: (name) => services[name] ?? null,
    on: (event, fn) => {
      if (event === throwOn) throw new Error(`listener "${event}" rejected`);
      handlers.set(event, fn);
      return () => handlers.delete(event);
    },
    provide: () => () => {},
    effect: () => () => {},
  };
  const ctx = new Proxy(target, {
    get(obj, prop) {
      if (prop in obj) return obj[prop];
      if (declared.includes(prop)) return services[prop];
      throw new Error(`cannot get property "${String(prop)}" without inject`);
    },
  });
  return { ctx, dispose: () => handlers.get('dispose')?.(), handlers };
}

test('apply declares systemPrompt and keeps the fallback timer alive', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cortex-agency-wire-'));
  const file = path.join(dir, 'agency.sqlite');
  let sectionCalls = 0;
  const services = {
    cortex: {
      config: { persona: { selfName: '汐儿' } },
      write: () => ({}),
      listActiveGoals: () => [],
      submitGoal: () => ({}),
    },
    systemPrompt: {
      section: () => {
        sectionCalls += 1;
        return () => {};
      },
    },
  };
  const declared = Array.isArray(inject) ? inject : [];
  const { ctx, dispose } = createGatedContext(services, declared);
  try {
    await apply(ctx, { enabled: false, dataRoot: dir, dbFile: file, scope: 'agency' });

    const probe = openAgencyStore({ file });
    const fail = probe.getMeta('wireFail');
    const before = probe.getMeta('timerProbe');
    probe.close();

    assert.equal(fail, null, `wire must not fail, got: ${fail}`);
    assert.equal(sectionCalls, 1, 'systemPrompt.section must be registered');
    assert.equal(before, null, 'fallback timer must not fire before the first interval');

    t.mock.timers.tick(60_000);
    const probe2 = openAgencyStore({ file });
    const timer = JSON.parse(probe2.getMeta('timerProbe') ?? '{}');
    probe2.close();
    assert.equal(timer.disposed, false, 'fallback timer must stay alive after a successful wire');
  } finally {
    try { dispose(); } catch { /* already rolled back on the failure path */ }
    try { t.mock.timers.reset(); } catch { /* noop */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* windows may keep the db handle on the red path */ }
  }
});

test('a throw after the timer is armed still clears the timer', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cortex-agency-wire-fail-'));
  const file = path.join(dir, 'agency.sqlite');
  const services = {
    cortex: {
      config: { persona: { selfName: '汐儿' } },
      write: () => ({}),
      listActiveGoals: () => [],
      submitGoal: () => ({}),
    },
    systemPrompt: {
      section: () => () => {},
    },
  };
  const declared = Array.isArray(inject) ? inject : [];
  const { ctx, dispose } = createGatedContext(services, declared, { throwOn: 'session/event' });
  try {
    await apply(ctx, { enabled: false, dataRoot: dir, dbFile: file, scope: 'agency' });

    const probe = openAgencyStore({ file });
    const fail = JSON.parse(probe.getMeta('wireFail') ?? 'null');
    probe.close();
    assert.match(String(fail?.message), /listener "session\/event" rejected/, 'late throw must be recorded');

    t.mock.timers.tick(60_000);
    const probe2 = openAgencyStore({ file });
    const timer = probe2.getMeta('timerProbe');
    probe2.close();
    assert.equal(timer, null, 'a failed wire must not leave the fallback timer running');
  } finally {
    try { dispose(); } catch { /* nothing registered on the failure path */ }
    try { t.mock.timers.reset(); } catch { /* noop */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* windows may keep the db handle */ }
  }
});

test('section failure is recorded but does not kill the heartbeat', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cortex-agency-section-fail-'));
  const file = path.join(dir, 'agency.sqlite');
  const services = {
    cortex: {
      config: { persona: { selfName: '汐儿' } },
      write: () => ({}),
      listActiveGoals: () => [],
      submitGoal: () => ({}),
    },
    systemPrompt: {
      section: () => { throw new Error('section boom'); },
    },
  };
  const declared = Array.isArray(inject) ? inject : [];
  const { ctx, dispose } = createGatedContext(services, declared);
  try {
    await apply(ctx, { enabled: false, dataRoot: dir, dbFile: file, scope: 'agency' });

    const probe = openAgencyStore({ file });
    const wireFail = probe.getMeta('wireFail');
    const sectionFail = JSON.parse(probe.getMeta('sectionFail') ?? 'null');
    probe.close();

    assert.equal(wireFail, null, 'a section failure must not fail the whole wire');
    assert.match(String(sectionFail?.message), /section boom/, 'section failure must be recorded');

    t.mock.timers.tick(60_000);
    const probe2 = openAgencyStore({ file });
    const timer = JSON.parse(probe2.getMeta('timerProbe') ?? '{}');
    probe2.close();
    assert.equal(timer.disposed, false, 'heartbeat must stay alive when only the section failed');
  } finally {
    try { dispose(); } catch { /* noop */ }
    try { t.mock.timers.reset(); } catch { /* noop */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* windows may keep the db handle */ }
  }
});


