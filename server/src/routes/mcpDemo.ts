import crypto from 'node:crypto';
import { Router } from 'express';
import type { McpToolDescriptor } from '@cloner/shared';
import type { ClonerDatabase } from '../db/database.js';

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export const DEMO_MCP_SERVER_NAME = 'Echoform Meridian SWIFT & Treasury MCP Server';
export const DEMO_MCP_PROTOCOL_VERSION = '2024-11-05';

export const DEMO_MCP_TOOLS: McpToolDescriptor[] = [
  {
    name: 'swift_parse_mt103',
    description:
      'Parses a SWIFT MT103 wire message or wire reference into structured settlement fields (wireRef, senderBic, currency, amount, counterparty, cutoffRisk).',
    inputSchema: {
      type: 'object',
      properties: {
        rawMessage: {
          type: 'string',
          description: 'Optional raw SWIFT MT103 message block containing :20:, :32A:, :50K:, :59: tags.',
        },
        wireRef: {
          type: 'string',
          description: 'Optional wire reference (e.g., WR-88412) to parse or enrich from settlement records.',
        },
      },
    },
  },
  {
    name: 'fx_convert_currency',
    description:
      'Performs precision live mid-market FX currency conversion across USD, EUR, GBP, AED, SAR, CHF, and JPY with intermediary fee breakdown.',
    inputSchema: {
      type: 'object',
      properties: {
        amount: { type: 'number', description: 'Principal amount to convert.' },
        fromCurrency: {
          type: 'string',
          enum: ['USD', 'EUR', 'GBP', 'AED', 'SAR', 'CHF', 'JPY'],
          description: 'ISO 4217 source currency code.',
        },
        toCurrency: {
          type: 'string',
          enum: ['USD', 'EUR', 'GBP', 'AED', 'SAR', 'CHF', 'JPY'],
          description: 'ISO 4217 target currency code.',
        },
      },
      required: ['amount', 'fromCurrency', 'toCurrency'],
    },
  },
  {
    name: 'sanctions_screen_entity',
    description:
      'Screens a counterparty entity against simulated OFAC SDN, EU CFSP, and UN consolidated watchlists, returning CLEAR or REVIEW_REQUIRED with match score and audit reference.',
    inputSchema: {
      type: 'object',
      properties: {
        entityName: { type: 'string', description: 'Legal entity or counterparty name to screen.' },
        country: { type: 'string', description: 'Optional ISO country code or jurisdiction.' },
      },
      required: ['entityName'],
    },
  },
];

// Mid-market reference rates quoted as units of currency per 1 USD
const FX_RATES_PER_USD: Record<string, number> = {
  USD: 1.0,
  EUR: 0.9215,
  GBP: 0.7885,
  AED: 3.6725,
  SAR: 3.75,
  CHF: 0.881,
  JPY: 154.25,
};

const HIGH_RISK_WATCHLIST_PATTERNS = [
  /\bsanction(ed)?\b/i,
  /\bembargo\b/i,
  /\bofac\b/i,
  /\bsdn\b/i,
  /\bblacklist(ed)?\b/i,
  /\bblocked\s+entity\b/i,
  /\bshell[- ]?offshore\b/i,
  /\bfront[- ]?corp\b/i,
];

