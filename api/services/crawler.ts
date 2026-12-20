/**
 * 开发者专用的网页爬取服务
 *
 * 场景：课程站点需要登录才能看内容，用户把自己浏览器的 Cookie 提供进来，
 * 由服务端带着 Cookie 去抓页面并提取正文，入学习库。
 *
 * 安全约束：
 * - 只接受 http/https
 * - 禁止抓取内网地址（SSRF 防护）：localhost、10.x、172.16-31.x、192.168.x、169.254.x
 * - 超时、大小上限
 * - 仅开发者可用（由路由层的 x-dev-key 校验，见 routes/dev.ts）
 */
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
}

const MAX_HTML_BYTES = 5 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;

/** 判断是否内网地址（SSRF 防护） */
function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  if (/^127\./.test(h)) return true;
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  // IPv6 本机/内网
  if (h === '[::1]' || h === '::1' || /^\[?fe80:/i.test(h) || /^\[?f[cd][0-9a-f]{2}:/i.test(h)) return true;
  return false;
}

/**
 * 去掉 script/style 等非正文标签，再按块级标签换行，最后压缩空白。
 * 不追求完美解析，够用即可（后续可替换为正文提取库）。
 */
function extractMainText(html: string): string {
  // 去掉 script/style/noscript/svg/nav/header/footer/iframe 等
  let s = html.replace(/<script[\s\S]*?<\/script>/gi, ' ');
  s = s.replace(/<style[\s\S]*?<\/style>/gi, ' ');
  s = s.replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ');
  s = s.replace(/<svg[\s\S]*?<\/svg>/gi, ' ');
  s = s.replace(/<nav[\s\S]*?<\/nav>/gi, ' ');
  s = s.replace(/<header[\s\S]*?<\/header>/gi, ' ');
  s = s.replace(/<footer[\s\S]*?<\/footer>/gi, ' ');
  // 块级元素前后换行
  s = s.replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)\b[^>]*>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  // HTML 实体解码
  s = s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  // 逐行压缩空白，丢掉空行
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

/**
 * 抓取一个网页并提取正文。
 *
 * @throws {Error} 网络失败/超时/非 2xx/响应过大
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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers: Record<string, string> = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    };
    if (cookie && cookie.trim()) headers.Cookie = cookie.trim();

    const res = await fetch(url, { headers, signal: controller.signal, redirect: 'follow' });

    if (!res.ok) {
      throw new Error(`抓取失败：HTTP ${res.status}（可能 Cookie 失效或需要登录）`);
    }
    const contentType = res.headers.get('content-type') || '';
    if (!/text\/html|application\/xhtml|text\/plain/i.test(contentType)) {
      throw new Error(`不是网页内容（Content-Type: ${contentType || '未知'}）`);
    }

    const html = await res.text();
    if (html.length > MAX_HTML_BYTES) {
      throw new Error(`页面过大（${(html.length / 1024 / 1024).toFixed(1)}MB），超出上限`);
    }

    const title = extractTitle(html) || parsed.pathname;
    const text = extractMainText(html);

    return { url, title, text, htmlLength: html.length };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error(`抓取超时（${timeoutMs / 1000} 秒）`);
    }
    // 已是我们构造的中文错误就直接抛出
    if (error instanceof Error && /^[\u4e00-\u9fa5]/.test(error.message)) throw error;
    throw new Error(`抓取失败：${errorMessage(error, '网络异常')}`);
  } finally {
    clearTimeout(timer);
  }
}
