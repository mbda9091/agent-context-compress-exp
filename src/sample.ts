import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export type SampleRole = 'user' | 'assistant';

export type HistoryMessage = {
  role: SampleRole;
  text: string;
};

export type SampleMessage = HistoryMessage & {
  sampleMessage: number;
};

export type SampleEvidence = {
  message: number;
  excerpt: string;
};

export type SampleAnswer = {
  answer: string;
  accept: string[];
  evidence: SampleEvidence;
};

export type SampleSelection = {
  firstMessage: number;
  lastMessage: number;
  questionIds: readonly string[];
};

export type LoadedSample = {
  messages: SampleMessage[];
  /** Complete history when `messages` is narrowed by a selection. */
  fullMessages?: SampleMessage[];
  questions: Record<string, string>;
  answers: Record<string, SampleAnswer>;
  historySha256: string;
  questionsSha256: string;
  answersSha256: string;
  prompt: string;
  promptSha256: string;
};

export class SampleValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SampleValidationError';
  }
}

const QUESTION_ID_PATTERN = /^Q\d{2}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const PROMPT_INTRODUCTION =
  '请根据上文回答。只输出以题号为键的 JSON 对象，答案用字符串表示，未知填 null。';

type QuestionEntry = {
  id: string;
  text: string;
  answer: SampleAnswer;
};

type SelectedRange = {
  firstMessage: number;
  lastMessage: number;
  questionIds: ReadonlySet<string>;
};

/**
 * Load and fully validate a frozen sample. An optional selection is applied only
 * after the complete sample has passed validation.
 */
export async function loadSample(
  sampleDir: string,
  selection?: SampleSelection,
): Promise<LoadedSample> {
  const [manifestBytes, historyBytes, questionsBytes, answersBytes] = await Promise.all([
    readSampleFile(sampleDir, 'manifest.json'),
    readSampleFile(sampleDir, 'history.jsonl'),
    readSampleFile(sampleDir, 'questions.json'),
    readSampleFile(sampleDir, 'answers.json'),
  ]);

  const historySha256 = sha256Hex(historyBytes);
  const questionsSha256 = sha256Hex(questionsBytes);
  const answersSha256 = sha256Hex(answersBytes);

  const manifest = parseJsonObject('manifest.json', manifestBytes);
  assertFileHash(manifest, 'historySha256', 'history.jsonl', historySha256);
  assertFileHash(manifest, 'questionsSha256', 'questions.json', questionsSha256);
  assertFileHash(manifest, 'answersSha256', 'answers.json', answersSha256);

  const manifestMessages = manifest.messages;
  if (
    typeof manifestMessages !== 'number' ||
    !Number.isInteger(manifestMessages) ||
    manifestMessages < 0
  ) {
    throw new SampleValidationError('manifest.json: messages must be a non-negative integer');
  }

  const messages = parseHistory(historyBytes, manifestMessages);
  const entries = parseEntries(
    parseJsonObject('questions.json', questionsBytes),
    parseJsonObject('answers.json', answersBytes),
    messages,
  );

  const selectedRange = resolveSelection(selection, messages, entries);
  const selectedEntries =
    selectedRange === null
      ? entries
      : entries.filter(({ id }) => selectedRange.questionIds.has(id));
  const selectedMessages =
    selectedRange === null
      ? messages
      : messages.slice(selectedRange.firstMessage - 1, selectedRange.lastMessage);

  const questions: Record<string, string> = {};
  const answers: Record<string, SampleAnswer> = {};
  for (const { id, text, answer } of selectedEntries) {
    questions[id] = text;
    answers[id] = answer;
  }

  const prompt = [
    PROMPT_INTRODUCTION,
    ...selectedEntries.map(({ id, text }) => `${id} ${text}`),
  ].join('\n');

  return {
    messages: selectedMessages,
    ...(selectedRange === null ? {} : { fullMessages: messages }),
    questions,
    answers,
    historySha256,
    questionsSha256,
    answersSha256,
    prompt,
    promptSha256: sha256Hex(Buffer.from(prompt, 'utf8')),
  };
}

