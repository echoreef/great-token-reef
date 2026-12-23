import { describe, expect, it } from 'vitest';
import { parseOpenCodeMessage, type RawOpenCodeMessage } from './openCodeUsage.ts';

const baseRow = (data: unknown, over: Partial<RawOpenCodeMessage> = {}): RawOpenCodeMessage => ({
  id: 'msg_1',
  session_id: 'ses_1',
  time_created: 1_797_454_139_647,
  time_updated: 1_797_454_148_750,
  data: typeof data === 'string' ? data : JSON.stringify(data),
  directory: '/Users/dev/project',
  title: 'Track OpenCode tokens',
  parent_id: null,
  session_created: 1_797_454_109_475,
  ...over,
});

describe('parseOpenCodeMessage', () => {
  it('combines reasoning into output_tokens while preserving reasoning_output_tokens', () => {
    const parsed = parseOpenCodeMessage(baseRow({
      time: { created: 1_797_454_139_647, completed: 1_797_454_148_750 },
      model: { id: 'google/models/gemini-4-neon', providerID: 'apfm-gateway' },
      cost: 0,
      tokens: { input: 5102, output: 254, reasoning: 566, cache: { read: 52706, write: 0 } },
    }));
    expect(parsed.error).toBeUndefined();
    expect(parsed.usage).toMatchObject({
      requestId: 'opencode:msg_1',
      ts: 1_797_454_148,
      sessionId: 'opencode:ses_1',
      project: '/Users/dev/project',
      model: 'google/models/gemini-4-neon',
      input: 5102,
      output: 820,
      reasoningOutput: 566,
      cacheRead: 52706,
      cacheWrite: 0,
      reportedCost: null,
    });
    expect(parsed.usage?.cost).toBeCloseTo((5102 * 3 + 820 * 15 + 52706 * 0.15) / 1_000_000);
    expect(parsed.session).toEqual({
      sessionId: 'opencode:ses_1',
      nativeId: 'ses_1',
      parentSessionId: null,
      project: '/Users/dev/project',
      ts: 1_797_454_109,
      label: 'Track OpenCode tokens',
      modelProvider: 'apfm-gateway',
      source: 'local',
    });
  });

  it('preserves positive reported cost and parent session ancestry', () => {
    const parsed = parseOpenCodeMessage(baseRow({
      time: { completed: 1_797_454_200_000 },
      model: { id: 'anthropic/claude-sonnet-5-5', providerID: 'anthropic' },
      cost: 0.1234,
      tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 200, write: 30 } },
    }, { parent_id: 'ses_parent' }));
    expect(parsed.usage?.cost).toBe(0.1234);
    expect(parsed.usage?.reportedCost).toBe(0.1234);
    expect(parsed.usage?.cacheWrite).toBe(30);
    expect(parsed.session?.parentSessionId).toBe('opencode:ses_parent');
  });

  it('skips in-progress messages without tokens and zero-token messages', () => {
    expect(parseOpenCodeMessage(baseRow({ time: { created: 1_797_454_148_762 }, content: [] }))).toEqual({
      usage: null,
      session: null,
    });
    expect(parseOpenCodeMessage(baseRow({
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }))).toEqual({
      usage: null,
      session: null,
    });
  });

  it('reports diagnostics for malformed JSON or negative counters', () => {
    expect(parseOpenCodeMessage(baseRow('{broken')).error).toMatch(/malformed JSON/);
    expect(parseOpenCodeMessage(baseRow({ tokens: { input: -1, output: 5 } })).error).toMatch(/invalid token/);
  });
});
