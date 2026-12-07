import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  loadSample,
  SampleValidationError,
  type SampleSelection,
} from '../src/sample.ts';

const PROMPT_INTRODUCTION =
  '请根据上文回答。只输出以题号为键的 JSON 对象，答案用字符串表示，未知填 null。';

type Fixture = {
  history: string;
  messages: number;
  questions: Record<string, unknown>;
  answers: Record<string, unknown>;
  manifest?: Record<string, unknown>;
};

const sha256 = (value: string): string =>
  createHash('sha256').update(value, 'utf8').digest('hex');

const jsonLine = (role: 'user' | 'assistant', text: string): string =>
  JSON.stringify({ role, text });

const answer = (message = 1, excerpt = 'alpha'): Record<string, unknown> => ({
  answer: 'alpha',
  accept: [],
  evidence: { message, excerpt },
});

function baseFixture(): Fixture {
  return {
    history: `${jsonLine('user', 'alpha')}\n${jsonLine('assistant', 'beta')}\n`,
    messages: 2,
    questions: { Q01: 'What is alpha?' },
    answers: { Q01: answer() },
  };
}

function selectionFixture(): Fixture {
  return {
    history:
      [
        jsonLine('user', 'm1'),
        jsonLine('assistant', 'evidence one'),
        jsonLine('user', 'm3'),
        jsonLine('assistant', 'evidence two'),
        jsonLine('user', 'evidence three'),
      ].join('\n') + '\n',
    messages: 5,
    questions: { Q03: 'three?', Q01: 'one?', Q02: 'two?' },
    answers: {
      Q01: { answer: 'one', accept: [], evidence: { message: 2, excerpt: 'evidence one' } },
      Q02: { answer: 'two', accept: [], evidence: { message: 4, excerpt: 'evidence two' } },
      Q03: { answer: 'three', accept: [], evidence: { message: 5, excerpt: 'evidence three' } },
    },
  };
}

async function writeSample(t: TestContext, fixture: Fixture): Promise<string> {
  const sampleDir = await mkdtemp(join(tmpdir(), 'context-compaction-sample-'));
  t.after(async () => rm(sampleDir, { recursive: true, force: true }));

  const questionsText = JSON.stringify(fixture.questions, null, 2);
  const answersText = JSON.stringify(fixture.answers, null, 2);
  const manifest = {
    messages: fixture.messages,
    historySha256: sha256(fixture.history),
    questionsSha256: sha256(questionsText),
    answersSha256: sha256(answersText),
    ...fixture.manifest,
  };
  await Promise.all([
    writeFile(join(sampleDir, 'history.jsonl'), fixture.history, 'utf8'),
    writeFile(join(sampleDir, 'questions.json'), questionsText, 'utf8'),
    writeFile(join(sampleDir, 'answers.json'), answersText, 'utf8'),
    writeFile(join(sampleDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8'),
  ]);
  return sampleDir;
}

async function assertRejectsWith(
  operation: Promise<unknown>,
  pattern: RegExp,
  forbidden?: RegExp,
): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    assert.ok(error instanceof SampleValidationError);
    assert.match(error.message, pattern);
    if (forbidden !== undefined) assert.doesNotMatch(error.message, forbidden);
    return true;
  });
}

async function expectFixtureError(
  t: TestContext,
  fixture: Fixture,
  expected: { pattern: RegExp; forbidden?: RegExp; selection?: SampleSelection },
): Promise<void> {
  const sampleDir = await writeSample(t, fixture);
  await assertRejectsWith(
    loadSample(sampleDir, expected.selection),
    expected.pattern,
    expected.forbidden,
  );
}

test('loads a valid sample and builds a sorted prompt', async (t) => {
  const fixture = baseFixture();
  const history = fixture.history;
  fixture.questions = { Q02: 'Second?', Q01: 'First?' };
  fixture.answers = {
    Q01: { answer: 'alpha', accept: [], evidence: { message: 1, excerpt: 'alpha' } },
    Q02: { answer: 'beta', accept: ['be'], evidence: { message: 2, excerpt: 'beta' } },
  };

  const sample = await loadSample(await writeSample(t, fixture));

  assert.deepEqual(
    sample.messages.map(({ sampleMessage, role, text }) => [sampleMessage, role, text]),
    [[1, 'user', 'alpha'], [2, 'assistant', 'beta']],
  );
  assert.deepEqual(Object.keys(sample.questions), ['Q01', 'Q02']);
  assert.deepEqual(Object.keys(sample.answers), ['Q01', 'Q02']);
  assert.equal(sample.answers.Q01?.accept.length, 0);
  assert.equal(sample.historySha256, sha256(history));

  const prompt = `${PROMPT_INTRODUCTION}\nQ01 First?\nQ02 Second?`;
  assert.equal(sample.prompt, prompt);
  assert.equal(sample.promptSha256, sha256(prompt));
});