function parseHistory(
  bytes: Uint8Array,
  expectedMessages: number,
): SampleMessage[] {
  const lines = splitLfLines(decodeUtf8('history.jsonl', bytes));
  if (lines.length === 0) {
    throw new SampleValidationError('history.jsonl: history must not be empty');
  }
  if (lines.length !== expectedMessages) {
    throw new SampleValidationError(
      `history.jsonl: found ${lines.length} message lines, but manifest.json declares ${expectedMessages}`,
    );
  }

  return lines.map((line, index) => {
    const sampleMessage = index + 1;
    const value = parseJson(
      line,
      `history.jsonl: message line ${sampleMessage} is not valid JSON`,
    );
    if (!isRecord(value)) {
      throw new SampleValidationError(
        `history.jsonl: message line ${sampleMessage} must be an object`,
      );
    }
    if (value.role !== 'user' && value.role !== 'assistant') {
      throw new SampleValidationError(
        `history.jsonl: message line ${sampleMessage} has invalid role`,
      );
    }
    if (typeof value.text !== 'string') {
      throw new SampleValidationError(
        `history.jsonl: message line ${sampleMessage} has non-string text`,
      );
    }
    return { sampleMessage, role: value.role, text: value.text };
  });
}

function parseEntries(
  questionRaw: Record<string, unknown>,
  answerRaw: Record<string, unknown>,
  messages: readonly SampleMessage[],
): QuestionEntry[] {
  const questionIds = Object.keys(questionRaw);
  if (questionIds.length === 0) {
    throw new SampleValidationError('questions.json: question set must not be empty');
  }
  assertQuestionIds('questions.json', 'question', questionIds);

  const answerIds = Object.keys(answerRaw);
  assertQuestionIds('answers.json', 'answer', answerIds);

  const answerSet = new Set(answerIds);
  const missing = questionIds.filter((id) => !answerSet.has(id));
  const questionSet = new Set(questionIds);
  const extra = answerIds.filter((id) => !questionSet.has(id));
  if (missing.length > 0 || extra.length > 0) {
    const details: string[] = [];
    if (missing.length > 0) {
      details.push(`missing ${missing.join(', ')}`);
    }
    if (extra.length > 0) {
      details.push(`extra ${extra.join(', ')}`);
    }
    throw new SampleValidationError(
      `answers.json: question IDs do not match questions.json (${details.join('; ')})`,
    );
  }

  questionIds.sort();
  return questionIds.map((id) => ({
    id,
    text: parseQuestionText(id, questionRaw[id]),
    answer: parseAnswer(id, answerRaw[id], messages),
  }));
}

function assertQuestionIds(
  fileName: string,
  kind: string,
  ids: readonly string[],
): void {
  for (const [index, id] of ids.entries()) {
    if (!QUESTION_ID_PATTERN.test(id)) {
      throw new SampleValidationError(
        `${fileName}: ${kind} ID at entry ${index + 1} must be Q followed by two digits`,
      );
    }
  }
}

function parseQuestionText(id: string, value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    /[\r\n\u2028\u2029]/.test(value)
  ) {
    throw new SampleValidationError(
      `questions.json: question ${id} must be a non-empty single line`,
    );
  }
  return value;
}

function parseAnswer(
  questionId: string,
  value: unknown,
  messages: readonly SampleMessage[],
): SampleAnswer {
  if (!isRecord(value)) {
    throw new SampleValidationError(
      `answers.json: answer for question ${questionId} must be an object`,
    );
  }
  if (typeof value.answer !== 'string') {
    throw new SampleValidationError(
      `answers.json: question ${questionId} answer must be a string`,
    );
  }
  if (!Array.isArray(value.accept)) {
    throw new SampleValidationError(
      `answers.json: question ${questionId} accept must be an array of strings`,
    );
  }
  const accept = value.accept.map((accepted) => {
    if (typeof accepted !== 'string') {
      throw new SampleValidationError(
        `answers.json: question ${questionId} accept must be an array of strings`,
      );
    }
    return accepted;
  });

  if (!isRecord(value.evidence)) {
    throw new SampleValidationError(
      `answers.json: question ${questionId} must include an evidence object`,
    );
  }
  const { message, excerpt } = value.evidence;
  if (
    typeof message !== 'number' ||
    !Number.isInteger(message) ||
    message < 1 ||
    message > messages.length
  ) {
    throw new SampleValidationError(
      `answers.json: question ${questionId} evidence.message must be an integer from 1 to ${messages.length}`,
    );
  }
  if (typeof excerpt !== 'string' || excerpt.length === 0) {
    throw new SampleValidationError(
      `answers.json: question ${questionId} evidence.excerpt must be a non-empty string`,
    );
  }
  if (!messages[message - 1]?.text.includes(excerpt)) {
    throw new SampleValidationError(
      `answers.json: question ${questionId} evidence excerpt is not present in message ${message}`,
    );
  }

  return { answer: value.answer, accept, evidence: { message, excerpt } };
}

