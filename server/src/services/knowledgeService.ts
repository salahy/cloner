import type {
  AgentChatCitation,
  AgentChatMessage,
  AgentKnowledgeDoc,
  AgentMemoryItem,
  AgentRun,
  AgentSpec,
} from '@cloner/shared';
import type { ClonerDatabase } from '../db/database.js';
import type { ActorContext } from './actorContext.js';
import { callStructuredAI, getEffectiveProvider } from './aiProviders.js';
import { appendAudit } from './auditService.js';

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'are',
  'was',
  'were',
  'have',
  'has',
  'had',
  'not',
  'but',
  'you',
  'your',
  'our',
  'can',
  'will',
  'should',
  'would',
  'could',
  'what',
  'when',
  'where',
  'which',
  'who',
  'how',
  'why',
  'into',
  'onto',
  'over',
  'under',
  'about',
  'after',
  'before',
  'between',
  'through',
  'during',
  'also',
  'then',
  'than',
  'they',
  'them',
  'their',
  'there',
  'been',
  'being',
  'does',
  'did',
  'done',
  'please',
  'tell',
  'show',
]);

export function chunkDocument(content: string, chunkSize = 480, overlap = 80): string[] {
  const cleaned = content.trim();
  if (!cleaned) return [];
  if (cleaned.length <= chunkSize) return [cleaned];

  const paragraphs = cleaned
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let current = '';

  for (const para of paragraphs) {
    if (para.length > chunkSize) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      let cursor = 0;
      while (cursor < para.length) {
        const slice = para.slice(cursor, cursor + chunkSize).trim();
        if (slice) chunks.push(slice);
        if (cursor + chunkSize >= para.length) break;
        cursor += Math.max(120, chunkSize - overlap);
      }
      continue;
    }

    if (!current) {
      current = para;
    } else if (current.length + 2 + para.length <= chunkSize) {
      current = `${current}\n\n${para}`;
    } else {
      chunks.push(current);
      const tail = current.slice(-overlap).trim();
      current = tail && tail.length + 2 + para.length <= chunkSize ? `${tail}\n\n${para}` : para;
    }
  }

  if (current) {
    chunks.push(current);
  }

  return chunks.length > 0 ? chunks : [cleaned.slice(0, chunkSize)];
}

export function tokenizeForSearch(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/^[-_]+|[-_]+$/g, ''))
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

export async function addKnowledgeDocument(
  db: ClonerDatabase,
  agentId: string,
  payload: {
    title: string;
    sourceType: AgentKnowledgeDoc['sourceType'];
    content: string;
  },
  actor: ActorContext
): Promise<AgentKnowledgeDoc> {
  const chunks = chunkDocument(payload.content);
  const doc = await db.addKnowledgeDoc({
    agentId,
    title: payload.title,
    sourceType: payload.sourceType,
    content: payload.content,
    chunkCount: Math.max(1, chunks.length),
    createdBy: actor.name,
  });

  await appendAudit(db, {
    actorId: actor.id,
    actorName: actor.name,
    actorRole: actor.role,
    appSource: 'workforce',
    action: 'knowledge.indexed',
    resourceType: 'agent',
    resourceId: agentId,
    summary: `Indexed knowledge document "${doc.title}" (${doc.sourceType}, ${doc.chunkCount} chunk(s), ${doc.sizeBytes} bytes).`,
    outcome: 'success',
    metadata: { docId: doc.id, sourceType: doc.sourceType, chunkCount: doc.chunkCount },
  });

  return doc;
}

/**
 * Genuine BM25 / TF-IDF chunked retrieval over an agent's indexed Knowledge Base documents.
 */
