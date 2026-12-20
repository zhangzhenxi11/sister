/**
 * 开发者专用的网页爬取服务（含 JS 渲染）
 *
 * 普通 fetch 抓 SPA 只能拿到空壳（正文由 JS 渲染），
 * 所以正文过短时会改用本机 Chrome（无头模式 + DevTools Protocol）渲染后再取 HTML。
 *
 * 安全约束（与之前一致）：
 * - 只接受 http/https，拒绝内网地址（SSRF 防护）
 * - 超时、大小上限
 * - 仅开发者可用（x-dev-key，由 routes/dev.ts 校验）
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { errorMessage } from './errors.js';

export interface CrawlOptions {
  url: string;
  /** 浏览器 Cookie 原文，如 "sessionid=xxx; csrftoken=yyy" */
  cookie?: string;
  /** 超时（毫秒） */
  timeoutMs?: number;
}

export interface CrawlResult {
  url: string;
  title: string;
  /** 提取出的正文纯文本 */
  text: string;
  /** 原始 HTML 长度（诊断用） */
  htmlLength: number;
  /** 是否走了 Chrome 渲染路径 */
  rendered: boolean;
  /** 页面中发现的资源链接（iframe 的 src，如 PDF） */
  resources: string[];
}

const MAX_HTML_BYTES = 5 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 40_000;

/** 判断是否内网地址（SSRF 防护） */
function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  if (/^127\./.test(h)) return true;
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  if (h === '[::1]' || h === '::1' || /^\[?fe80:/i.test(h) || /^\[?f[cd][0-9a-f]{2}:/i.test(h)) return true;
  return false;
}

/** 找一个空闲端口 */
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

/** 在常见位置找 Chrome/Edge */
function findChrome(): string | null {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch { /* 忽略 */ }
  }
  return null;
}

/** 去掉非正文标签，按块级标签换行，压缩空白 */
function extractMainText(html: string): string {
  let s = html.replace(/<script[\s\S]*?<\/script>/gi, ' ');
  s = s.replace(/<style[\s\S]*?<\/style>/gi, ' ');
  s = s.replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ');
  s = s.replace(/<svg[\s\S]*?<\/svg>/gi, ' ');
  s = s.replace(/<nav[\s\S]*?<\/nav>/gi, ' ');
  s = s.replace(/<header[\s\S]*?<\/header>/gi, ' ');
  s = s.replace(/<footer[\s\S]*?<\/footer>/gi, ' ');
  s = s.replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)\b[^>]*>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  return s
    .split('\n')
    .map(l => l.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter(l => l.length > 0)
    .join('\n');
}

/** 从 HTML 中取 <title> */
function extractTitle(html: string): string {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!m) return '';
  return m[1].replace(/\s+/g, ' ').trim();
}

/* ---------------- CDP 最小客户端 ---------------- */

interface CdpConnection {
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  on(event: string, handler: (params: Record<string, unknown>) => void): void;
  close(): void;
}

/** 连上 CDP 的 WebSocket 端点 */
async function connectCdp(wsUrl: string): Promise<CdpConnection> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
    const listeners = new Map<string, Array<(params: Record<string, unknown>) => void>>();

    ws.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          return new Promise((res, rej) => {
            const id = nextId++;
            pending.set(id, { resolve: res, reject: rej });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        on(event, handler) {
          if (!listeners.has(event)) listeners.set(event, []);
          listeners.get(event)!.push(handler);
        },
        close() {
          try { ws.close(); } catch { /* 忽略 */ }
        },
      });
    });
    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number; method?: string; params?: Record<string, unknown>;
          result?: Record<string, unknown>; error?: { message?: string };
        };
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP 错误'));
          else p.resolve(msg.result ?? {});
        } else if (msg.method && listeners.has(msg.method)) {
          for (const h of listeners.get(msg.method)!) h(msg.params ?? {});
        }
      } catch { /* 忽略 */ }
    });
    ws.addEventListener('error', () => reject(new Error('CDP 连接失败')));
    ws.addEventListener('close', () => {
      for (const p of pending.values()) p.reject(new Error('CDP 连接已关闭'));
    });
  });
}

