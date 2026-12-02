import test from 'node:test';
import assert from 'node:assert/strict';
import { readUsage, extractTimings, qwenUrl } from '../src/qwen.js';

test('readUsage returns actual token counts', () => {
  assert.deepEqual(readUsage({ usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } }), {
    prompt: 12, completion: 8, total: 20
  });
});

test('readUsage calculates total only when upstream omits total_tokens', () => {
  assert.deepEqual(readUsage({ usage: { prompt_tokens: 12, completion_tokens: 8 } }), {
    prompt: 12, completion: 8, total: 20
  });
});

test('readUsage does not estimate missing token fields', () => {
  assert.equal(readUsage({ usage: { prompt_tokens: 12 } }), null);
  assert.equal(readUsage({}), null);
});

test('extractTimings returns measured tokens per second only when timing data exists', () => {
  assert.deepEqual(extractTimings({ timings: { prompt_n: 20, prompt_ms: 1000, predicted_n: 10, predicted_ms: 500 } }), {
    promptTps: 20, completionTps: 20
  });
  assert.deepEqual(extractTimings({}), { promptTps: null, completionTps: null });
});

test('qwenUrl appends endpoints without duplicate slash', () => {
  const old = process.env.QWEN_BASE_URL;
  process.env.QWEN_BASE_URL = 'http://127.0.0.1:8080/v1/';
  assert.equal(qwenUrl('/models'), 'http://127.0.0.1:8080/v1/models');
  if (old === undefined) delete process.env.QWEN_BASE_URL;
  else process.env.QWEN_BASE_URL = old;
});