export async function searchKnowledge(
  db: ClonerDatabase,
  agentId: string,
  query: string,
  topK = 3
): Promise<AgentChatCitation[]> {
  const docs = await db.listKnowledgeDocs(agentId);
  if (docs.length === 0) return [];

  const queryTokens = tokenizeForSearch(query);
  const rawQueryLower = query.trim().toLowerCase();

  interface IndexedChunk {
    docId: string;
    docTitle: string;
    titleTokens: Set<string>;
    text: string;
    tokens: string[];
    termFreqs: Map<string, number>;
  }

  const corpus: IndexedChunk[] = [];
  for (const doc of docs) {
    const titleTokens = new Set(tokenizeForSearch(doc.title));
    const chunks = chunkDocument(doc.content);
    for (const chunkText of chunks) {
      const tokens = tokenizeForSearch(chunkText);
      const termFreqs = new Map<string, number>();
      for (const tok of tokens) {
        termFreqs.set(tok, (termFreqs.get(tok) ?? 0) + 1);
      }
      corpus.push({
        docId: doc.id,
        docTitle: doc.title,
        titleTokens,
        text: chunkText,
        tokens,
        termFreqs,
      });
    }
  }

  if (corpus.length === 0) return [];

  // If query is empty or only stop words, return leading excerpts from top docs
  if (queryTokens.length === 0) {
    return corpus.slice(0, topK).map((c, idx) => ({
      docId: c.docId,
      docTitle: c.docTitle,
      excerpt: c.text.slice(0, 320),
      score: Number(Math.max(0.25, 0.65 - idx * 0.1).toFixed(2)),
    }));
  }

  const N = corpus.length;
  const avgDl = corpus.reduce((sum, c) => sum + Math.max(1, c.tokens.length), 0) / N;
  const k1 = 1.5;
  const b = 0.75;

  const uniqueQueryTerms = Array.from(new Set(queryTokens));
  const docFreq = new Map<string, number>();
  for (const term of uniqueQueryTerms) {
    let df = 0;
    for (const chunk of corpus) {
      if (chunk.termFreqs.has(term) || chunk.titleTokens.has(term)) {
        df += 1;
      }
    }
    docFreq.set(term, df);
  }

  const scored: Array<{ chunk: IndexedChunk; rawScore: number }> = [];

  for (const chunk of corpus) {
    let score = 0;
    const dl = Math.max(1, chunk.tokens.length);

    for (const term of uniqueQueryTerms) {
      const df = docFreq.get(term) ?? 0;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      const tf = chunk.termFreqs.get(term) ?? 0;

      if (tf > 0) {
        score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (dl / avgDl))));
      }
      if (chunk.titleTokens.has(term)) {
        score += idf * 0.6;
      }
      // Substring boost for domain codes like WR-88412, MT103, $25,000, OFAC
      if (tf === 0 && term.length >= 4 && chunk.text.toLowerCase().includes(term)) {
        score += idf * 0.45;
      }
    }

    if (rawQueryLower.length >= 4 && chunk.text.toLowerCase().includes(rawQueryLower)) {
      score += 1.2;
    }

    if (score > 0) {
      scored.push({ chunk, rawScore: score });
    }
  }

  scored.sort((a, bItem) => bItem.rawScore - a.rawScore);

  const top = scored.slice(0, Math.max(1, topK));
  if (top.length === 0) return [];

  const maxRaw = Math.max(top[0].rawScore, 1);
  return top.map(({ chunk, rawScore }) => {
    const normalized = Math.min(0.99, Math.max(0.15, (rawScore / (maxRaw + 0.35)) * 0.99));
    return {
      docId: chunk.docId,
      docTitle: chunk.docTitle,
      excerpt: chunk.text.length > 340 ? `${chunk.text.slice(0, 337)}...` : chunk.text,
      score: Number(normalized.toFixed(2)),
    };
  });
}

export function extractMemoryDirective(
  message: string
): { key: string; value: string; kind: AgentMemoryItem['kind'] } | null {
  const trimmed = message.trim();

  const rememberMatch = trimmed.match(/\bremember\s+that\s+([^.!?\n]+[.!?]?)/i);
  if (rememberMatch?.[1]) {
    const value = rememberMatch[1].trim().replace(/\.$/, '');
    const kind: AgentMemoryItem['kind'] = /\b(always|never|must|require|escalate|block)\b/i.test(
      value
    )
      ? 'rule'
      : 'fact';
    const slug = tokenizeForSearch(value).slice(0, 4).join('_') || 'note';
    return { key: `${kind}_${slug}`.slice(0, 48), value, kind };
  }

  const alwaysMatch = trimmed.match(/^(?:please\s+)?(always|never)\s+([^.!?\n]+[.!?]?)/i);
  if (alwaysMatch?.[1] && alwaysMatch?.[2]) {
    const value = `${alwaysMatch[1]} ${alwaysMatch[2].trim()}`.replace(/\.$/, '');
    const slug = tokenizeForSearch(alwaysMatch[2]).slice(0, 4).join('_') || 'directive';
    return { key: `rule_${slug}`.slice(0, 48), value, kind: 'rule' };
  }

  return null;
}

