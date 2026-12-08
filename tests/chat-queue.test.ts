import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ChatQueue } from '../src/chat-queue.ts';

test('normal messages within the window merge in arrival order', async () => {
  const q = new ChatQueue(),
    seen: string[] = [];
  const send = (text: string) =>
    q.submit(
      'u',
      { text },
      async (b) => {
        seen.push(b.text);
        return b.text;
      },
      { merge: true, windowMs: 5 },
    );
  const replies = await Promise.all(['甲', '乙', '丙'].map(send));
  assert.deepEqual(seen, ['甲\n乙\n丙']);
  assert.deepEqual(replies, [seen[0], '', '']);
});
test('barge-in interrupts the active generation and takes precedence over waiting messages', async () => {
  const q = new ChatQueue(),
    seen: string[] = [];
  const opts = { merge: false, windowMs: 0 };
  const slow = q.submit(
    'u',
    { text: '旧' },
    async (b, signal) => {
      seen.push(b.text);
      await sleep(200, undefined, { signal });
      return '旧';
    },
    opts,
  );
  const aborted = assert.rejects(slow, { name: 'AbortError' });
  const queued = q.submit(
    'u',
    { text: '乙' },
    async (b) => {
      seen.push(b.text);
      return b.text;
    },
    opts,
  );
  const interrupt = q.submit(
    'u',
    { text: '插嘴', barge_in: true },
    async (b) => {
      seen.push(b.text);
      return b.text;
    },
    opts,
  );
  await Promise.all([aborted, queued, interrupt]);
  assert.deepEqual(seen, ['旧', '插嘴', '乙']);
  assert.equal(q.busy('u'), false);
});
