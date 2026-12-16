import { describe, expect, it } from 'vitest';
import { estimateCcCost, estimateCodexCost, estimateGeminiCost, estimateOpenCodeCost, normalizeModelId } from './pricing.ts';

describe('Codex API-equivalent pricing', () => {
  it('prices cached reads independently and counts output once', () => {
    expect(estimateCodexCost('gpt-6-astra', { input: 10_000, cacheRead: 20_000, output: 1_000 })).toBeCloseTo(0.17);
    expect(estimateCodexCost('gpt-5.2-codex', { input: 10_000, cacheRead: 20_000, output: 1_000 })).toBeCloseTo(0.035);
  });
  it('recognizes the documented 5.6 alias without guessing arbitrary suffixes', () => {
    const usage = { input: 100, cacheRead: 50, output: 20 };
    expect(estimateCodexCost('gpt-5.6', usage)).toBe(estimateCodexCost('gpt-5.6-sol', usage));
    expect(estimateCodexCost('gpt-6-astra-unverified', usage)).toBeNull();
  });
  it('marks unknown billing context as unknown rather than free', () => {
    expect(estimateCodexCost('__proto__', { input: 10, cacheRead: 0, output: 1 })).toBeNull();
    expect(estimateCodexCost('unknown', { input: 10, cacheRead: 0, output: 1 })).toBeNull();
    expect(estimateCodexCost('gpt-6-astra', { input: 272_001, cacheRead: 0, output: 1 })).toBeNull();
    expect(estimateCodexCost('gpt-6-astra', { input: 100, cacheRead: 0, output: 1, cacheWriteInput: 50 })).toBeNull();
    expect(estimateCodexCost('gpt-6-astra', { input: -1, cacheRead: 0, output: 1 })).toBeNull();
  });
  it('preserves the existing Claude cache calculation', () => {
    expect(estimateCcCost('claude-sonnet-4-6', { input: 1_000_000, output: 0, cacheRead: 1_000_000, cacheW5m: 1_000_000, cacheW1h: 1_000_000 })).toBeCloseTo(13.05);
  });
});

describe('OpenCode and Gemini API-equivalent pricing', () => {
  it('normalizes gateway and provider prefixes without altering bare IDs', () => {
    expect(normalizeModelId('google/models/gemini-4-neon')).toBe('gemini-4-neon');
    expect(normalizeModelId('anthropic/claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(normalizeModelId('us.anthropic.claude-sonnet-5-5')).toBe('claude-sonnet-5-5');
    expect(normalizeModelId('us.anthropic.claude-sonnet-5-5-v1:0')).toBe('claude-sonnet-5-5');
    expect(normalizeModelId('gpt-5.4')).toBe('gpt-5.4');
  });

  it('prices Gemini 4 models including cached reads and long-prompt tiers', () => {
    expect(estimateGeminiCost('gemini-4-neon', { input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 })).toBeCloseTo(18.15);
    expect(estimateGeminiCost('gemini-4-carbon', { input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 })).toBeCloseTo(24.2);
    expect(estimateGeminiCost('gemini-3.1-pro-preview', { input: 100_000, cacheRead: 0, output: 10_000 })).toBeCloseTo(0.32);
    expect(estimateGeminiCost('gemini-3.1-pro-preview', { input: 200_001, cacheRead: 0, output: 10_000 })).toBeCloseTo(0.980004);
    expect(estimateGeminiCost('gemini-4-neon', { input: 100, cacheRead: 0, output: 10, cacheWrite: 5 })).toBeNull();
  });

  it('trusts positive OpenCode reported cost and falls back to normalized tables when 0', () => {
    expect(estimateOpenCodeCost('unknown/custom', {
      input: 100, output: 50, cacheRead: 0, cacheWrite: 0, reportedCost: 0.42,
    })).toEqual({ cost: 0.42, reportedCost: 0.42 });

    const neon = estimateOpenCodeCost('google/models/gemini-4-neon', {
      input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0, reportedCost: 0,
    });
    expect(neon.reportedCost).toBeNull();
    expect(neon.cost).toBeCloseTo(18.15);

    const claude = estimateOpenCodeCost('us.anthropic.claude-sonnet-5-5', {
      input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, reportedCost: 0,
    });
    expect(claude.reportedCost).toBeNull();
    expect(claude.cost).toBeCloseTo(2);

    const openai = estimateOpenCodeCost('openai/gpt-5.4', {
      input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, reportedCost: 0,
    });
    expect(openai.reportedCost).toBeNull();
    expect(openai.cost).toBeNull(); // >272k long-context unpriced, matching Codex rules

    const smallOpenAi = estimateOpenCodeCost('openai/gpt-5.4', {
      input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0, reportedCost: 0,
    });
    expect(smallOpenAi.reportedCost).toBeNull();
    expect(smallOpenAi.cost).toBeCloseTo(0.4);

    expect(estimateOpenCodeCost('provider/unlisted-model', {
      input: 100, output: 50, cacheRead: 0, cacheWrite: 0, reportedCost: 0,
    })).toEqual({ cost: null, reportedCost: null });
  });
});
