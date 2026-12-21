#!/usr/bin/env node
// MCP stdio server for Local Browser (Option B: Chrome DevTools Protocol).
// No extension and no local bridge. It talks to Chrome directly on 127.0.0.1.
// Needs Node.js 22+ (built-in fetch and WebSocket).

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && !(key in process.env)) process.env[key] = value;
  }
}

loadEnv(path.join(__dirname, '.env'));

const CDP_HOST = process.env.CDP_HOST || '127.0.0.1';
const CDP_PORT = Number(process.env.CDP_PORT || 9222);
const CDP_BASE = `http://${CDP_HOST}:${CDP_PORT}`;
const FIXED_TAB_INDEX = (() => {
  const raw = process.env.CDP_TAB_INDEX;
  if (raw === undefined || String(raw).trim() === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
})();
const MAX_PAGE_CHARS = Math.max(1000, Number(process.env.MAX_PAGE_CHARS || 100000));
const DEFAULT_MAX_CHARS = Math.min(50000, MAX_PAGE_CHARS);

if (typeof fetch !== 'function' || typeof WebSocket !== 'function') {
  console.error('This server needs Node.js 22 or newer (built-in fetch and WebSocket).');
  process.exit(1);
}

const TOOLS = [
  {
    name: 'browser_status',
    description:
      'Check the connection to Chrome DevTools Protocol and list open http/https tabs. Use the listed index for the "tab" argument of other tools.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'browser_read_page',
    description:
      'Read an open Chrome tab through Chrome DevTools Protocol and return its visible content as clean Markdown or plain text.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['markdown', 'text'],
          description: 'Output format. Default: markdown.',
        },
        max_chars: {
          type: 'integer',
          minimum: 1000,
          maximum: MAX_PAGE_CHARS,
          description: `Maximum characters to return. Default: ${DEFAULT_MAX_CHARS}.`,
        },
        tab: {
          type: 'integer',
          minimum: 0,
          description: 'Tab index from browser_status. Default: the active (focused) tab, or CDP_TAB_INDEX if set.',
        },
      },
    },
  },
  {
    name: 'browser_get_selection',
    description: 'Return the text the user has selected in an open Chrome tab.',
    inputSchema: {
      type: 'object',
      properties: {
        tab: {
          type: 'integer',
          minimum: 0,
          description: 'Tab index from browser_status. Default: the active (focused) tab, or CDP_TAB_INDEX if set.',
        },
      },
    },
  },
];

// ---------------------------------------------------------------------------
// CDP client
// ---------------------------------------------------------------------------

function chromeHint() {
  return `Cannot reach Chrome DevTools Protocol at ${CDP_BASE}. Start Chrome with "--remote-debugging-port=${CDP_PORT}" and a separate "--user-data-dir" profile.`;
}

async function fetchJson(pathname, timeoutMs = 3000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(CDP_BASE + pathname, { signal: ctrl.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`Timed out after ${timeoutMs} ms while calling Chrome DevTools Protocol at ${CDP_BASE}.`);
    }
    throw new Error(chromeHint());
  } finally {
    clearTimeout(timer);
  }
}

