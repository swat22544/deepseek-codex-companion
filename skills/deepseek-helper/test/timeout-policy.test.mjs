import test from 'node:test';
import assert from 'node:assert/strict';
import { validateTimeoutOptions, resolveTimeoutPolicy, createProgressClock } from '../scripts/timeout-policy.mjs';

const minute = 60 * 1000;
const base = { instruction: 'review', input: '', mode: 'text' };

test('auto budgets classify small text, inspection, and proposal tasks', () => {
  assert.deepEqual(resolveTimeoutPolicy(base), {
    taskSize: 'small', sizeSource: 'auto', totalTimeoutMs: 5 * minute, idleTimeoutMs: 3 * minute,
    totalSource: 'auto', idleSource: 'auto', inputBytes: 6, fileCount: 0, snapshotBytes: 0,
  });
  for (const mode of ['inspect', 'propose']) {
    const policy = resolveTimeoutPolicy({ ...base, mode });
    assert.equal(policy.taskSize, 'medium');
    assert.equal(policy.totalTimeoutMs, 20 * minute);
    assert.equal(policy.idleTimeoutMs, 7 * minute);
  }
});

test('byte and file thresholds are inclusive and count UTF-8 plus feedback', () => {
  assert.equal(resolveTimeoutPolicy({ input: 'a'.repeat(16383) }).taskSize, 'small');
  assert.equal(resolveTimeoutPolicy({ input: 'a'.repeat(16384) }).taskSize, 'medium');
  assert.equal(resolveTimeoutPolicy({ input: 'a'.repeat(131071) }).taskSize, 'medium');
  assert.equal(resolveTimeoutPolicy({ input: 'a'.repeat(131072) }).taskSize, 'large');
  const unicode = resolveTimeoutPolicy({ instruction: '中', input: '🙂', feedback: '文' }, [{ bytes: 16374 }]);
  assert.equal(unicode.inputBytes, 10);
  assert.equal(unicode.snapshotBytes, 16374);
  assert.equal(unicode.taskSize, 'medium');
  assert.equal(resolveTimeoutPolicy(base, Array.from({ length: 7 }, () => ({ bytes: 1 }))).taskSize, 'small');
  const large = resolveTimeoutPolicy(base, Array.from({ length: 8 }, () => ({ bytes: 1 })));
  assert.equal(large.taskSize, 'large');
  assert.equal(large.fileCount, 8);
  assert.equal(large.totalTimeoutMs, 45 * minute);
  assert.equal(large.idleTimeoutMs, 10 * minute);
});

test('explicit task size changes defaults while explicit timings and legacy alias are preserved', () => {
  const request = Object.freeze({ ...base, taskSize: 'large' });
  assert.equal(validateTimeoutOptions(request), request);
  assert.equal(Object.hasOwn(request, 'totalTimeoutMs'), false);
  assert.equal(resolveTimeoutPolicy(request).sizeSource, 'explicit');
  assert.equal(resolveTimeoutPolicy({ ...base, taskSize: 'small' }, [{ bytes: 200000 }]).taskSize, 'small');
  const explicit = resolveTimeoutPolicy({ ...request, totalTimeoutMs: 3600000, idleTimeoutMs: 1200000 });
  assert.equal(explicit.totalTimeoutMs, 3600000);
  assert.equal(explicit.idleTimeoutMs, 1200000);
  assert.equal(explicit.totalSource, 'explicit');
  assert.equal(explicit.idleSource, 'explicit');
  for (const field of ['totalTimeoutMs', 'timeoutMs']) {
    const shorter = resolveTimeoutPolicy({ ...request, [field]: 30 * minute });
    assert.equal(shorter.totalTimeoutMs, 30 * minute);
    assert.equal(shorter.totalSource, 'explicit');
    assert.equal(shorter.idleTimeoutMs, 10 * minute);
  }
  const legacy = resolveTimeoutPolicy({ ...base, timeoutMs: 1000, totalTimeoutMs: 1000 });
  assert.equal(legacy.totalTimeoutMs, 1000);
  assert.equal(legacy.idleTimeoutMs, 1000);
  assert.equal(legacy.idleSource, 'auto');
  assert.equal(resolveTimeoutPolicy({ ...base, taskSize: 'auto' }).sizeSource, 'auto');
});