async function executeSwiftParseMt103(
  db: ClonerDatabase,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const rawMessage = typeof args.rawMessage === 'string' ? args.rawMessage : '';
  const argWireRef = typeof args.wireRef === 'string' ? args.wireRef.trim() : '';

  const tag20 = rawMessage.match(/:20:([^\r\n]+)/)?.[1]?.trim();
  const tag32A = rawMessage.match(/:32A:(\d{6})([A-Z]{3})([\d,.]+)/);
  const tag50 = rawMessage.match(/:50[AKF]?:([^\r\n]+)/)?.[1]?.trim();
  const tag59 = rawMessage.match(/:59[A]?:([^\r\n]+)/)?.[1]?.trim();
  const bicMatch = rawMessage.match(/\b([A-Z]{6}[A-Z0-9]{2}(?:[A-Z0-9]{3})?)\b/);
  const inlineWireMatch = `${argWireRef} ${rawMessage}`.match(/\b(WR-\d+)\b/i);

  const wireRef = (tag20 || inlineWireMatch?.[1] || argWireRef || 'WR-88412').toUpperCase();
  const liveWire = await db.getWire(wireRef);

  const currency = (tag32A?.[2] ?? liveWire?.currency ?? 'USD').toUpperCase();
  const parsedAmount = tag32A?.[3]
    ? Number(tag32A[3].replace(',', '.'))
    : (liveWire?.instructedAmount ?? 482_500);
  const amount = Number.isFinite(parsedAmount) && parsedAmount > 0 ? parsedAmount : 482_500;
  const settledAmount = liveWire?.settledAmount ?? amount;
  const varianceAmount = liveWire ? liveWire.varianceAmount : 0;
  const counterparty = tag59 || liveWire?.counterparty || 'Apex Industrial GmbH';
  const senderBic = bicMatch?.[1] || 'DEUTDEFFXXX';
  const receiverBic = 'MRDBUS33XXX';
  const valueDate = tag32A?.[1]
    ? `20${tag32A[1].slice(0, 2)}-${tag32A[1].slice(2, 4)}-${tag32A[1].slice(4, 6)}`
    : (liveWire?.valueDate ?? new Date().toISOString().slice(0, 10));

  const cutoffRisk =
    Math.abs(varianceAmount) >= 25_000 || amount >= 250_000
      ? 'HIGH'
      : Math.abs(varianceAmount) > 0
        ? 'MEDIUM'
        : 'LOW';

  return {
    standard: 'SWIFT MT103',
    wireRef,
    senderBic,
    receiverBic,
    originator: tag50 || 'Meridian Global Treasury',
    counterparty,
    currency,
    amount,
    settledAmount,
    varianceAmount,
    valueDate,
    cutoffWindow: liveWire?.cutoffWindow ?? '16:30 EST',
    cutoffRisk,
    ledgerStatus: liveWire?.status ?? 'PARSED_EXTERNAL',
    parsedAt: new Date().toISOString(),
  };
}

function executeFxConvertCurrency(args: Record<string, unknown>): Record<string, unknown> {
  const rawAmount = Number(args.amount);
  const amount = Number.isFinite(rawAmount) ? rawAmount : 100_000;
  const fromCurrency = String(args.fromCurrency ?? 'USD').trim().toUpperCase();
  const toCurrency = String(args.toCurrency ?? 'EUR').trim().toUpperCase();

  const fromRate = FX_RATES_PER_USD[fromCurrency];
  const toRate = FX_RATES_PER_USD[toCurrency];
  if (!fromRate || !toRate) {
    throw new Error(
      `Unsupported currency pair ${fromCurrency}/${toCurrency}. Supported currencies: ${Object.keys(
        FX_RATES_PER_USD
      ).join(', ')}.`
    );
  }

  const exchangeRate = Number((toRate / fromRate).toFixed(6));
  const grossConverted = Number(((amount / fromRate) * toRate).toFixed(2));
  const feeBps = fromCurrency === toCurrency ? 0 : 12; // 0.12% institutional treasury spread
  const feeAmount = Number(((grossConverted * feeBps) / 10_000).toFixed(2));
  const netConvertedAmount = Number((grossConverted - feeAmount).toFixed(2));

  return {
    amount,
    fromCurrency,
    toCurrency,
    midMarketRate: exchangeRate,
    grossConvertedAmount: grossConverted,
    intermediaryFeeBps: feeBps,
    feeAmount,
    netConvertedAmount,
    rateSource: 'Meridian Treasury Mid-Market FX Desk',
    quotedAt: new Date().toISOString(),
  };
}