function resolveSelection(
  selection: SampleSelection | undefined,
  messages: readonly SampleMessage[],
  entries: readonly QuestionEntry[],
): SelectedRange | null {
  if (selection === undefined) {
    return null;
  }
  if (
    typeof selection !== 'object' ||
    selection === null ||
    Array.isArray(selection)
  ) {
    throw new SampleValidationError('selection: must be an object');
  }

  const { firstMessage, lastMessage } = selection;
  if (!isPositiveInteger(firstMessage) || !isPositiveInteger(lastMessage)) {
    throw new SampleValidationError(
      'selection: firstMessage and lastMessage must be positive integers',
    );
  }
  if (firstMessage > lastMessage) {
    throw new SampleValidationError(
      `selection: firstMessage (${firstMessage}) must not exceed lastMessage (${lastMessage})`,
    );
  }
  if (lastMessage > messages.length) {
    throw new SampleValidationError(
      `selection: message range ${firstMessage}-${lastMessage} exceeds history length ${messages.length}`,
    );
  }

  const rawQuestionIds: unknown = selection.questionIds;
  if (!Array.isArray(rawQuestionIds) || rawQuestionIds.length === 0) {
    throw new SampleValidationError(
      'selection: questionIds must be a non-empty array',
    );
  }

  const questionIds = new Set<string>();
  for (const [index, questionId] of rawQuestionIds.entries()) {
    if (
      typeof questionId !== 'string' ||
      !QUESTION_ID_PATTERN.test(questionId)
    ) {
      throw new SampleValidationError(
        `selection: questionIds entry ${index + 1} must be Q followed by two digits`,
      );
    }
    if (questionIds.has(questionId)) {
      throw new SampleValidationError(
        `selection: duplicate question ID ${questionId}`,
      );
    }
    const entry = entries.find(({ id }) => id === questionId);
    if (entry === undefined) {
      throw new SampleValidationError(
        `selection: unknown question ID ${questionId}`,
      );
    }
    const evidenceMessage = entry.answer.evidence.message;
    if (evidenceMessage < firstMessage || evidenceMessage > lastMessage) {
      throw new SampleValidationError(
        `selection: question ${questionId} evidence is in message ${evidenceMessage}, outside range ${firstMessage}-${lastMessage}`,
      );
    }
    questionIds.add(questionId);
  }

  return { firstMessage, lastMessage, questionIds };
}

function assertFileHash(
  manifest: Record<string, unknown>,
  field: string,
  fileName: string,
  actual: string,
): void {
  const expected = manifest[field];
  if (typeof expected !== 'string' || !SHA256_PATTERN.test(expected)) {
    throw new SampleValidationError(
      `manifest.json: ${field} must be a 64-character hexadecimal SHA-256`,
    );
  }
  if (expected.toLowerCase() !== actual) {
    throw new SampleValidationError(
      `${fileName}: SHA-256 does not match manifest.json ${field}`,
    );
  }
}

async function readSampleFile(
  sampleDir: string,
  fileName: string,
): Promise<Buffer> {
  try {
    return await readFile(join(sampleDir, fileName));
  } catch {
    throw new SampleValidationError(`${fileName}: cannot read file`);
  }
}

function decodeUtf8(fileName: string, bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new SampleValidationError(`${fileName}: is not valid UTF-8`);
  }
}

function parseJsonObject(
  fileName: string,
  bytes: Uint8Array,
): Record<string, unknown> {
  const value = parseJson(
    decodeUtf8(fileName, bytes),
    `${fileName}: is not valid JSON`,
  );
  if (!isRecord(value)) {
    throw new SampleValidationError(
      `${fileName}: root value must be a JSON object`,
    );
  }
  return value;
}

function parseJson(text: string, invalidMessage: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new SampleValidationError(invalidMessage);
  }
}

function splitLfLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}