function shouldTriggerRunFromMessage(message: string): boolean {
  return (
    /\b(run|execute|trigger|launch|start\s+(?:a\s+)?run|process)\b/i.test(message) &&
    !/\b(don'?t|do\s+not|never|how\s+to|when\s+do\s+you)\b/i.test(message)
  );
}

function extractRunInputsFromMessage(agent: AgentSpec, message: string): Record<string, unknown> {
  const inputs: Record<string, unknown> = {};
  for (const inp of agent.inputs) {
    if (inp.exampleValue !== undefined) {
      inputs[inp.name] = inp.exampleValue;
    }
  }
  inputs.query = message;

  const wireMatch = message.match(/\b(WR-\d+)\b/i);
  if (wireMatch?.[1]) {
    inputs.reference_id = wireMatch[1].toUpperCase();
    inputs.wire_ref = wireMatch[1].toUpperCase();
  }

  const amountMatch = message.match(/\$([\d,]+(?:\.\d{1,2})?)/);
  if (amountMatch?.[1]) {
    const parsed = Number(amountMatch[1].replace(/,/g, ''));
    if (Number.isFinite(parsed)) {
      inputs.transaction_amount = parsed;
    }
  }

  const emailMatch = message.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  if (emailMatch?.[0]) {
    inputs.recipient_email = emailMatch[0];
  }

  return inputs;
}

export async function chatWithAgent(
  db: ClonerDatabase,
  agent: AgentSpec,
  message: string,
  allowRunTrigger: boolean,
  actor: ActorContext,
  triggerRunFn: (inputs: Record<string, unknown>) => Promise<AgentRun>
): Promise<{
  userMessage: AgentChatMessage;
  assistantMessage: AgentChatMessage;
  triggeredRun?: AgentRun;
}> {
  const trimmed = message.trim();
  const userMessage = await db.addChatMessage({
    agentId: agent.id,
    role: 'user',
    content: trimmed,
  });

  const memoryUpdates: string[] = [];
  const directive = extractMemoryDirective(trimmed);
  if (directive) {
    const savedMem = await db.upsertAgentMemory({
      agentId: agent.id,
      key: directive.key,
      value: directive.value,
      kind: directive.kind,
      updatedBy: actor.name,
    });
    memoryUpdates.push(`${savedMem.key}: ${savedMem.value}`);
    await appendAudit(db, {
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      appSource: 'workforce',
      action: 'memory.captured_from_chat',
      resourceType: 'agent',
      resourceId: agent.id,
      summary: `Agent "${agent.name}" saved persistent ${savedMem.kind} memory "${savedMem.key}".`,
      outcome: 'success',
      metadata: { key: savedMem.key, kind: savedMem.kind },
    });
  }

  const citations = await searchKnowledge(db, agent.id, trimmed, 3);
  const memories = await db.listAgentMemories(agent.id);

  let triggeredRun: AgentRun | undefined;
  if (allowRunTrigger && shouldTriggerRunFromMessage(trimmed)) {
    const runInputs = extractRunInputsFromMessage(agent, trimmed);
    triggeredRun = await triggerRunFn(runInputs);
  }

  const settings = await db.getInternalSettings();
  let replyContent = '';

  if (getEffectiveProvider(settings).provider !== 'local') {
    const aiRes = await callStructuredAI<{ reply?: string }>({
      settings,
      systemPrompt: `${agent.systemPrompt}\n\nYou are chatting directly with an operations user. Cite Knowledge Base excerpts when relevant, honor all Long-Term Memories, and be concise and audit-ready.`,
      userPrompt: JSON.stringify({
        userMessage: trimmed,
        retrievedKnowledge: citations,
        longTermMemories: memories.map((m) => ({ key: m.key, kind: m.kind, value: m.value })),
        memoryUpdatesSaved: memoryUpdates,
        triggeredRun: triggeredRun
          ? { id: triggeredRun.id, status: triggeredRun.status, summary: triggeredRun.summary }
          : null,
        instruction: 'Respond ONLY with JSON: { "reply": "your grounded markdown response" }',
      }),
      maxTokens: 1024,
    });
    if (aiRes?.data?.reply?.trim()) {
      replyContent = aiRes.data.reply.trim();
    }
  }

  if (!replyContent) {
    const sections: string[] = [];

    if (memoryUpdates.length > 0) {
      sections.push(
        `Saved to Long-Term Memory: ${memoryUpdates.map((u) => `\`${u}\``).join('; ')}. I will apply this rule across future conversations and autonomous runs.`
      );
    }

    if (citations.length > 0) {
      const top = citations[0];
      sections.push(
        `Based on **${top.docTitle}** (relevance ${Math.round(top.score * 100)}%):\n> ${top.excerpt}`
      );
      if (citations.length > 1) {
        const extra = citations
          .slice(1)
          .map((c) => `- **${c.docTitle}** (${Math.round(c.score * 100)}%): ${c.excerpt.slice(0, 140)}`)
          .join('\n');
        sections.push(`Additional grounded references:\n${extra}`);
      }
    } else if (memoryUpdates.length === 0 && !triggeredRun) {
      const caps = Array.from(new Set(agent.blueprint.map((b) => b.capability))).join(', ');
      sections.push(
        `I am **${agent.name}** (${agent.persona.role}). My active blueprint covers ${agent.blueprint.length} step(s) using [${caps}]. Add SOPs or policies to my Knowledge Base for grounded RAG citations, tell me "remember that ..." to store a permanent rule, or ask me to "run" a workflow.`
      );
    }

    if (memories.length > 0) {
      const memList = memories
        .slice(0, 4)
        .map((m) => `- [${m.kind}] **${m.key}**: ${m.value}`)
        .join('\n');
      sections.push(`Active Long-Term Memory (${memories.length} item${memories.length === 1 ? '' : 's'}):\n${memList}`);
    }

    if (triggeredRun) {
      sections.push(
        `Triggered Agent Run \`${triggeredRun.id}\` (**${triggeredRun.status.toUpperCase()}**): ${
          triggeredRun.summary ?? `Started ${triggeredRun.steps.length} blueprint step(s).`
        }`
      );
    }

    replyContent = sections.join('\n\n');
  }

  const assistantMessage = await db.addChatMessage({
    agentId: agent.id,
    role: 'assistant',
    content: replyContent,
    citations: citations.length > 0 ? citations : undefined,
    triggeredRunId: triggeredRun?.id,
    memoryUpdates: memoryUpdates.length > 0 ? memoryUpdates : undefined,
  });

  return {
    userMessage,
    assistantMessage,
    triggeredRun,
  };
}