test('malformed, contradictory, and over-limit options fail closed', () => {
  for (const field of ['timeoutMs', 'totalTimeoutMs', 'idleTimeoutMs']) {
    for (const value of [null, undefined, '1000', NaN, Infinity, -Infinity, true, 999, 3600001, 1000.5, Number.MAX_SAFE_INTEGER]) {
      assert.throws(() => validateTimeoutOptions({ ...base, [field]: value }), field + ':' + String(value));
    }
  }
  for (const taskSize of [null, undefined, 'huge', 1, false]) assert.throws(() => validateTimeoutOptions({ ...base, taskSize }));
  for (const invalid of [null, undefined, [], 'text']) assert.throws(() => validateTimeoutOptions(invalid));
  assert.throws(() => validateTimeoutOptions({ timeoutMs: 1000, totalTimeoutMs: 2000 }));
  assert.throws(() => validateTimeoutOptions({ totalTimeoutMs: 1000, idleTimeoutMs: 2000 }));
  assert.throws(() => resolveTimeoutPolicy({ ...base, idleTimeoutMs: 6 * minute }));
});

test('invalid byte counts or task text cannot silently distort sizing', () => {
  for (const bytes of [undefined, null, '1', -1, 1.5, Infinity, NaN]) assert.throws(() => resolveTimeoutPolicy(base, [{ bytes }]));
  assert.throws(() => resolveTimeoutPolicy(base, null));
  assert.throws(() => resolveTimeoutPolicy(base, [null]));
  assert.throws(() => resolveTimeoutPolicy(base, [{ bytes: Number.MAX_SAFE_INTEGER }, { bytes: 1 }]));
  for (const field of ['instruction', 'input', 'feedback']) assert.throws(() => resolveTimeoutPolicy({ ...base, [field]: null }));
});

test('only recognized progress resets idle time; heartbeats do not count', () => {
  let time = 0;
  const clock = createProgressClock({ totalTimeoutMs: 10000, idleTimeoutMs: 2000 }, { now: () => time });
  assert.equal(clock.snapshot().lastProgressKind, null);
  time = 500;
  assert.equal(clock.markProgress('model_start'), true);
  time = 2000;
  assert.equal(clock.markProgress('heartbeat'), false);
  assert.equal(clock.markProgress('status'), false);
  assert.equal(clock.markProgress(''), false);
  assert.equal(clock.snapshot().idleElapsedMs, 1500);
  assert.equal(clock.snapshot().totalElapsedMs, 2000);
  assert.equal(clock.expired(), null);
  time = 2500;
  assert.equal(clock.expired().kind, 'idle');
  assert.equal(clock.expired().limitMs, 2000);
  assert.equal(clock.markProgress('model_output'), false);
  assert.equal(clock.expired().kind, 'idle');
});

test('each supported activity is counted without extending the absolute total deadline', () => {
  let time = 100;
  const clock = createProgressClock({ totalTimeoutMs: 6000, idleTimeoutMs: 2000 }, { now: () => time });
  for (const kind of ['model_start', 'model_output', 'tool_start', 'tool_completed', 'final']) {
    time += 1000;
    assert.equal(clock.markProgress(kind), true);
    assert.equal(clock.snapshot().idleElapsedMs, 0);
    assert.equal(clock.snapshot().lastProgressKind, kind);
  }
  time = 6100;
  assert.equal(clock.expired().kind, 'total');
  assert.equal(clock.expired().elapsedMs, 6000);
  assert.equal(clock.snapshot().idleElapsedMs, 1000);
  assert.equal(clock.markProgress('model_output'), false);
});

test('total expiry takes precedence and remaining times never become negative', () => {
  let time = 0;
  const clock = createProgressClock({ totalTimeoutMs: 2000, idleTimeoutMs: 2000 }, { now: () => time });
  time = 2000;
  assert.equal(clock.expired().kind, 'total');
  time = 10000;
  assert.equal(clock.snapshot().totalRemainingMs, 0);
  assert.equal(clock.snapshot().idleRemainingMs, 0);
  assert.equal(clock.expired().elapsedMs, 10000);
  assert.doesNotThrow(() => JSON.stringify(clock.expired()));
});