async function listPageTabs() {
  const targets = await fetchJson('/json/list');
  if (!Array.isArray(targets)) return [];
  return targets
    .filter((t) => t && t.type === 'page' && typeof t.url === 'string' && /^https?:\/\//i.test(t.url))
    .map((t, index) => ({
      index,
      id: t.id,
      title: t.title || '',
      url: t.url,
      webSocketDebuggerUrl: t.webSocketDebuggerUrl,
    }));
}

async function tabState(tab) {
  try {
    const value = await cdpEvaluate(
      tab.webSocketDebuggerUrl,
      "({ focused: document.hasFocus(), visible: document.visibilityState === 'visible' })",
      1500
    );
    return {
      focused: !!(value && value.focused),
      visible: !!(value && value.visible),
    };
  } catch {
    return { focused: false, visible: false };
  }
}

async function withActiveFlags(tabs) {
  const states = await Promise.all(tabs.map((tab) => tabState(tab)));
  let activeIndex = states.findIndex((s) => s.focused);
  if (activeIndex < 0) activeIndex = states.findIndex((s) => s.visible);
  if (activeIndex < 0 && tabs.length > 0) activeIndex = 0;
  return tabs.map((tab, i) => ({ ...tab, active: i === activeIndex, focused: states[i].focused }));
}

async function pickTab(args) {
  const tabs = await listPageTabs();
  if (tabs.length === 0) {
    throw new Error('Chrome has no open http/https tabs. Open a page in the debug Chrome window first.');
  }

  let index;
  if (args && args.tab !== undefined && args.tab !== null) {
    index = Number(args.tab);
    if (!Number.isInteger(index) || index < 0) {
      throw new Error('The "tab" argument must be a non-negative integer.');
    }
  } else if (FIXED_TAB_INDEX !== null) {
    index = FIXED_TAB_INDEX;
  } else {
    const flagged = await withActiveFlags(tabs);
    index = flagged.findIndex((t) => t.active);
    if (index < 0) index = 0;
  }

  if (index >= tabs.length) {
    const list = tabs.map((t) => `[${t.index}] ${t.title || '(no title)'} - ${t.url}`).join('\n');
    throw new Error(`Tab index ${index} is out of range. Open tabs:\n${list}`);
  }
  if (!tabs[index].webSocketDebuggerUrl) {
    throw new Error('Chrome tab has no WebSocket debugger URL.');
  }
  return tabs[index];
}

function cdpEvaluate(wsUrl, expression, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let ws;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (ws) ws.close();
      } catch {
        // Ignore.
      }
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error('CDP request timed out.')), timeoutMs);

    try {
      ws = new WebSocket(wsUrl);
    } catch (err) {
      finish(reject, new Error('Cannot open CDP WebSocket: ' + (err && err.message ? err.message : String(err))));
      return;
    }

    ws.addEventListener('open', () => {
      try {
        ws.send(
          JSON.stringify({
            id: 1,
            method: 'Runtime.evaluate',
            params: { expression, returnByValue: true, awaitPromise: true },
          })
        );
      } catch (err) {
        finish(reject, err);
      }
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg.id !== 1) return;
      if (msg.error) {
        finish(reject, new Error(msg.error.message || 'CDP error'));
        return;
      }
      const r = msg.result;
      if (r && r.exceptionDetails) {
        const desc =
          (r.exceptionDetails.exception && r.exceptionDetails.exception.description) ||
          r.exceptionDetails.text ||
          'Page script error';
        finish(reject, new Error(desc));
        return;
      }
      finish(resolve, r && r.result ? r.result.value : undefined);
    });

    ws.addEventListener('error', () => {
      finish(
        reject,
        new Error(
          'CDP WebSocket error. If Chrome rejected the connection origin, start Chrome with --remote-allow-origins=* (localhost only).'
        )
      );
    });

    ws.addEventListener('close', () => {
      if (!settled) finish(reject, new Error('CDP WebSocket closed before a response arrived.'));
    });
  });
}

