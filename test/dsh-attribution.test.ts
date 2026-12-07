import assert from 'node:assert/strict';
import test from 'node:test';

import {
  attributeActualPayload,
  systemReminderText,
  type CapturedPayload,
} from '../src/adapters/dsh-attribution.ts';

function entry(rawInput: Array<{ role: string; text: string }>, sourceMessages: any[]): CapturedPayload {
  return {
    payload: {
      input: rawInput.map((message) => ({
        role: message.role,
        content: message.text,
      })),
    },
    model: 'gpt-test',
    provider: 'loopback',
    sourceMessages,
    purpose: undefined,
    attemptId: 'attempt-1',
  };
}

const baseSource = [
  {
    role: 'system',
    content: [{ type: 'text', text: 'system prompt' }],
    source: { kind: 'system-prompt' },
  },
  {
    role: 'user',
    content: [{ type: 'text', text: 'runtime host' }],
    source: { kind: 'runtime-context' },
  },
  {
    id: 'u1',
    role: 'user',
    content: [{ type: 'text', text: 'user one' }],
    source: { kind: 'user' },
  },
  {
    id: 'a1',
    role: 'assistant',
    content: [{ type: 'text', text: 'assistant one' }],
    source: { kind: 'model', provider: 'loopback', model: 'gpt-test' },
  },
  {
    id: 'follow',
    role: 'user',
    content: [{ type: 'text', text: 'question' }],
    source: { kind: 'user' },
  },
];

const baseRaw = [
  { role: 'user', text: systemReminderText('system prompt') },
  { role: 'user', text: 'runtime host' },
  { role: 'user', text: 'user one' },
  { role: 'assistant', text: 'assistant one' },
  { role: 'user', text: 'question' },
];

const expected = [
  { role: 'user' as const, text: 'user one' },
  { role: 'assistant' as const, text: 'assistant one' },
];

test('attribution maps the complete actual sequence in order', () => {
  const result = attributeActualPayload(entry(baseRaw, baseSource), {
    followupId: 'follow',
    checkpointId: null,
    expectedHistory: expected,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.history, expected);
  assert.equal(result.checkpoint, null);
});

test('attribution accepts native system/developer system updates', () => {
  for (const role of ['system', 'developer']) {
    const nativeRaw = [
      { role, text: 'system prompt' },
      ...baseRaw.slice(1),
    ];
    const result = attributeActualPayload(entry(nativeRaw, baseSource), {
      followupId: 'follow',
      checkpointId: null,
      expectedHistory: expected,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.prompt, { role: 'user', text: 'question' });
  }
});

test('attribution requires the follow-up ID rather than equal historical text', () => {
  const sameText = 'question';
  const source = [
    baseSource[0],
    baseSource[1],
    { id: 'u1', role: 'user', content: [{ type: 'text', text: sameText }], source: { kind: 'user' } },
    { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'assistant one' }], source: { kind: 'model' } },
    { id: 'follow', role: 'user', content: [{ type: 'text', text: sameText }], source: { kind: 'user' } },
  ];
  const raw = [
    baseRaw[0]!,
    baseRaw[1]!,
    { role: 'user', text: sameText },
    baseRaw[3]!,
  ];
  const result = attributeActualPayload(entry(raw, source), {
    followupId: 'follow',
    checkpointId: null,
    expectedHistory: [{ role: 'user', text: sameText }, expected[1]!],
  });
  assert.equal(result.ok, false);
});

test('attribution rejects an unassigned extra actual user or assistant', () => {
  const extraUser = [
    ...baseRaw.slice(0, 3),
    { role: 'user', text: 'extra actual user' },
    ...baseRaw.slice(3),
  ];
  const userResult = attributeActualPayload(entry(extraUser, baseSource), {
    followupId: 'follow',
    checkpointId: null,
    expectedHistory: expected,
  });
  assert.equal(userResult.ok, false);

  const extraAssistant = [
    ...baseRaw.slice(0, 4),
    { role: 'assistant', text: 'extra actual assistant' },
    ...baseRaw.slice(4),
  ];
  const assistantResult = attributeActualPayload(entry(extraAssistant, baseSource), {
    followupId: 'follow',
    checkpointId: null,
    expectedHistory: expected,
  });
  assert.equal(assistantResult.ok, false);
});

test('attribution rejects extra source history and non-exact system conversion', () => {
  const extraSource = [
    baseSource[0],
    baseSource[1],
    { id: 'extra', role: 'user', content: [{ type: 'text', text: 'extra source' }], source: { kind: 'user' } },
    ...baseSource.slice(2),
  ];
  const sourceResult = attributeActualPayload(entry(baseRaw, extraSource), {
    followupId: 'follow',
    checkpointId: null,
    expectedHistory: expected,
  });
  assert.equal(sourceResult.ok, false);

  const wrongSystem = [{ ...baseRaw[0]!, text: '<system-reminder>\nsystem prompt</system-reminder>' }, ...baseRaw.slice(1)];
  const systemResult = attributeActualPayload(entry(wrongSystem, baseSource), {
    followupId: 'follow',
    checkpointId: null,
    expectedHistory: expected,
  });
  assert.equal(systemResult.ok, false);
});

test('expected retained history is exact, not inferred from actual length', () => {
  const shorter = [baseRaw[0]!, baseRaw[1]!, baseRaw[2]!, baseRaw[3]!, baseRaw[4]!];
  const result = attributeActualPayload(entry(shorter, baseSource), {
    followupId: 'follow',
    checkpointId: null,
    expectedHistory: [
      ...expected,
      { role: 'user', text: 'retained user that is missing' },
    ],
  });
  assert.equal(result.ok, false);
  assert.match(result.reason ?? '', /does not match expected history/);
});

test('checkpoint must be the exact checkpoint source and actual text', () => {
  const checkpointText = 'exact checkpoint text';
  const sourceWithCheckpoint = [
    ...baseSource.slice(0, 4),
    {
      id: 'checkpoint',
      role: 'user',
      content: [{ type: 'text', text: checkpointText }],
      source: { kind: 'compact-checkpoint', compactionId: 'compact-1' },
    },
    baseSource[4],
  ];
  const rawWithCheckpoint = [
    ...baseRaw.slice(0, 4),
    { role: 'user', text: checkpointText },
    baseRaw[4]!,
  ];
  const result = attributeActualPayload(entry(rawWithCheckpoint, sourceWithCheckpoint), {
    followupId: 'follow',
    checkpointId: 'compact-1',
    expectedHistory: expected,
  });
  assert.equal(result.ok, true);
  assert.equal(result.checkpoint, 'compact-1');

  const containingUser = [
    ...rawWithCheckpoint.slice(0, 4),
    { role: 'user', text: `prefix ${checkpointText}` },
    ...rawWithCheckpoint.slice(4),
  ];
  const containingResult = attributeActualPayload(entry(containingUser, sourceWithCheckpoint), {
    followupId: 'follow',
    checkpointId: 'compact-1',
    expectedHistory: expected,
  });
  assert.equal(containingResult.ok, false);
});
