import test from 'node:test';
import assert from 'node:assert/strict';
import { hasSidCookie, looksLikeLoginPage, normalizeCookie } from '../services/crawler.js';

test('Cookie 支持直接值和完整 Request Header 行', () => {
  assert.equal(normalizeCookie('Cookie: sid=abc; user_lang=zh'), 'sid=abc; user_lang=zh');
  assert.equal(normalizeCookie('  sid=abc; system_user=yes  '), 'sid=abc; system_user=yes');
  assert.equal(hasSidCookie('user_lang=zh; sid=abc; system_user=yes'), true);
  assert.equal(hasSidCookie('user_lang=zh; system_user=yes'), false);
});

test('登录跳转和平台登录表单会被拒绝', () => {
  assert.equal(looksLikeLoginPage('https://example.com/login?redirect-to=%2Fcourse', '<html></html>'), true);
  const loginHtml = '<title>Login</title><form><input type="password"><button>继续</button></form>';
  assert.equal(looksLikeLoginPage('https://example.com/course', loginHtml), true);
});

test('正常课程正文即使包含登录提示文字也不会被误判', () => {
  const courseHtml = '<title>学员课程平台</title><article>课程正文</article>';
  assert.equal(looksLikeLoginPage('https://example.com/lms/courses/demo/learn/1-2', courseHtml), false);
});
