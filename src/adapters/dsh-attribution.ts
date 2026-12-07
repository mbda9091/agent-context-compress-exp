import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction';

export type ActualMessage = { role: string; text: string };

export type CapturedPayload = {
  payload: any;
  model: string;
  provider: string;
  api?: string;
  baseUrl?: string;
  sourceMessages: readonly any[];
  purpose?: string;
  attemptId: string | null;
};

export type AttributionContext = {
  followupId: string;
  checkpointId: string | null;
  expectedHistory: readonly ActualMessage[];
};

export type AttributionResult = {
  ok: boolean;
  reason: string | null;
  history: ActualMessage[];
  prompt: ActualMessage | null;
  checkpoint: string | null;
};

const HOST_SOURCE_KINDS = new Set([
  'runtime-context',
  'skill-catalog',
  'agent-instructions',
]);

export function textOf(message: any): string {
  if (!message || !Array.isArray(message.content)) return '';
  return message.content
    .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
    .map((block: any) => block.text)
    .join('');
}

export function payloadMessages(entry: CapturedPayload): ActualMessage[] {
  const input = Array.isArray(entry.payload?.input) ? entry.payload.input : [];
  const messages: ActualMessage[] = [];
  for (const item of input) {
    if (item === null || typeof item !== 'object') continue;
    if (item.role !== 'user' && item.role !== 'assistant' &&
        item.role !== 'system' && item.role !== 'developer') continue;
    const content = item.content;
    let text = '';
    if (typeof content === 'string') {
      text = content;
    } else if (Array.isArray(content)) {
      text = content
        .filter((block: any) =>
          block?.type === 'input_text' ||
          block?.type === 'output_text' ||
          block?.type === 'text',
        )
        .map((block: any) => typeof block.text === 'string' ? block.text : '')
        .join('');
    }
    messages.push({ role: item.role, text });
  }
  return messages;
}

export function systemReminderText(text: string): string {
  return `<system-reminder>\n${text.replaceAll('</system-reminder>', '<\\/system-reminder>')}\n</system-reminder>`;
}

/**
 * Walk the actual provider input and the DSH source messages in lockstep.
 * Only identities proven by the source (system prompt, named host sources,
 * current follow-up, or the current checkpoint) may be omitted from history.
 * Any unassigned actual user/assistant item is a mismatch.
 */
export function attributeActualPayload(
  entry: CapturedPayload,
  context: AttributionContext,
): AttributionResult {
  const raw = payloadMessages(entry);
  const source = entry.sourceMessages ?? [];
  const history: ActualMessage[] = [];
  let rawIndex = 0;
  let prompt: ActualMessage | null = null;
  let checkpoint: string | null = null;

  const fail = (reason: string): AttributionResult => ({
    ok: false,
    reason,
    history,
    prompt,
    checkpoint,
  });
  const consume = (role: string, text: string): boolean => {
    const candidate = raw[rawIndex];
    if (candidate === undefined || candidate.role !== role || candidate.text !== text) {
      return false;
    }
    rawIndex += 1;
    return true;
  };

  for (const message of source as any[]) {
    const role = message?.role;
    const text = textOf(message);
    if (role === 'system') {
      const native = consume('system', text) || consume('developer', text);
      if (!native && !consume('user', systemReminderText(text))) {
        return fail('system prompt does not match actual input');
      }
      continue;
    }
    if (role === 'assistant') {
      if (!consume('assistant', text)) {
        return fail('assistant history does not match actual input');
      }
      history.push({ role: 'assistant', text });
      continue;
    }
    if (role === 'user') {
      if (message.id === context.followupId) {
        if (!consume('user', text)) {
          return fail('follow-up prompt does not match actual input');
        }
        if (prompt !== null) return fail('multiple follow-up prompts');
        prompt = raw[rawIndex - 1] ?? null;
        if (prompt === null || prompt.text !== text) {
          return fail('follow-up prompt was not consumed');
        }
        continue;
      }
      if (isCompactCheckpointSource(message.source)) {
        if (!consume('user', text)) {
          return fail('checkpoint summary does not match actual input');
        }
        if (checkpoint !== null) return fail('multiple checkpoint messages');
        if (message.source.compactionId !== context.checkpointId) {
          checkpoint = `unexpected:${message.source.compactionId}`;
        } else if (context.checkpointId === null) {
          return fail('checkpoint identity does not match');
        } else {
          checkpoint = context.checkpointId;
        }
        continue;
      }
      const kind = message.source?.kind;
      if (HOST_SOURCE_KINDS.has(kind)) {
        if (!consume('user', text)) {
          return fail(`host ${kind} message does not match actual input`);
        }
        continue;
      }
      if (kind === 'user') {
        if (!consume('user', text)) {
          return fail('sample user message does not match actual input');
        }
        history.push({ role: 'user', text });
        continue;
      }
      return fail(`unattributed user source: ${String(kind)}`);
    }
    if (role === 'developer' || role === 'tool') continue;
    return fail(`unattributed source role: ${String(role)}`);
  }

  if (prompt === null) {
    return fail('follow-up prompt was not consumed');
  }
  if (rawIndex !== raw.length) {
    return fail('unattributed actual input message remains');
  }
  if (context.expectedHistory.length !== history.length ||
      context.expectedHistory.some((message, index) =>
        message.role !== history[index]?.role ||
        message.text !== history[index]?.text,
      )) {
    return fail('actual history does not match expected history');
  }
  return { ok: true, reason: null, history, prompt, checkpoint };
}