// Serialized into the page and run with Runtime.evaluate.
function extractPageInTab(opts) {
  const mode = opts && opts.mode === 'text' ? 'text' : 'markdown';
  const url = location.href;
  const title = document.title || '';
  const selection = window.getSelection ? window.getSelection().toString() : '';

  const skipTags = new Set([
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'TEMPLATE',
    'SVG',
    'CANVAS',
    'IFRAME',
    'OBJECT',
    'EMBED',
    'VIDEO',
    'AUDIO',
    'HEAD',
    'META',
    'LINK',
    'NAV',
    'ASIDE',
  ]);

  const mainEl = document.querySelector('main') || document.querySelector('[role="main"]');
  const articleEl = document.querySelector('article');
  const root = mainEl || articleEl || document.body || document.documentElement;
  if (!root) return { title, url, content: '', mode, charCount: 0, selection };

  function collapse(s) {
    return String(s || '')
      .replace(/\r/g, '')
      .replace(/[ \t]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function isHidden(el) {
    if (el.hasAttribute && el.hasAttribute('hidden')) return true;
    const style = el.getAttribute ? el.getAttribute('style') || '' : '';
    return /display\s*:\s*none|visibility\s*:\s*hidden/i.test(style);
  }

  function resolveUrl(href) {
    try {
      return new URL(href, location.href).href;
    } catch {
      return href;
    }
  }

  function inlineText(node) {
    if (node.nodeType === 3) return node.nodeValue.replace(/\s+/g, ' ');
    if (node.nodeType !== 1) return '';
    const tag = node.tagName;
    if (skipTags.has(tag) || isHidden(node)) return '';
    if (tag === 'BR') return '\n';
    if (tag === 'IMG') {
      const alt = (node.getAttribute('alt') || '').trim();
      return alt ? '![' + alt + ']' : '';
    }

    const inner = Array.from(node.childNodes).map(inlineText).join('');

    if (tag === 'A') {
      const href = node.getAttribute('href');
      const text = inner.trim();
      if (!text) return '';
      if (!href || /^javascript:/i.test(href) || href.startsWith('#')) return text;
      return '[' + text + '](' + resolveUrl(href) + ')';
    }
    if (tag === 'STRONG' || tag === 'B') {
      const t = inner.trim();
      return t ? '**' + t + '**' : '';
    }
    if (tag === 'EM' || tag === 'I') {
      const t = inner.trim();
      return t ? '*' + t + '*' : '';
    }
    if (tag === 'CODE') {
      const t = node.textContent.trim();
      return t ? '`' + t + '`' : '';
    }
    return inner;
  }

  function toMarkdown(rootEl) {
    const lines = [];
    function add(text) {
      if (text !== undefined && text !== null && text !== '') lines.push(text);
    }

    const blockTags =
      /^(DIV|SECTION|ARTICLE|MAIN|HEADER|FOOTER|FORM|P|PRE|BLOCKQUOTE|TABLE|UL|OL|H[1-6]|HR)$/;

    function walk(node, depth) {
      if (node.nodeType === 3) {
        const t = collapse(node.nodeValue);
        if (t) add(t);
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName;
      if (skipTags.has(tag) || isHidden(node)) return;

      if (/^H[1-6]$/.test(tag)) {
        const t = collapse(inlineText(node));
        if (t) {
          add('');
          add('#'.repeat(Number(tag[1])) + ' ' + t);
          add('');
        }
        return;
      }
      if (tag === 'P') {
        const t = collapse(inlineText(node));
        if (t) {
          add('');
          add(t);
          add('');
        }
        return;
      }
      if (tag === 'BR') {
        add('');
        return;
      }
      if (tag === 'HR') {
        add('');
        add('---');
        add('');
        return;
      }
      if (tag === 'PRE') {
        const t = node.textContent.replace(/\r/g, '').replace(/\n+$/, '');
        if (t.trim()) {
          add('');
          add('```');
          add(t);
          add('```');
          add('');
        }
        return;
      }
      if (tag === 'BLOCKQUOTE') {
        const inner = collapse(Array.from(node.childNodes).map(inlineText).join(''));
        if (inner) {
          add('');
          inner.split('\n').forEach((line) => add('> ' + line));
          add('');
        }
        return;
      }
      if (tag === 'UL' || tag === 'OL') {
        const ordered = tag === 'OL';
        let index = 0;
        const indent = '  '.repeat(Math.max(0, depth - 1));
        for (const child of Array.from(node.children)) {
          if (child.tagName !== 'LI') continue;
          index += 1;
          const marker = ordered ? index + '. ' : '- ';
          const inlineParts = [];
          const nested = [];
          for (const part of Array.from(child.childNodes)) {
            if (
              part.nodeType === 1 &&
              (part.tagName === 'UL' || part.tagName === 'OL' || part.tagName === 'PRE')
            ) {
              nested.push(part);
              if (part.tagName === 'PRE') {
                const preText = part.textContent.trim();
                if (preText) inlineParts.push(' ' + preText.replace(/\s+/g, ' '));
              }
            } else {
              inlineParts.push(inlineText(part));
            }
          }
          const text = collapse(inlineParts.join(' '));
          add(indent + marker + text);
          for (const nestedPart of nested) {
            if (nestedPart.tagName === 'PRE') continue;
            walk(nestedPart, depth + 1);
          }
        }
        add('');
        return;
      }
      if (tag === 'TABLE') {
        for (const row of Array.from(node.querySelectorAll('tr'))) {
          const cells = Array.from(row.children)
            .filter((c) => c.tagName === 'TH' || c.tagName === 'TD')
            .map((c) => collapse(c.textContent));
          if (cells.length) add('| ' + cells.join(' | ') + ' |');
        }
        add('');
        return;
      }
      if (tag === 'CODE') {
        const t = inlineText(node).trim();
        if (t) add(t);
        return;
      }

      const hasBlockChild = Array.from(node.childNodes).some(
        (c) => c.nodeType === 1 && blockTags.test(c.tagName)
      );
      if (hasBlockChild) {
        for (const c of Array.from(node.childNodes)) walk(c, depth);
        return;
      }

      const t = collapse(inlineText(node));
      if (t) {
        add('');
        add(t);
        add('');
      }
    }

    walk(rootEl, 0);
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  let content;
  if (mode === 'text') {
    const raw = root.innerText || root.textContent || '';
    content = raw
      .replace(/\r/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  } else {
    content = toMarkdown(root);
  }

  content = content.slice(0, 400000);
  return { title, url, content, mode, charCount: content.length, selection };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

function textResult(text, isError = false) {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

function clampMaxChars(value) {
  let maxChars = Number.isFinite(Number(value)) ? Math.floor(Number(value)) : DEFAULT_MAX_CHARS;
  maxChars = Math.max(1000, Math.min(MAX_PAGE_CHARS, maxChars));
  return maxChars;
}

async function callTool(name, input) {
  const args = input && typeof input === 'object' ? input : {};

  if (name === 'browser_status') {
    const tabs = await listPageTabs();
    let browser = 'unknown';
    try {
      const version = await fetchJson('/json/version');
      browser = version.Browser || 'unknown';
    } catch {
      // Keep unknown.
    }
    const marked = tabs.length ? await withActiveFlags(tabs) : [];
    const lines = [
      `CDP endpoint: ${CDP_BASE}`,
      `Chrome: ${browser}`,
      `Open http/https tabs: ${tabs.length}`,
      ...marked.map((t) => `  [${t.index}]${t.active ? ' (active)' : ''} ${t.title || '(no title)'} - ${t.url}`),
    ];
    if (tabs.length === 0) {
      lines.push('Open a page in the debug Chrome window first.');
    } else if (FIXED_TAB_INDEX !== null) {
      lines.push(`Default tab: fixed index ${FIXED_TAB_INDEX} (CDP_TAB_INDEX).`);
    } else {
      lines.push('Default tab: the active (focused) tab. Pass "tab" to read another one.');
    }
    return textResult(lines.join('\n'));
  }

  if (name === 'browser_read_page') {
    const mode = args.mode === 'text' ? 'text' : 'markdown';
    const maxChars = clampMaxChars(args.max_chars);
    const tab = await pickTab(args);

    const expression = `(${extractPageInTab.toString()})(${JSON.stringify({ mode })})`;
    const page = await cdpEvaluate(tab.webSocketDebuggerUrl, expression);
    if (!page) throw new Error('Could not read the page.');

    let content = String(page.content || '');
    const truncated = content.length > maxChars;
    if (truncated) content = content.slice(0, maxChars);

    const parts = [
      `Title: ${page.title || '(no title)'}`,
      `URL: ${page.url || tab.url || ''}`,
      `Format: ${mode}${truncated ? ' (truncated)' : ''}`,
      '',
      content || '(The page has no readable text.)',
    ];
    return textResult(parts.join('\n'));
  }

  if (name === 'browser_get_selection') {
    const tab = await pickTab(args);
    const expression = `(() => {
      const sel = window.getSelection();
      return { text: sel ? sel.toString() : '', title: document.title, url: location.href };
    })()`;
    const sel = await cdpEvaluate(tab.webSocketDebuggerUrl, expression);
    if (!sel || !sel.text) return textResult('No text is selected in the selected tab.');
    const parts = [sel.title ? `Title: ${sel.title}` : '', sel.url ? `URL: ${sel.url}` : '', '', sel.text].filter(Boolean);
    return textResult(parts.join('\n'));
  }

  throw new Error(`Unknown tool: ${name}`);
}

// ---------------------------------------------------------------------------
// JSON-RPC over stdio (newline-delimited)
// ---------------------------------------------------------------------------

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

async function handleMessage(message) {
  const { id, method, params } = message;
  const isNotification = id === undefined || id === null;

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
  if (isNotification) return;

  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: (params && params.protocolVersion) || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'local-browser-cdp', version: '0.1.0' },
          instructions:
            'Use browser_status to list open Chrome tabs, then browser_read_page to read one tab through Chrome DevTools Protocol.',
        },
      });
      return;
    }

    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      const name = params && params.name;
      const toolArgs = (params && params.arguments) || {};
      try {
        const result = await callTool(name, toolArgs);
        send({ jsonrpc: '2.0', id, result });
      } catch (err) {
        send({
          jsonrpc: '2.0',
          id,
          result: textResult(err && err.message ? err.message : String(err), true),
        });
      }
      return;
    }

    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err && err.message ? err.message : 'Internal error' },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  handleMessage(message).catch((err) => {
    if (message && message.id != null) {
      send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32603, message: err && err.message ? err.message : 'Internal error' },
      });
    }
  });
});

process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