test('backwards injected clocks and later policy mutation cannot replenish budgets', () => {
  let time = 1000;
  const policy = { totalTimeoutMs: 5000, idleTimeoutMs: 2000 };
  const clock = createProgressClock(policy, { now: () => time });
  time = 2000;
  assert.equal(clock.snapshot().totalRemainingMs, 4000);
  time = 1500;
  assert.equal(clock.snapshot().totalRemainingMs, 4000);
  assert.equal(clock.snapshot().idleRemainingMs, 1000);
  policy.idleTimeoutMs = 10000;
  time = 3000;
  assert.equal(clock.expired().kind, 'idle');
});

test('invalid clock budgets and nonfinite injected times are rejected', () => {
  for (const policy of [null, {}, { totalTimeoutMs: 1000, idleTimeoutMs: 2000 }, { totalTimeoutMs: Infinity, idleTimeoutMs: 1000 }]) {
    assert.throws(() => createProgressClock(policy));
  }
  assert.throws(() => createProgressClock({ totalTimeoutMs: 1000, idleTimeoutMs: 1000 }, { now: null }));
  for (const value of [NaN, Infinity, '0']) assert.throws(() => createProgressClock({ totalTimeoutMs: 1000, idleTimeoutMs: 1000 }, { now: () => value }));
});

test('a forty-five-minute task progresses beyond thirty minutes but still expires at its total budget', () => {
  let time = 0;
  const policy = resolveTimeoutPolicy({ ...base, taskSize: 'large' });
  const clock = createProgressClock(policy, { now: () => time });
  for (let elapsedMinutes = 5; elapsedMinutes <= 40; elapsedMinutes += 5) {
    time = elapsedMinutes * minute;
    assert.equal(clock.expired(), null);
    assert.equal(clock.markProgress('model_output'), true);
    assert.equal(clock.snapshot().totalRemainingMs, (45 - elapsedMinutes) * minute);
    assert.equal(clock.snapshot().idleRemainingMs, 10 * minute);
  }
  time = 45 * minute;
  const timeout = clock.expired();
  assert.equal(timeout.kind, 'total');
  assert.equal(timeout.limitMs, 45 * minute);
  assert.equal(timeout.elapsedMs, 45 * minute);
  assert.equal(timeout.idleElapsedMs, 5 * minute);
  assert.equal(clock.markProgress('model_output'), false);
});

test('an explicit sixty-minute budget can progress until its fixed deadline without real waiting', () => {
  let time = 0;
  const policy = resolveTimeoutPolicy({ ...base, taskSize: 'large', totalTimeoutMs: 60 * minute, idleTimeoutMs: 15 * minute });
  const clock = createProgressClock(policy, { now: () => time });
  for (let elapsedMinutes = 10; elapsedMinutes <= 50; elapsedMinutes += 10) {
    time = elapsedMinutes * minute;
    assert.equal(clock.expired(), null);
    assert.equal(clock.markProgress('tool_completed'), true);
  }
  time = 60 * minute;
  assert.equal(clock.expired().kind, 'total');
  assert.equal(clock.expired().limitMs, 60 * minute);
  assert.equal(clock.snapshot().idleRemainingMs, 5 * minute);
  assert.equal(clock.snapshot().totalRemainingMs, 0);
});

