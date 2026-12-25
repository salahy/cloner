import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { assertSafeOutboundUrl } from './securityMiddleware.js';

export interface BrowserRunOptions {
  url: string;
  action?: string;
  allowedDomains?: string[];
  uploadsDir?: string;
  timeoutMs?: number;
}

export interface ExtractedLink {
  text: string;
  href: string;
}

export interface BrowserRunResult {
  ok: boolean;
  engine: 'playwright' | 'http-dom-extractor' | 'offline-fallback';
  url: string;
  finalUrl: string;
  statusCode?: number;
  title: string;
  textSummary: string;
  links: ExtractedLink[];
  screenshotUrl?: string;
  latencyMs: number;
  error?: string;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function extractDomFromHtml(html: string, baseUrl: string): {
  title: string;
  textSummary: string;
  links: ExtractedLink[];
} {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1]
    ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ').trim())
    : 'Untitled Web Page';

  const links: ExtractedLink[] = [];
  const linkRegex = /<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = linkRegex.exec(html)) !== null && links.length < 15) {
    const rawHref = match[1].trim();
    const rawText = decodeHtmlEntities(match[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    try {
      const resolvedHref = new URL(rawHref, baseUrl).toString();
      if (/^https?:\/\//i.test(resolvedHref)) {
        links.push({ text: rawText || resolvedHref, href: resolvedHref });
      }
    } catch {
      // ignore invalid hrefs
    }
  }

  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');

  const textSummary = decodeHtmlEntities(stripped)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1500);

  return { title, textSummary, links };
}

async function tryPlaywrightExecution(
  targetUrl: string,
  timeoutMs: number,
  uploadsDir?: string
): Promise<Omit<BrowserRunResult, 'latencyMs'> | null> {
  try {
    // Dynamic optional import so server runs cleanly even in slim containers without Playwright installed
    const moduleName = 'playwright';
    const pw = (await import(moduleName).catch(() => null)) as {
      chromium?: {
        launch: (opts: { headless: boolean }) => Promise<{
          newPage: () => Promise<{
            goto: (url: string, opts: { waitUntil: string; timeout: number }) => Promise<{ status: () => number } | null>;
            title: () => Promise<string>;
            url: () => string;
            evaluate: <T>(fn: () => T) => Promise<T>;
            screenshot: (opts: { path: string; fullPage: boolean }) => Promise<Buffer>;
          }>;
          close: () => Promise<void>;
        }>;
      };
    } | null;

    if (!pw?.chromium) {
      return null;
    }

    const browser = await pw.chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const response = await page.goto(targetUrl, {
        waitUntil: 'domcontentloaded',
        timeout: timeoutMs,
      });
      const title = (await page.title()) || 'Untitled Page';
      const finalUrl = page.url();
      const extracted = await page.evaluate(() => {
        const doc = globalThis as unknown as {
          document?: {
            body?: { innerText?: string };
            querySelectorAll?: (sel: string) => Array<{ href?: string; textContent?: string }>;
          };
        };
        const text = (doc.document?.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 1500);
        const anchors = Array.from(doc.document?.querySelectorAll?.('a[href]') ?? [])
          .slice(0, 15)
          .map((a) => ({
            href: String(a.href ?? ''),
            text: String(a.textContent ?? '').replace(/\s+/g, ' ').trim(),
          }))
          .filter((a) => a.href.startsWith('http'));
        return { text, anchors };
      });

      let screenshotUrl: string | undefined;
      if (uploadsDir && fs.existsSync(uploadsDir)) {
        const filename = `browser-${crypto.randomBytes(6).toString('hex')}.png`;
        const outPath = path.join(uploadsDir, filename);
        await page.screenshot({ path: outPath, fullPage: false });
        screenshotUrl = `/uploads/${filename}`;
      }

      return {
        ok: true,
        engine: 'playwright',
        url: targetUrl,
        finalUrl,
        statusCode: response?.status() ?? 200,
        title,
        textSummary: extracted.text,
        links: extracted.anchors,
        screenshotUrl,
      };
    } finally {
      await browser.close();
    }
  } catch {
    return null;
  }
}

/**
 * Executes a real headless browser / HTML DOM extraction step for external URLs.
 * - Enforces SSRF URL Guard and connector allowedDomains BEFORE any network access.
 * - Uses Playwright Chromium when available, otherwise falls back cleanly to safe HTTP DOM extraction.
 * - Never crashes in air-gapped / slim containers.
 */
export async function runRealBrowserStep(options: BrowserRunOptions): Promise<BrowserRunResult> {
  const startMs = Date.now();
  const timeoutMs = options.timeoutMs ?? 8_000;

  // 1. Strict SSRF URL guard + domain allowlist check
  const safeUrl = assertSafeOutboundUrl(options.url, {
    allowLocalhostForDemo: false,
    allowedDomains:
      options.allowedDomains && options.allowedDomains.length > 0
        ? options.allowedDomains
        : undefined,
  });

  // 2. Attempt real Playwright headless Chromium first (if installed in container)
  const pwResult = await tryPlaywrightExecution(safeUrl.toString(), timeoutMs, options.uploadsDir);
  if (pwResult) {
    return {
      ...pwResult,
      latencyMs: Math.max(5, Date.now() - startMs),
    };
  }

  // 3. Safe HTTP HTML/DOM extraction with 8s timeout
  try {
    const res = await fetch(safeUrl.toString(), {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': 'Echoform-BrowserAgent/3.0 (+https://echoform.local)',
        Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    const finalUrl = res.url || safeUrl.toString();
    // Validate redirect destination with SSRF guard as well!
    if (finalUrl !== safeUrl.toString()) {
      assertSafeOutboundUrl(finalUrl, {
        allowLocalhostForDemo: false,
        allowedDomains:
          options.allowedDomains && options.allowedDomains.length > 0
            ? options.allowedDomains
            : undefined,
      });
    }

    const rawBody = await res.text();
    const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
    if (contentType.includes('application/json')) {
      return {
        ok: res.ok,
        engine: 'http-dom-extractor',
        url: safeUrl.toString(),
        finalUrl,
        statusCode: res.status,
        title: `JSON Payload (${safeUrl.hostname})`,
        textSummary: rawBody.slice(0, 1500),
        links: [],
        latencyMs: Math.max(5, Date.now() - startMs),
      };
    }

    const extracted = extractDomFromHtml(rawBody, finalUrl);
    return {
      ok: res.ok,
      engine: 'http-dom-extractor',
      url: safeUrl.toString(),
      finalUrl,
      statusCode: res.status,
      title: extracted.title,
      textSummary: extracted.textSummary,
      links: extracted.links,
      latencyMs: Math.max(5, Date.now() - startMs),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('SSRF Guard')) {
      throw err;
    }
    return {
      ok: false,
      engine: 'offline-fallback',
      url: safeUrl.toString(),
      finalUrl: safeUrl.toString(),
      title: `Unreachable / Offline Target (${safeUrl.hostname})`,
      textSummary: `Safe outbound browser request to ${safeUrl.toString()} could not complete (${message}). URL passed SSRF validation; verify container network egress or Playwright binary.`,
      links: [],
      latencyMs: Math.max(5, Date.now() - startMs),
      error: message,
    };
  }
}
