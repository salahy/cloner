import type {
  EnterpriseConnector,
  McpDiscoveryResult,
  McpToolCallResult,
  McpToolDescriptor,
} from '@cloner/shared';
import type { JsonRpcRequest, JsonRpcResponse } from '../routes/mcpDemo.js';
import { assertSafeOutboundUrlAsync } from './securityMiddleware.js';

export type LocalMcpDispatcher = (
  req: JsonRpcRequest
) => JsonRpcResponse | Promise<JsonRpcResponse>;

export function isLocalDemoMcpEndpoint(endpointUrl: string): boolean {
  const trimmed = endpointUrl.trim();
  if (trimmed === '/api/mcp/demo' || trimmed.endsWith('/api/mcp/demo')) {
    return true;
  }
  return false;
}

async function parseMcpHttpResponse(res: Response): Promise<JsonRpcResponse> {
  const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
  const text = await res.text();

  if (!res.ok) {
    throw new Error(`MCP server returned HTTP ${res.status}: ${text.slice(0, 240)}`);
  }

  // Handle Streamable HTTP Server-Sent Events (text/event-stream) framing
  if (contentType.includes('text/event-stream') || text.startsWith('event:') || text.startsWith('data:')) {
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trim();
        if (payload && payload !== '[DONE]') {
          return JSON.parse(payload) as JsonRpcResponse;
        }
      }
    }
    throw new Error('MCP SSE response did not contain a JSON-RPC data payload.');
  }

  return JSON.parse(text) as JsonRpcResponse;
}

async function sendJsonRpc(
  connector: EnterpriseConnector,
  rpcRequest: JsonRpcRequest,
  localDispatch?: LocalMcpDispatcher,
  decryptedSecret?: string
): Promise<JsonRpcResponse> {
  if (isLocalDemoMcpEndpoint(connector.endpointUrl)) {
    if (!localDispatch) {
      throw new Error('Local MCP dispatcher is unavailable for /api/mcp/demo.');
    }
    return await localDispatch(rpcRequest);
  }

  // External Streamable HTTP MCP server: enforce async SSRF URL guard + DNS check + connector allowlist
  const parsedUrl = await assertSafeOutboundUrlAsync(connector.endpointUrl, {
    allowLocalhostForDemo: process.env.NODE_ENV !== 'production',
    allowedDomains: connector.allowedDomains.length > 0 ? connector.allowedDomains : undefined,
  });

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (decryptedSecret && !decryptedSecret.startsWith('vault-managed:')) {
    headers.Authorization = `Bearer ${decryptedSecret}`;
  }

  const res = await fetch(parsedUrl.toString(), {
    method: 'POST',
    redirect: 'error',
    headers,
    body: JSON.stringify(rpcRequest),
    signal: AbortSignal.timeout(10_000),
  });

  return parseMcpHttpResponse(res);
}

/**
 * Speaks real JSON-RPC 2.0 `initialize` + `tools/list` against an MCP connector
 * (either the built-in live `/api/mcp/demo` server or any external Streamable HTTP MCP server).
 */
export async function discoverMcpTools(
  connector: EnterpriseConnector,
  localDispatch?: LocalMcpDispatcher,
  decryptedSecret?: string
): Promise<McpDiscoveryResult> {
  const startMs = Date.now();

  const initResp = await sendJsonRpc(
    connector,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'Echoform MCP Client', version: '3.0.0' },
      },
    },
    localDispatch,
    decryptedSecret
  );

  if (initResp.error) {
    throw new Error(`MCP initialize error (${initResp.error.code}): ${initResp.error.message}`);
  }

  const initResult = (initResp.result ?? {}) as {
    protocolVersion?: string;
    serverInfo?: { name?: string };
  };

  const listResp = await sendJsonRpc(
    connector,
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    },
    localDispatch,
    decryptedSecret
  );

  if (listResp.error) {
    throw new Error(`MCP tools/list error (${listResp.error.code}): ${listResp.error.message}`);
  }

  const listResult = (listResp.result ?? {}) as { tools?: McpToolDescriptor[] };
  const tools: McpToolDescriptor[] = Array.isArray(listResult.tools)
    ? listResult.tools.map((t) => ({
        name: String(t.name ?? ''),
        description: String(t.description ?? ''),
        inputSchema: t.inputSchema,
      }))
    : [];

  return {
    connectorId: connector.id,
    connectorName: connector.name,
    endpointUrl: connector.endpointUrl,
    protocolVersion: initResult.protocolVersion ?? '2024-11-05',
    serverName: initResult.serverInfo?.name ?? connector.name,
    tools,
    latencyMs: Math.max(2, Date.now() - startMs),
    discoveredAt: new Date().toISOString(),
  };
}

/**
 * Speaks real JSON-RPC 2.0 `tools/call` against an MCP connector and parses structured output.
 */
export async function callMcpTool(
  connector: EnterpriseConnector,
  toolName: string,
  args: Record<string, unknown>,
  localDispatch?: LocalMcpDispatcher,
  decryptedSecret?: string
): Promise<McpToolCallResult> {
  const startMs = Date.now();
  try {
    const resp = await sendJsonRpc(
      connector,
      {
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'tools/call',
        params: {
          name: toolName,
          arguments: args ?? {},
        },
      },
      localDispatch,
      decryptedSecret
    );

    const latencyMs = Math.max(2, Date.now() - startMs);

    if (resp.error) {
      return {
        ok: false,
        toolName,
        latencyMs,
        output: null,
        error: `MCP error (${resp.error.code}): ${resp.error.message}`,
      };
    }

    const result = (resp.result ?? {}) as {
      structuredContent?: unknown;
      content?: Array<{ type?: string; text?: string }>;
      isError?: boolean;
    };

    if (result.isError) {
      const errMsg =
        result.content?.map((c) => c.text ?? '').join('\n').trim() || 'MCP tool returned error';
      return {
        ok: false,
        toolName,
        latencyMs,
        output: result,
        error: errMsg,
      };
    }

    let output: unknown = result.structuredContent;
    if (output === undefined) {
      const textContent = result.content
        ?.filter((c) => c.type === 'text' && typeof c.text === 'string')
        .map((c) => c.text!)
        .join('\n')
        .trim();
      if (textContent) {
        try {
          output = JSON.parse(textContent);
        } catch {
          output = textContent;
        }
      } else {
        output = result;
      }
    }

    return {
      ok: true,
      toolName,
      latencyMs,
      output,
    };
  } catch (err) {
    return {
      ok: false,
      toolName,
      latencyMs: Math.max(2, Date.now() - startMs),
      output: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
