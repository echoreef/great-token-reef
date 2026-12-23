import { describe, expect, it } from 'vitest';
import {
  AGENT_LABEL,
  codexVisible,
  displayAgent,
  opencodeVisible,
  trackedSubtitle,
  visibleAgentFilters,
} from './reefAgents';

describe('agent visibility', () => {
  it('hides secondary agents while loading or without logs', () => {
    expect(codexVisible(undefined)).toBe(false);
    expect(codexVisible({ files: 0 })).toBe(false);
    expect(opencodeVisible(undefined)).toBe(false);
    expect(opencodeVisible({ files: 0 })).toBe(false);
  });
  it('shows secondary agents once logs exist', () => {
    expect(codexVisible({ files: 3 })).toBe(true);
    expect(opencodeVisible({ files: 1 })).toBe(true);
  });
});

describe('displayAgent', () => {
  it('falls back to all when the chosen secondary agent is hidden', () => {
    expect(displayAgent('codex', { codex: false, opencode: false })).toBe('all');
    expect(displayAgent('codex', { codex: true, opencode: false })).toBe('codex');
    expect(displayAgent('opencode', { codex: true, opencode: false })).toBe('all');
    expect(displayAgent('opencode', { codex: false, opencode: true })).toBe('opencode');
    expect(displayAgent('claude', { codex: false, opencode: false })).toBe('claude');
  });
});

describe('visibleAgentFilters and trackedSubtitle', () => {
  it('lists only visible agents in order', () => {
    expect(visibleAgentFilters({ codex: false, opencode: false })).toEqual(['all', 'claude']);
    expect(visibleAgentFilters({ codex: true, opencode: false })).toEqual(['all', 'claude', 'codex']);
    expect(visibleAgentFilters({ codex: false, opencode: true })).toEqual(['all', 'claude', 'opencode']);
    expect(visibleAgentFilters({ codex: true, opencode: true })).toEqual(['all', 'claude', 'codex', 'opencode']);
  });
  it('formats the header subtitle for visible agents', () => {
    expect(trackedSubtitle({ codex: false, opencode: false })).toBe('Claude Code usage');
    expect(trackedSubtitle({ codex: true, opencode: false })).toBe('Claude Code + Codex usage');
    expect(trackedSubtitle({ codex: false, opencode: true })).toBe('Claude Code + OpenCode usage');
    expect(trackedSubtitle({ codex: true, opencode: true })).toBe('Claude Code + Codex + OpenCode usage');
  });
  it('labels all three agents', () => {
    expect(AGENT_LABEL).toEqual({ claude: 'Claude', codex: 'Codex', opencode: 'OpenCode' });
  });
});