function executeSanctionsScreenEntity(args: Record<string, unknown>): Record<string, unknown> {
  const entityName = String(args.entityName ?? args.counterparty ?? '').trim();
  if (!entityName) {
    throw new Error('Missing required argument: entityName');
  }
  const country = typeof args.country === 'string' && args.country.trim() ? args.country.trim() : 'UNSPECIFIED';
  const matchedPattern = HIGH_RISK_WATCHLIST_PATTERNS.find((rx) => rx.test(entityName));
  const status: 'CLEAR' | 'REVIEW_REQUIRED' = matchedPattern ? 'REVIEW_REQUIRED' : 'CLEAR';
  const matchScore = matchedPattern ? 0.89 : 0.02;
  const auditRef = `SCR-2026-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

  return {
    entityName,
    country,
    status,
    matchScore,
    listsChecked: ['OFAC-SDN', 'EU-CFSP', 'UN-SC-1267', 'UK-OFSI'],
    matchedList: matchedPattern ? 'OFAC-SDN / Simulated High-Risk Rule' : null,
    recommendation:
      status === 'REVIEW_REQUIRED'
        ? 'Halt settlement immediately and escalate to Tier-2 AML/Sanctions Officer.'
        : 'No watchlist hit detected; cleared to proceed under standard dual-control policy.',
    auditRef,
    screenedAt: new Date().toISOString(),
  };
}

/**
 * Genuine JSON-RPC 2.0 MCP Server Dispatcher.
 * Used both over HTTP (`POST /api/mcp/demo`) and in-process by `mcpClient.ts`
 * so live HTTP deployments and `:memory:` Vitest runs share identical behavior.
 */
export async function dispatchDemoMcpJsonRpc(
  db: ClonerDatabase,
  request: JsonRpcRequest
): Promise<JsonRpcResponse> {
  const id = request.id ?? null;
  if (!request || typeof request !== 'object' || typeof request.method !== 'string') {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
    };
  }

  switch (request.method) {
    case 'initialize':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: DEMO_MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: DEMO_MCP_SERVER_NAME,
            version: '3.0.0',
          },
        },
      };

    case 'notifications/initialized':
      return {
        jsonrpc: '2.0',
        id,
        result: { ok: true },
      };

    case 'tools/list':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: DEMO_MCP_TOOLS,
        },
      };

    case 'tools/call': {
      const params = request.params ?? {};
      const toolName = typeof params.name === 'string' ? params.name.trim() : '';
      const toolArgs =
        params.arguments && typeof params.arguments === 'object'
          ? (params.arguments as Record<string, unknown>)
          : {};

      try {
        let output: Record<string, unknown>;
        if (toolName === 'swift_parse_mt103') {
          output = await executeSwiftParseMt103(db, toolArgs);
        } else if (toolName === 'fx_convert_currency') {
          output = executeFxConvertCurrency(toolArgs);
        } else if (toolName === 'sanctions_screen_entity') {
          output = executeSanctionsScreenEntity(toolArgs);
        } else {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32602,
              message: `Unknown MCP tool "${toolName}". Available tools: ${DEMO_MCP_TOOLS.map(
                (t) => t.name
              ).join(', ')}`,
            },
          };
        }

        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(output) }],
            structuredContent: output,
            isError: false,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: message }],
            isError: true,
          },
        };
      }
    }

    default:
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32601,
          message: `JSON-RPC method not found: ${request.method}`,
        },
      };
  }
}

export function createMcpDemoRouter(db: ClonerDatabase): Router {
  const router = Router();

  router.post('/demo', async (req, res, next) => {
    try {
      const rpcBody = (req.body ?? {}) as JsonRpcRequest;
      const rpcResponse = await dispatchDemoMcpJsonRpc(db, rpcBody);
      res.setHeader('Content-Type', 'application/json');
      res.status(200).json(rpcResponse);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
