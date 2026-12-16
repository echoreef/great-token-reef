import type { ReefAgent, ReefAgentFilter } from './api';

export const AGENT_LABEL: Record<ReefAgent, string> = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
};

export interface VisibleAgents {
  codex: boolean;
  opencode: boolean;
}

// Secondary agents only show up once they have logs/data to report.
export function agentVisible(status: { files: number } | undefined): boolean {
  return (status?.files ?? 0) > 0;
}

export const codexVisible = agentVisible;
export const opencodeVisible = agentVisible;

export function displayAgent(agent: ReefAgentFilter, visible: VisibleAgents): ReefAgentFilter {
  if (agent === 'codex' && !visible.codex) return 'all';
  if (agent === 'opencode' && !visible.opencode) return 'all';
  return agent;
}

export function visibleAgentFilters(visible: VisibleAgents): ReefAgentFilter[] {
  const filters: ReefAgentFilter[] = ['all', 'claude'];
  if (visible.codex) filters.push('codex');
  if (visible.opencode) filters.push('opencode');
  return filters;
}

export function trackedSubtitle(visible: VisibleAgents): string {
  const names = ['Claude Code'];
  if (visible.codex) names.push('Codex');
  if (visible.opencode) names.push('OpenCode');
  return `${names.join(' + ')} usage`;
}