test('both local lanes keep generating through and beyond every automatic reminder', () => {
  for (const backend of ['qwen-a', 'qwen-b']) {
    for (const [taskSize, reminderMinutes, idleMinutes] of [['small',15,3], ['medium',20,7], ['large',45,10]]) {
      const policy = resolveTimeoutPolicy({ ...base, backend, taskSize });
      assert.equal(policy.totalMode, 'reminder');
      assert.equal(policy.totalSource, 'auto');
      assert.equal(policy.totalTimeoutMs, reminderMinutes * minute);
      assert.equal(policy.idleTimeoutMs, idleMinutes * minute);
      let time = 0;
      const clock = createProgressClock(policy, { now: () => time });
      for (let elapsed = 1; elapsed <= 120; elapsed++) {
        time = elapsed * minute;
        assert.equal(clock.expired(), null);
        assert.equal(clock.snapshot().totalRemainingMs, Math.max(0, reminderMinutes - elapsed) * minute);
        assert.equal(clock.markProgress('model_output'), true);
      }
      assert.equal(clock.markProgress('tool_start'), true);
      time += 500;
      assert.equal(clock.markProgress('tool_completed'), true);
      assert.equal(clock.markProgress('final'), true);
      assert.equal(clock.expired(), null);
    }
  }
});

test('local reminders never reset idle time or revive expired work', () => {
  const policy = resolveTimeoutPolicy({ ...base, backend: 'qwen-a' });
  assert.equal(policy.sizeSource, 'auto');
  assert.equal(policy.totalTimeoutMs, 15 * minute);
  for (const lastMinute of [0, 12, 14, 17]) {
    let time = 0;
    const clock = createProgressClock(policy, { now: () => time });
    for (let elapsed = 1; elapsed <= lastMinute; elapsed++) {
      time = elapsed * minute;
      assert.equal(clock.markProgress('model_output'), true);
    }
    time += 3 * minute - 1;
    assert.equal(clock.markProgress('heartbeat'), false);
    assert.equal(clock.expired(), null);
    assert.equal(clock.snapshot().idleRemainingMs, 1);
    time++;
    assert.equal(clock.markProgress('model_output'), false);
    assert.equal(clock.expired().kind, 'idle');
    assert.equal(clock.expired().limitMs, 3 * minute);
    time += 60 * minute;
    assert.equal(clock.markProgress('final'), false);
    assert.equal(clock.expired().kind, 'idle');
  }
});

test('local explicit inactivity may outlast the reminder but remains bounded', () => {
  const request = { ...base, backend: 'qwen-b', mode: 'inspect', idleTimeoutMs: 25 * minute };
  const policy = resolveTimeoutPolicy(request);
  assert.equal(policy.totalTimeoutMs, 20 * minute);
  assert.equal(policy.totalMode, 'reminder');
  assert.equal(policy.idleSource, 'explicit');
  let time = 0;
  const clock = createProgressClock(policy, { now: () => time });
  time = 20 * minute;
  assert.equal(clock.expired(), null);
  assert.equal(clock.snapshot().idleRemainingMs, 5 * minute);
  time = 25 * minute;
  assert.equal(clock.expired().kind, 'idle');
  assert.throws(() => resolveTimeoutPolicy({ ...request, idleTimeoutMs: 60 * minute + 1 }));
  assert.throws(() => resolveTimeoutPolicy({ ...request, totalTimeoutMs: 20 * minute }));
});

test('both local explicit total spellings remain hard, while all other backends keep legacy budgets', () => {
  for (const backend of ['qwen-a', 'qwen-b']) {
    for (const name of ['timeoutMs', 'totalTimeoutMs']) {
      const policy = resolveTimeoutPolicy({ ...base, backend, [name]: 5 * minute });
      assert.equal(policy.totalSource, 'explicit');
      assert.equal(policy.totalMode, 'hard');
      let time = 0;
      const clock = createProgressClock(policy, { now: () => time });
      policy.totalMode = 'reminder';
      for (let elapsed = 1; elapsed < 5; elapsed++) {
        time = elapsed * minute;
        assert.equal(clock.markProgress('model_output'), true);
      }
      time = 5 * minute;
      assert.equal(clock.expired().kind, 'total');
      assert.equal(clock.markProgress('model_output'), false);
    }
  }
  for (const backend of ['harness','zcode']) {
    assert.deepEqual(resolveTimeoutPolicy({ ...base, backend, totalMode: 'reminder' }), resolveTimeoutPolicy(base));
  }
  assert.throws(() => createProgressClock({totalTimeoutMs: 5000, idleTimeoutMs: 2000, totalMode: 'unknown'}));
});
