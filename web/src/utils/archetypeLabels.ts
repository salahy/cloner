import type { AgentArchetype } from '@cloner/shared';

export const ARCHETYPE_LABELS: Record<AgentArchetype, string> = {
  workflow_ops: 'Workflow Ops',
  autonomous_react: 'Autonomous ReAct',
  conversational_rag: 'Enterprise RAG Copilot',
  browser_web: 'Live Browser Playwright',
  data_analyst: 'Data & Recon Analyst',
  mcp_specialist: 'Universal MCP Tool Agent',
  multi_agent_supervisor: 'Multi-Agent Supervisor',
  desktop_rpa: 'Desktop / VDI Worker',
};

export function formatArchetypeLabel(archetype?: AgentArchetype): string {
  if (!archetype) return 'Workflow Ops';
  return ARCHETYPE_LABELS[archetype] ?? archetype;
}