test('preserves consecutive roles and text verbatim', async (t) => {
  const text = '  first\n\nsecond\t\n third  ';
  const fixture = baseFixture();
  fixture.history =
    `${jsonLine('assistant', text)}\n` +
    `${jsonLine('assistant', 'same role again')}\n` +
    `${jsonLine('user', 'tail')}\n`;
  fixture.messages = 3;
  fixture.answers = { Q01: answer(1, 'first\n\nsecond\t') };

  const sample = await loadSample(await writeSample(t, fixture));

  assert.deepEqual(
    sample.messages.map(({ sampleMessage, role }) => [sampleMessage, role]),
    [[1, 'assistant'], [2, 'assistant'], [3, 'user']],
  );
  assert.equal(sample.messages[0]?.text, text);
});

test('rejects mismatched hashes', async (t) => {
  const cases = [
    ['historySha256', 'history.jsonl'],
    ['questionsSha256', 'questions.json'],
    ['answersSha256', 'answers.json'],
  ] as const;

  for (const [field, fileName] of cases) {
    await t.test(fileName, async (t) => {
      const fixture = baseFixture();
      fixture.manifest = { [field]: '0'.repeat(64) };
      await expectFixtureError(t, fixture, {
        pattern: new RegExp(`${fileName.replace('.', '\\.')}.*SHA-256`),
      });
    });
  }
});

test('rejects malformed manifest hashes without echoing them', async (t) => {
  const fixture = baseFixture();
  fixture.manifest = { historySha256: 'not-a-sha SECRET' };
  await expectFixtureError(t, fixture, {
    pattern: /historySha256.*64-character/,
    forbidden: /SECRET/,
  });
});

test('rejects invalid history, questions, and answers', async (t) => {
  const cases: ReadonlyArray<{
    name: string;
    mutate: (fixture: Fixture) => void;
    pattern: RegExp;
    forbidden?: RegExp;
  }> = [
    {
      name: 'empty history',
      mutate: (f) => { f.history = ''; f.messages = 0; },
      pattern: /history\.jsonl.*empty/,
    },
    {
      name: 'history line count mismatch',
      mutate: (f) => { f.messages = 1; },
      pattern: /history\.jsonl.*found 2.*declares 1/,
    },
    {
      name: 'invalid history role',
      mutate: (f) => {
        f.history = `${JSON.stringify({ role: 'system', text: 'ROLE SECRET' })}\n`;
        f.messages = 1;
      },
      pattern: /history\.jsonl.*line 1.*role/,
      forbidden: /ROLE SECRET/,
    },
    {
      name: 'non-string history text',
      mutate: (f) => {
        f.history = `${JSON.stringify({ role: 'user', text: 42 })}\n`;
        f.messages = 1;
      },
      pattern: /history\.jsonl.*line 1.*text/,
    },
    {
      name: 'invalid question ID',
      mutate: (f) => { f.questions = { Q1: 'SECRET QUESTION' }; f.answers = { Q1: answer() }; },
      pattern: /questions\.json.*Q followed by two digits/,
      forbidden: /Q1|SECRET QUESTION/,
    },
    {
      name: 'multiline question text',
      mutate: (f) => { f.questions = { Q01: 'line one\nline two' }; },
      pattern: /question Q01.*non-empty single line/,
      forbidden: /line one/,
    },
    {
      name: 'invalid answer ID',
      mutate: (f) => { f.answers = { Q1: answer() }; },
      pattern: /answers\.json.*Q followed by two digits/,
      forbidden: /Q1/,
    },
    {
      name: 'question and answer ID sets differ',
      mutate: (f) => { f.questions = { Q01: 'one?', Q02: 'two?' }; },
      pattern: /answers\.json.*missing Q02/,
    },
    {
      name: 'invalid accept value',
      mutate: (f) => {
        f.answers = { Q01: { answer: 'alpha', accept: 'alpha', evidence: { message: 1, excerpt: 'alpha' } } };
      },
      pattern: /question Q01.*accept.*array/,
    },
    {
      name: 'empty evidence excerpt',
      mutate: (f) => { f.answers = { Q01: answer(1, '') }; },
      pattern: /question Q01.*excerpt.*non-empty/,
    },
    {
      name: 'missing evidence excerpt',
      mutate: (f) => { f.answers = { Q01: answer(1, 'SECRET EXCERPT') }; },
      pattern: /question Q01.*excerpt.*message 1/,
      forbidden: /SECRET EXCERPT/,
    },
    {
      name: 'evidence message out of range',
      mutate: (f) => { f.answers = { Q01: answer(99) }; },
      pattern: /question Q01.*evidence\.message.*1 to 2/,
    },
  ];

  for (const { name, mutate, pattern, forbidden } of cases) {
    await t.test(name, async (t) => {
      const fixture = baseFixture();
      mutate(fixture);
      await expectFixtureError(t, fixture, { pattern, forbidden });
    });
  }
});

