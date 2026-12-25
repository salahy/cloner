import type { AgentSpec, DetectedVariable, ExportBundle } from '@cloner/shared';

function variableTypeToJsonSchema(type: DetectedVariable['type']): Record<string, unknown> {
  switch (type) {
    case 'number':
      return { type: 'number' };
    case 'boolean':
      return { type: 'boolean' };
    case 'list':
      return { type: 'array', items: { type: 'string' } };
    case 'email':
      return { type: 'string', format: 'email' };
    case 'url':
      return { type: 'string', format: 'uri' };
    case 'secret':
      return { type: 'string', writeOnly: true };
    default:
      return { type: 'string' };
  }
}

function buildInputJsonSchema(agent: AgentSpec): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];

  for (const input of agent.inputs) {
    properties[input.name] = {
      ...variableTypeToJsonSchema(input.type),
      title: input.label,
      description: input.description,
      ...(input.exampleValue !== undefined ? { examples: [input.exampleValue] } : {}),
    };
    if (input.required) {
      required.push(input.name);
    }
  }

  return {
    type: 'object',
    properties,
    required,
    additionalProperties: true,
  };
}

function generateJsonExport(agent: AgentSpec): ExportBundle {
  const payload = {
    schema: 'https://echoform.local/schemas/agent-spec-v1.json',
    exportedAt: new Date().toISOString(),
    agent,
  };
  return {
    format: 'json',
    filename: `${agent.codename}.agent.json`,
    mimeType: 'application/json',
    content: JSON.stringify(payload, null, 2),
  };
}

