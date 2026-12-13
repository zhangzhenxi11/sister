/* global self, caches, fetch */
/**
 * 观澜 PWA Service Worker
 *
 * 策略：
 *   - 导航请求（打开页面）：network-first，失败回落缓存的 index.html
 *   - 静态资源（js/css/图片）：stale-while-revalidate，秒开且后台更新
 *   - /api 请求：一律不缓存（数据必须实时，且含用户鉴权）
 *
 * 注意：此文件必须放在 public/ 根目录，构建后位于 dist/sw.js，
 * 作用域为站点根（scope: '/'）。
 */

const VERSION = 'v1';
const STATIC_CACHE = `guanlan-static-${VERSION}`;
const RUNTIME_CACHE = `guanlan-runtime-${VERSION}`;

/** 预缓存的应用外壳（构建产物带 hash，无法预知，因此只缓存入口） */
const PRECACHE_URLS = ['/', '/index.html', '/manifest.webmanifest', '/icons/icon-192.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(STATIC_CACHE).then((cache) => cache.addAll(PRECACHE_URLS)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('guanlan-') && k !== STATIC_CACHE && k !== RUNTIME_CACHE)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // 只处理同源请求；跨域（如大模型 API）直接放行
  if (url.origin !== self.location.origin) return;

  // API 与上传文件：网络优先且不缓存，避免拿到过期数据
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/uploads/')) return;

  // 页面导航：网络优先，离线时回落缓存的入口
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone();
          caches.open(RUNTIME_CACHE).then((cache) => cache.put('/index.html', copy));
          return response;
        })
        .catch(() => caches.match('/index.html').then((cached) => cached || caches.match('/'))),
    );
    return;
  }

  // 静态资源：先用缓存并用新版本在后台更新
  event.respondWith(
    caches.match(request).then((cached) => {
      const network = fetch(request)
        .then((response) => {
          if (response && response.status === 200) {
            const copy = response.clone();
            caches.open(RUNTIME_CACHE).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => cached);

      return cached || network;
    }),
  );
});

/** 允许页面主动要求更新（版本切换时用） */
self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});