/** 轮询 /json/version 拿 browser ws 端点 */
async function getBrowserWs(port: number): Promise<string> {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      const j = (await res.json()) as { webSocketDebuggerUrl?: string };
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
    } catch { /* Chrome 还没起好 */ }
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error('Chrome 调试端口未就绪');
}

/** 启动无头 Chrome 渲染页面，返回渲染后的 HTML */
/** 渲染结果：HTML + 页面里发现的资源链接（iframe/PDF/图片/音频/视频） */
export interface RenderResult {
  html: string;
  /** 页面中发现的资源（iframe 的 src / img / audio / video），已转成绝对地址 */
  resources: string[];
}

async function renderWithChrome(url: string, cookie: string | undefined, timeoutMs: number): Promise<RenderResult> {
  const chromePath = findChrome();
  if (!chromePath) throw new Error('未找到 Chrome/Edge，无法渲染 JS 页面');

  const port = await findFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guanlan-crawl-'));

  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-extensions',
    '--window-size=1280,2000',
    'about:blank',
  ];

  let proc: ChildProcess | null = null;
  let browserCdp: CdpConnection | null = null;
  let tabCdp: CdpConnection | null = null;

  try {
    proc = spawn(chromePath, args, { stdio: 'ignore', windowsHide: true });

    const browserWs = await getBrowserWs(port);
    browserCdp = await connectCdp(browserWs);

    // 新建标签页
    const created = (await browserCdp.send('Target.createTarget', { url: 'about:blank' })) as { targetId?: string };
    const targetId = created.targetId;
    if (!targetId) throw new Error('无法新建标签页');

    // 关闭 browser 级连接，改用该 tab 的页面级 ws（避免 flatten sessionId 的复杂度）
    browserCdp.close();
    browserCdp = null;

    const tabList = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as Array<{ id: string; type?: string; webSocketDebuggerUrl: string }>;
    const tab = tabList.find(t => t.id === targetId) ?? tabList.find(t => t.type === 'page');
    if (!tab?.webSocketDebuggerUrl) throw new Error('找不到标签页调试端点');

    tabCdp = await connectCdp(tab.webSocketDebuggerUrl);

    // 注入 Cookie（设置到目标域名）
    let host = '';
    try { host = new URL(url).hostname; } catch { /* 忽略 */ }
    if (cookie && cookie.trim() && host) {
      // 先启用 Network 域，否则 setCookies 可能被忽略
      try { await tabCdp.send('Network.enable'); } catch { /* 忽略 */ }

      const pairs = cookie
        .split(';')
        .map(s => s.trim())
        .filter(s => s.includes('='))
        .map(s => {
          const idx = s.indexOf('=');
          return { name: s.slice(0, idx).trim(), value: s.slice(idx + 1).trim() };
        });

      if (pairs.length > 0) {
        console.log(`[crawler] Cookie 注入：解析到 ${pairs.length} 个 → ${pairs.map(p => p.name).join(', ')}`);

        // 用 url 形式设置：由 Chrome 自行匹配域名，避免 domain 精确匹配失败
        // （Frappe 的 sid 等 cookie 常设在父域 .layfcdn.com 上）
        try {
          await tabCdp.send('Network.setCookies', {
            cookies: pairs.map(p => ({ ...p, url })),
          });
        } catch (e) {
          console.warn('[crawler] 设置 Cookie 失败(按 url):', errorMessage(e, String(e)));
        }
        // 兜底：再按域名设一遍（覆盖精确 host 的情况）
        try {
          await tabCdp.send('Network.setCookies', {
            cookies: pairs.map(p => ({ ...p, domain: host, path: '/' })),
          });
        } catch { /* 忽略 */ }
      } else {
        console.warn('[crawler] Cookie 字符串里没解析出任何 name=value 对（可能格式不对）');
      }
    }

    // 导航并等待 load
    const loaded = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('页面加载超时')), timeoutMs);
      tabCdp!.on('Page.loadEventFired', () => { clearTimeout(timer); resolve(); });
    });
    await tabCdp.send('Page.enable');
    await tabCdp.send('Page.navigate', { url });

    try {
      await loaded;
    } catch {
      // load 没来不一定失败（有的页面很晚），继续尝试取 DOM
    }

    // 等页面渲染出正文：轮询取文本长度，直到稳定或超时。
    // 登录后的 SPA 往往在 load 之后还要异步拉数据。
    // 正文也可能在 iframe 里（Frappe LMS 的 lesson 常嵌 iframe）：
    // 把主文档 + 所有可访问 iframe 的 HTML 拼起来。
    const htmlExpr = `(() => {
      let all = document.documentElement.outerHTML;
      for (const f of document.querySelectorAll('iframe')) {
        try {
          const d = f.contentDocument;
          if (d && d.body) all += '\\n<!--iframe-->\\n' + d.body.innerHTML;
        } catch (e) { /* 跨域 iframe 读不到，忽略 */ }
      }
      return all;
    })()`;

    const deadline = Date.now() + Math.min(timeoutMs, 25_000);
    let lastLen = 0;
    let lastHtml = '';
    let stableCount = 0;
    while (Date.now() < deadline) {
      const evalRes = (await tabCdp.send('Runtime.evaluate', {
        expression: htmlExpr,
        returnByValue: true,
      })) as { result?: { value?: string } };
      const html = evalRes?.result?.value || '';
      const textLen = extractMainText(html).length;

      // 内容变多 → 继续等；连续两次不变 → 认为渲染完成
      if (textLen > lastLen) {
        lastLen = textLen;
        stableCount = 0;
      } else {
        stableCount++;
        if (stableCount >= 2 && textLen > 100) break; // 稳定且有内容
      }
      lastHtml = html;
      await new Promise(r => setTimeout(r, 800));
    }

    // 兜底再取一次最新的
    if (!lastHtml) {
      const evalRes = (await tabCdp.send('Runtime.evaluate', {
        expression: htmlExpr,
        returnByValue: true,
      })) as { result?: { value?: string } };
      lastHtml = evalRes?.result?.value || '';
    }

    // 诊断：记录最终 URL 与 cookie 状态，判断是否被重定向到登录页
    try {
      const locRes = (await tabCdp.send('Runtime.evaluate', {
        expression: 'JSON.stringify({ href: location.href, title: document.title, cookies: document.cookie.length })',
        returnByValue: true,
      })) as { result?: { value?: string } };
      console.log('[crawler] 渲染完成:', locRes?.result?.value);
    } catch { /* 忽略 */ }

    // 采集页面里的资源链接：iframe / img / audio / video（Frappe LMS 的电子书是 iframe 里的 PDF，
    // 课程里还可能有图片、音频、视频等）。统一收集，交给下载阶段按类型处理。
    let resources: string[] = [];
    try {
      const resExpr = `(() => {
        const out = [];
        const push = (u) => { if (u) out.push(u); };

        // iframe：可能是 PDF / 文档 / 嵌入视频页
        document.querySelectorAll('iframe').forEach(f => push(f.getAttribute('src') || f.src || ''));

        // 图片：优先取当前真实地址（懒加载后 src 可能变），排除 1x1 追踪图/明显小图标
        document.querySelectorAll('img').forEach(im => {
          const src = im.currentSrc || im.getAttribute('data-src') || im.src || '';
          // naturalWidth 为 0 可能是懒加载/未加载完，不用它判断大小
          const w = im.naturalWidth || im.width || 0;
          if (w >= 100) push(src);
        });

        // 音频：<audio> 及其 <source>
        document.querySelectorAll('audio').forEach(a => {
          push(a.getAttribute('src') || a.src || '');
          a.querySelectorAll('source').forEach(s => push(s.getAttribute('src') || s.src || ''));
        });

        // 视频：<video> 及其 <source>；海报图也收
        document.querySelectorAll('video').forEach(v => {
          push(v.getAttribute('src') || v.src || '');
          v.querySelectorAll('source').forEach(s => push(s.getAttribute('src') || s.src || ''));
          const poster = v.getAttribute('poster');
          if (poster) push(poster);
        });

        return JSON.stringify(out);
      })()`;
      const resEval = (await tabCdp.send('Runtime.evaluate', {
        expression: resExpr,
        returnByValue: true,
      })) as { result?: { value?: string } };
      const raw = resEval?.result?.value || '[]';
      const list = JSON.parse(raw) as string[];
      // 相对地址转绝对，去重
      const seen = new Set<string>();
      resources = [];
      for (const s of list) {
        if (!s) continue;
        let abs = '';
        try { abs = new URL(s, url).toString(); } catch { continue; }
        if (!seen.has(abs)) { seen.add(abs); resources.push(abs); }
      }
      if (resources.length > 0) console.log('[crawler] 发现页面资源:', resources.length, '个');
    } catch { /* 忽略 */ }

    return { html: lastHtml, resources };
  } finally {
    try { tabCdp?.close(); } catch { /* 忽略 */ }
    try { browserCdp?.close(); } catch { /* 忽略 */ }
    try { proc?.kill(); } catch { /* 忽略 */ }
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

/**
 * 抓取一个网页并提取正文。
 *
 * 先试普通 fetch（快）；正文过短（SPA 空壳）时自动改用 Chrome 渲染后再取。
 */
export async function crawlPage(opts: CrawlOptions): Promise<CrawlResult> {
  const { url, cookie, timeoutMs = DEFAULT_TIMEOUT_MS } = opts;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('网址格式不正确');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('只支持 http/https 网址');
  }
  if (isPrivateHost(parsed.hostname)) {
    throw new Error('不允许抓取内网地址');
  }

  // ── 第一步：普通 fetch ──
  let html = '';
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 20_000));
    try {
      const headers: Record<string, string> = {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      };
      if (cookie && cookie.trim()) headers.Cookie = cookie.trim();
      const res = await fetch(url, { headers, signal: controller.signal, redirect: 'follow' });
      if (res.ok) {
        const ct = res.headers.get('content-type') || '';
        if (/text\/html|application\/xhtml|text\/plain/i.test(ct)) {
          html = await res.text();
        }
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    /* fetch 失败，继续用 Chrome 渲染 */
  }

  let text = html ? extractMainText(html) : '';
  let rendered = false;
  let resources: string[] = [];

  // ── 第二步：正文过短（SPA 空壳）→ Chrome 渲染 ──
  if (text.length < 200) {
    try {
      const renderedResult = await renderWithChrome(url, cookie, timeoutMs);
      // 资源（iframe/PDF）始终要拿，与 HTML 大小无关
      resources = renderedResult.resources;
      if (renderedResult.html.length > 0) {
        html = renderedResult.html;
        text = extractMainText(html);
        rendered = true;
      }
    } catch (e) {
      const msg = errorMessage(e, String(e));
      console.warn('[crawler] Chrome 渲染失败:', msg);
      if (text.length < 50) throw new Error(`页面内容过短（可能 JS 渲染失败：${msg}）`);
    }
  } else {
    // 正文已够长，但页面里仍可能有 iframe 资源（如 PDF）
    // 用渲染结果补一次资源发现（不覆盖已抓到的 HTML）
    try {
      const renderedResult = await renderWithChrome(url, cookie, timeoutMs);
      resources = renderedResult.resources;
    } catch {
      /* 资源发现失败不影响主流程 */
    }
  }

  if (html.length > MAX_HTML_BYTES) {
    throw new Error(`页面过大（${(html.length / 1024 / 1024).toFixed(1)}MB），超出上限`);
  }

  return {
    url,
    title: extractTitle(html) || parsed.pathname,
    text,
    htmlLength: html.length,
    rendered,
    resources,
  };
}