function generateNodeScriptExport(agent: AgentSpec): ExportBundle {
  const defaultInputs: Record<string, unknown> = {};
  for (const v of agent.inputs) {
    defaultInputs[v.name] =
      v.type === 'number' && v.exampleValue && !Number.isNaN(Number(v.exampleValue))
        ? Number(v.exampleValue)
        : v.exampleValue ?? '';
  }

  const content = `#!/usr/bin/env node
/**
 * Echoform Standalone Executable AI Agent
 * Name: ${agent.name} (${agent.codename})
 * Tagline: ${agent.tagline}
 * Platform: ${agent.targetPlatform}
 * Trigger: ${agent.trigger.type}${agent.trigger.cronExpression ? ` (${agent.trigger.cronExpression})` : ''}
 *
 * Usage:
 *   node ${agent.codename}.mjs --dry-run
 *   node ${agent.codename}.mjs --live --input reference_id=WR-90001 --input transaction_amount=42500
 *   node ${agent.codename}.mjs --live --auto-approve
 */

import readline from 'node:readline/promises';
import vm from 'node:vm';
import { stdin as inputStream, stdout as outputStream } from 'node:process';

export const AGENT_SPEC = ${JSON.stringify(
    {
      id: agent.id,
      name: agent.name,
      codename: agent.codename,
      version: agent.version,
      persona: agent.persona,
      trigger: agent.trigger,
      systemPrompt: agent.systemPrompt,
      guardrails: agent.guardrails,
      edgeCaseRules: agent.edgeCaseRules,
      successCriteria: agent.successCriteria,
      blueprint: agent.blueprint,
    },
    null,
    2
  )};

const DEFAULT_INPUTS = ${JSON.stringify(defaultInputs, null, 2)};

function parseCliArgs(argv) {
  const opts = {
    mode: 'dry_run',
    autoApprove: false,
    inputs: { ...DEFAULT_INPUTS },
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--live') opts.mode = 'live';
    else if (arg === '--dry-run') opts.mode = 'dry_run';
    else if (arg === '--auto-approve') opts.autoApprove = true;
    else if (arg === '--input' && argv[i + 1]) {
      const pair = argv[++i];
      const eq = pair.indexOf('=');
      if (eq > 0) {
        const key = pair.slice(0, eq);
        const val = pair.slice(eq + 1);
        opts.inputs[key] = /^-?\\d+(\\.\\d+)?$/.test(val) ? Number(val) : val;
      }
    }
  }
  return opts;
}

function interpolate(value, context) {
  if (typeof value === 'string') {
    return value.replace(/\\{\\{\\s*([a-zA-Z0-9_.-]+)\\s*\\}\\}/g, (_, key) =>
      context[key] !== undefined ? String(context[key]) : \`{{\${key}}}\`
    );
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item, context));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, interpolate(v, context)])
    );
  }
  return value;
}

async function promptApproval(rl, step, resolvedParams) {
  console.log('\\n================ MAKER-CHECKER APPROVAL GATE ================');
  console.log(\`Step \${step.order}: \${step.title} [\${step.capability}]\`);
  console.log(\`Prompt: \${step.approvalPrompt || 'Approve execution of this step?'}\`);
  console.log('Preview Payload:\\n', JSON.stringify(resolvedParams, null, 2));
  const answer = await rl.question('Approve this step? [y/N]: ');
  return /^y(es)?$/i.test(answer.trim());
}

async function executeCapability(step, params, mode, runtimeState) {
  switch (step.capability) {
    case 'http.request': {
      if (mode === 'live' && typeof params.url === 'string' && /^https?:\\/\\//.test(params.url)) {
        const res = await fetch(params.url, {
          method: params.method || 'POST',
          redirect: 'error',
          headers: params.headers || { 'Content-Type': 'application/json' },
          body: params.method === 'GET' ? undefined : JSON.stringify(params.body || {}),
        });
        const body = await res.text();
        return { status: res.status, preview: body.slice(0, 500) };
      }
      return { simulated: true, method: params.method || 'POST', url: params.url };
    }
    case 'desktop.action': {
      return {
        mode,
        driver: 'windows_uia / pywinauto',
        automationStrategy: params.automationStrategy || 'windows_uia',
        appName: params.appName,
        processName: params.processName || null,
        windowTitle: params.windowTitle || null,
        targetElement: params.targetElement || null,
        keyboardShortcut: params.keyboardShortcut || null,
        lookupValue: params.lookupValue || null,
        pywinautoPayload: {
          connect: params.processName
            ? { path: params.processName, title_re: params.windowTitle || '.*' }
            : { title_re: params.windowTitle || params.appName || '.*' },
          control: params.targetElement || null,
          send_keys: params.keyboardShortcut || null,
        },
        status: mode === 'live' ? 'DISPATCH_TO_DESKTOP_WORKER' : 'DRY_RUN_UIA_PREVIEW',
      };
    }
    case 'spreadsheet.ops': {
      const observed = Number(params.observedAmount || 0);
      const threshold = Number(params.thresholdAmount || 10000);
      return {
        mode,
        workbook: params.workbook,
        appName: params.appName || 'Microsoft Excel',
        automationStrategy: params.automationStrategy || 'excel_com_graph',
        excelContext: params.excelContext || null,
        windowTitle: params.windowTitle || null,
        keyboardShortcut: params.keyboardShortcut || null,
        evaluatedVariance: observed,
        threshold,
        escalationRequired: Math.abs(observed) >= threshold,
        executionMode: mode === 'live' ? 'COM_OR_GRAPH_EXECUTE' : 'DRY_RUN_PREVIEW',
      };
    }
    case 'mcp.call': {
      const endpointUrl = params.endpointUrl || process.env.ECHOFORM_MCP_URL || '/api/mcp/demo';
      const rpcPayload = {
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'tools/call',
        params: { name: params.toolName, arguments: params.args || {} },
      };
      if (mode === 'live' && /^https?:\\/\\//.test(endpointUrl)) {
        const res = await fetch(endpointUrl, {
          method: 'POST',
          redirect: 'error',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(rpcPayload),
        });
        return { status: res.status, mcpResponse: await res.json() };
      }
      return { mode, endpointUrl, toolName: params.toolName, rpcPayload, status: 'DRY_RUN_MCP_PREVIEW' };
    }
    case 'knowledge.search': {
      return {
        mode,
        query: params.query || '',
        topK: Number(params.topK || 3),
        status: 'KNOWLEDGE_BASE_QUERY_READY',
        hits: [],
      };
    }
    case 'memory.ops': {
      const op = params.operation || 'read';
      if (op === 'write' && params.key) {
        runtimeState.memory[params.key] = params.value;
      }
      return {
        mode,
        operation: op,
        key: params.key || null,
        value: op === 'read' ? runtimeState.memory[params.key] ?? null : params.value ?? null,
        memoryKeys: Object.keys(runtimeState.memory),
      };
    }
    case 'code.transform': {
      const code = String(params.code || 'return inputs;');
      const sandbox = vm.createContext({ inputs: runtimeState.inputs, params, Math, JSON, Number, String, Array, Object });
      const result = vm.runInContext(\`(() => { \${code} })()\`, sandbox, { timeout: 500 });
      return { mode, runtime: 'node:vm', result };
    }
    case 'agent.delegate': {
      return {
        mode,
        targetAgentId: params.targetAgentId || null,
        objective: params.objective || step.title,
        status: mode === 'live' ? 'READY_FOR_ORCHESTRATOR_DISPATCH' : 'DRY_RUN_DELEGATION_PREVIEW',
      };
    }
    case 'email.send': {
      return {
        mode,
        status: mode === 'live' ? 'READY_FOR_SMTP_TRANSPORT' : 'DRY_RUN_PREVIEW',
        to: params.to,
        subject: params.subject,
        body: params.body,
      };
    }
    default:
      return { mode, capability: step.capability, executedParams: params };
  }
}

export async function runAgent(options = {}) {
  const mode = options.mode || 'dry_run';
  const inputs = { ...DEFAULT_INPUTS, ...(options.inputs || {}) };
  const autoApprove = Boolean(options.autoApprove);
  const auditLog = [];
  const runtimeState = { inputs, memory: {} };
  const rl = autoApprove ? null : readline.createInterface({ input: inputStream, output: outputStream });

  console.log(\`\\n[Echoform Agent] Starting "\${AGENT_SPEC.name}" in \${mode.toUpperCase()} mode...\`);

  try {
    for (const step of AGENT_SPEC.blueprint) {
      const resolvedParams = interpolate(step.actionParams, inputs);
      if (step.requiresHumanApproval && !autoApprove && rl) {
        const approved = await promptApproval(rl, step, resolvedParams);
        if (!approved) {
          auditLog.push({ step: step.order, title: step.title, status: 'rejected' });
          console.log(\`[Cancelled] Step \${step.order} rejected by operator.\`);
          return { status: 'cancelled', auditLog };
        }
      }

      const output = await executeCapability(step, resolvedParams, mode, runtimeState);
      auditLog.push({
        step: step.order,
        title: step.title,
        capability: step.capability,
        status: 'completed',
        timestamp: new Date().toISOString(),
        output,
      });
      console.log(\`[OK] Step \${step.order}/\${AGENT_SPEC.blueprint.length}: \${step.title}\`);
    }
    console.log(\`\\n[Echoform Agent] "\${AGENT_SPEC.name}" finished successfully.\`);
    return { status: 'completed', auditLog };
  } finally {
    if (rl) rl.close();
  }
}

if (import.meta.url === \`file://\${process.argv[1]}\`) {
  const cli = parseCliArgs(process.argv.slice(2));
  runAgent(cli).then((result) => {
    console.log('\\nAudit Summary:', JSON.stringify(result, null, 2));
    process.exit(result.status === 'completed' ? 0 : 1);
  });
}
`;

  return {
    format: 'node_script',
    filename: `${agent.codename}.mjs`,
    mimeType: 'text/javascript',
    content,
  };
}