test('selects an inclusive range with original numbering', async (t) => {
  const fixture = selectionFixture();
  const sample = await loadSample(await writeSample(t, fixture), {
    firstMessage: 2,
    lastMessage: 4,
    questionIds: ['Q02', 'Q01'],
  });

  assert.deepEqual(
    sample.messages.map(({ sampleMessage }) => sampleMessage),
    [2, 3, 4],
  );
  assert.deepEqual(Object.keys(sample.questions), ['Q01', 'Q02']);
  assert.deepEqual(Object.keys(sample.answers), ['Q01', 'Q02']);
  assert.equal(sample.historySha256, sha256(fixture.history));

  const prompt = `${PROMPT_INTRODUCTION}\nQ01 one?\nQ02 two?`;
  assert.equal(sample.prompt, prompt);
  assert.equal(sample.promptSha256, sha256(prompt));
});

test('validates unselected questions before applying a selection', async (t) => {
  const fixture = selectionFixture();
  fixture.answers = {
    ...fixture.answers,
    Q03: answer(5, 'not in the last message'),
  };

  await expectFixtureError(t, fixture, {
    pattern: /question Q03.*excerpt.*message 5/,
    forbidden: /not in the last message/,
    selection: { firstMessage: 1, lastMessage: 2, questionIds: ['Q01'] },
  });
});

test('rejects invalid selections', async (t) => {
  const sampleDir = await writeSample(t, selectionFixture());
  const cases: ReadonlyArray<{
    name: string;
    selection: SampleSelection;
    pattern: RegExp;
    forbidden?: RegExp;
  }> = [
    {
      name: 'non-positive first message',
      selection: { firstMessage: 0, lastMessage: 2, questionIds: ['Q01'] },
      pattern: /positive integers/,
    },
    {
      name: 'reversed message range',
      selection: { firstMessage: 4, lastMessage: 2, questionIds: ['Q01'] },
      pattern: /must not exceed/,
    },
    {
      name: 'range past history end',
      selection: { firstMessage: 1, lastMessage: 99, questionIds: ['Q01'] },
      pattern: /exceeds history length 5/,
    },
    {
      name: 'empty question list',
      selection: { firstMessage: 1, lastMessage: 5, questionIds: [] },
      pattern: /questionIds must be a non-empty array/,
    },
    {
      name: 'duplicate question ID',
      selection: { firstMessage: 1, lastMessage: 5, questionIds: ['Q01', 'Q01'] },
      pattern: /duplicate question ID Q01/,
    },
    {
      name: 'unknown question ID',
      selection: { firstMessage: 1, lastMessage: 5, questionIds: ['Q09'] },
      pattern: /unknown question ID Q09/,
    },
    {
      name: 'evidence outside range',
      selection: { firstMessage: 1, lastMessage: 3, questionIds: ['Q03'] },
      pattern: /question Q03 evidence is in message 5.*outside range 1-3/,
    },
    {
      name: 'invalid question ID format',
      selection: { firstMessage: 1, lastMessage: 5, questionIds: ['Q1'] },
      pattern: /Q followed by two digits/,
      forbidden: /Q1/,
    },
  ];

  for (const { name, selection, pattern, forbidden } of cases) {
    await t.test(name, async () => {
      await assertRejectsWith(loadSample(sampleDir, selection), pattern, forbidden);
    });
  }
});
