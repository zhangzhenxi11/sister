import { crawlPage } from '../api/services/crawler.js';

const url = process.env.CRAWL_URL;
if (!url) throw new Error('CRAWL_URL is required');
const result = await crawlPage({ url, cookie: process.env.CRAWL_COOKIE, timeoutMs: 45_000 });
console.log(JSON.stringify({
  finalUrl: result.finalUrl,
  title: result.title,
  textLength: result.text.length,
  rendered: result.rendered,
  resources: result.resources.map(value => {
    const parsed = new URL(value);
    return `${parsed.origin}${parsed.pathname}`;
  }),
  loginPage: /\/login\/?$/i.test(new URL(result.finalUrl || url).pathname),
}, null, 2));