function generateMcpToolExport(agent: AgentSpec): ExportBundle {
  const mcpManifest = {
    mcpVersion: '2024-11-05',
    server: {
      name: `echoform-${agent.codename}`,
      version: `${agent.version}.0.0`,
      description: agent.description,
    },
    tools: [
      {
        name: `run_${agent.codename.replace(/-/g, '_')}`,
        description: `${agent.name}: ${agent.tagline}. Supports dry_run and live modes with maker-checker approval gates.`,
        inputSchema: {
          type: 'object',
          properties: {
            mode: {
              type: 'string',
              enum: ['dry_run', 'live'],
              default: 'dry_run',
              description: 'Execution mode for the workflow agent.',
            },
            inputs: buildInputJsonSchema(agent),
          },
          required: ['inputs'],
        },
        annotations: {
          title: agent.name,
          readOnlyHint: false,
          destructiveHint: agent.blueprint.some((b) => b.requiresHumanApproval),
          idempotentHint: true,
          requiresHumanApproval: agent.blueprint.some((b) => b.requiresHumanApproval),
        },
      },
      ...agent.tools.map((tool) => ({
        name: `${agent.codename.replace(/-/g, '_')}_${tool.capability.replace(/\./g, '_')}`,
        description: tool.description,
        inputSchema: {
          type: 'object',
          properties: Object.fromEntries(
            Object.entries(tool.configSchema).map(([k, v]) => [k, { type: 'string', description: v }])
          ),
        },
        annotations: {
          title: tool.name,
          requiresHumanApproval: tool.requiresApproval,
        },
      })),
    ],
    prompts: [
      {
        name: `${agent.codename}_system_prompt`,
        description: `Operational system prompt for ${agent.name}`,
        text: agent.systemPrompt,
      },
    ],
  };

  return {
    format: 'mcp_tool',
    filename: `${agent.codename}.mcp.json`,
    mimeType: 'application/json',
    content: JSON.stringify(mcpManifest, null, 2),
  };
}

function generatePromptSpecExport(agent: AgentSpec): ExportBundle {
  const openAiFunctionTools = agent.tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.capability.replace(/\./g, '_'),
      description: `${tool.name}: ${tool.description}${
        tool.requiresApproval ? ' (REQUIRES HUMAN APPROVAL BEFORE EXECUTION)' : ''
      }`,
      parameters: {
        type: 'object',
        properties: Object.fromEntries(
          Object.entries(tool.configSchema).map(([key, schemaType]) => [
            key,
            {
              type: schemaType === 'number' ? 'number' : 'string',
              description: `Parameter ${key} (${schemaType})`,
            },
          ])
        ),
      },
    },
  }));

  const spec = {
    agentName: agent.name,
    codename: agent.codename,
    version: agent.version,
    persona: agent.persona,
    systemPrompt: agent.systemPrompt,
    trigger: agent.trigger,
    inputSchema: buildInputJsonSchema(agent),
    functionCallingTools: openAiFunctionTools,
    guardrails: agent.guardrails,
    edgeCaseRules: agent.edgeCaseRules,
    successCriteria: agent.successCriteria,
    blueprint: agent.blueprint.map((step) => ({
      order: step.order,
      title: step.title,
      capability: step.capability,
      requiresHumanApproval: step.requiresHumanApproval,
      approvalPrompt: step.approvalPrompt,
      condition: step.condition,
      onError: step.onError,
    })),
  };

  return {
    format: 'prompt_spec',
    filename: `${agent.codename}.prompt-spec.json`,
    mimeType: 'application/json',
    content: JSON.stringify(spec, null, 2),
  };
}

function generateSopMarkdownExport(agent: AgentSpec): ExportBundle {
  const inputRows =
    agent.inputs.length > 0
      ? agent.inputs
          .map(
            (v) =>
              `| \`${v.name}\` | ${v.label} | \`${v.type}\` | ${v.required ? 'Yes' : 'No'} | ${
                v.exampleValue ?? '—'
              } | ${v.description} |`
          )
          .join('\n')
      : '| *(none)* | — | — | — | — | — |';

  const stepSections = agent.blueprint
    .map((step) => {
      const approvalBadge = step.requiresHumanApproval
        ? ' **[MAKER-CHECKER APPROVAL GATE]**'
        : '';
      return [
        `### Step ${step.order}: ${step.title}${approvalBadge}`,
        `- **Capability:** \`${step.capability}\``,
        `- **Description:** ${step.description}`,
        step.condition ? `- **Condition:** ${step.condition}` : '',
        step.requiresHumanApproval
          ? `- **Approval Prompt:** ${step.approvalPrompt ?? 'Human sign-off required before proceeding.'}`
          : '',
        `- **Error Handling:** \`${step.onError}\` (max retries: ${step.maxRetries})`,
        `- **Action Parameters:**`,
        '```json',
        JSON.stringify(step.actionParams, null, 2),
        '```',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n\n');

  const edgeCaseRows = agent.edgeCaseRules
    .map((r) => `| ${r.condition} | ${r.action} |`)
    .join('\n');

  const md = `# Standard Operating Procedure (SOP): ${agent.name}

> **Tagline:** ${agent.tagline}
> **Codename:** \`${agent.codename}\` | **Version:** v${agent.version} | **Platform:** \`${agent.targetPlatform}\` | **Status:** \`${agent.status}\`

## 1. Executive Overview
${agent.description}

- **Operational Role:** ${agent.persona.role}
- **Tone & Style:** ${agent.persona.tone} — ${agent.persona.communicationStyle}
- **Trigger Policy:** \`${agent.trigger.type}\`${
    agent.trigger.cronExpression ? ` (\`${agent.trigger.cronExpression}\`)` : ''
  } — ${agent.trigger.description}

## 2. Required Inputs & Parameters

| Variable | Label | Type | Required | Example | Description |
| --- | --- | --- | --- | --- | --- |
${inputRows}

## 3. Multi-Platform Execution Runbook

${stepSections}

## 4. Maker-Checker Controls & Compliance Guardrails
${agent.guardrails.map((g, i) => `${i + 1}. ${g}`).join('\n')}

## 5. Exception & Escalation Matrix

| Condition / Failure Mode | Mandatory Agent Response |
| --- | --- |
${edgeCaseRows}

## 6. Verification & Completion Criteria
${agent.successCriteria.map((c) => `- [ ] ${c}`).join('\n')}

---
*Generated by Echoform AI Agent Studio on ${new Date().toISOString()}*
`;

  return {
    format: 'sop_markdown',
    filename: `${agent.codename}.sop.md`,
    mimeType: 'text/markdown',
    content: md,
  };
}

export function exportAgentSpec(
  agent: AgentSpec,
  format: ExportBundle['format']
): ExportBundle {
  switch (format) {
    case 'json':
      return generateJsonExport(agent);
    case 'node_script':
      return generateNodeScriptExport(agent);
    case 'mcp_tool':
      return generateMcpToolExport(agent);
    case 'prompt_spec':
      return generatePromptSpecExport(agent);
    case 'sop_markdown':
      return generateSopMarkdownExport(agent);
    default:
      return generateJsonExport(agent);
  }
}
