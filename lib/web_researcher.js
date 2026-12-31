'use strict';

const crypto = require('node:crypto');
const dns = require('node:dns');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');

const DEFAULT_SOURCE_POLICY = {
  official: [
    'gov.cn',
    'mohurd.gov.cn',
    'samr.gov.cn',
    'openstd.samr.gov.cn',
    'std.samr.gov.cn',
    'sacinfo.org.cn'
  ],
  institution: [
    'ccsn.org.cn',
    'cabr.com.cn',
    'chinabuilding.com.cn'
  ],
  professional: [
    'archdaily.cn',
    'archiposition.com',
    'gooood.cn',
    'ikuku.cn'
  ]
};

const BLOCKED_HOSTS = [
  'baidu.com',
  'zhidao.baidu.com',
  'wenku.baidu.com',
  'zhihu.com',
  'xiaohongshu.com',
  'douyin.com'
];

const FALLBACK_QUESTIONS = [
  '建筑防火通用规范与旧版专项规范同时适用时，效力边界如何判断',
  '施工图消防审查中防火分区与安全疏散最容易混淆的判定口径',
  '现行建筑节能规范对公共建筑与住宅的适用范围差异',
  '无障碍设计在改扩建项目中的适用边界与常见审查争议',
  '建筑屋面防水等级与设计工作年限的现行要求'
];

const clean = (value, max = 500) =>
  String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);

const localDay = (date) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date);

const sha1 = (value) =>
  crypto.createHash('sha1').update(String(value), 'utf8').digest('hex');

function decodeHtml(value) {
  const named = {
    amp: '&',
    apos: "'",
    gt: '>',
    lt: '<',
    nbsp: ' ',
    quot: '"'
  };
  return String(value || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ''; }
    })
    .replace(/&#(\d+);/g, (_, num) => {
      try { return String.fromCodePoint(Number(num)); } catch { return ''; }
    })
    .replace(/&([a-z]+);/gi, (all, name) => named[name.toLowerCase()] ?? all);
}

function stripTags(value) {
  return decodeHtml(String(value || '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function stripHtml(value) {
  let html = String(value || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|canvas|template)\b[\s\S]*?<\/\1>/gi, ' ');
  const article = html.match(/<(article|main)\b[^>]*>([\s\S]*?)<\/\1>/i);
  if (article && stripTags(article[2]).length >= 500) html = article[2];
  const body = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  if (body) html = body[1];
  html = html
    .replace(/<(header|footer|nav|aside|form)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(br|p|div|section|article|li|tr|h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeHtml(html)
    .replace(/\r/g, '')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

function normalizeUrl(value, base = '') {
  try {
    const url = new URL(String(value || ''), base || undefined);
    url.hash = '';
    return url.toString();
  } catch {
    return '';
  }
}

function isPrivateIp(host) {
  const value = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  const family = net.isIP(value);
  if (!family) return false;
  if (family === 4) {
    const parts = value.split('.').map(Number);
    const n = (((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3]) >>> 0;
    const denied = [
      ['0.0.0.0', 8],
      ['10.0.0.0', 8],
      ['100.64.0.0', 10],
      ['127.0.0.0', 8],
      ['169.254.0.0', 16],
      ['172.16.0.0', 12],
      ['192.0.0.0', 24],
      ['192.0.2.0', 24],
      ['192.88.99.0', 24],
      ['192.168.0.0', 16],
      ['198.18.0.0', 15],
      ['198.51.100.0', 24],
      ['203.0.113.0', 24],
      ['224.0.0.0', 4],
      ['240.0.0.0', 4]
    ];
    return denied.some(([base, bits]) => {
      const b = base.split('.').map(Number);
      const baseN = (((b[0] * 256 + b[1]) * 256 + b[2]) * 256 + b[3]) >>> 0;
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      return (n & mask) === (baseN & mask);
    });
  }
  if (value === '::' || value === '::1' || value.startsWith('::ffff:')) return true;
  if (/^f[cd]/.test(value)) return true;
  if (/^fe[89ab]/.test(value)) return true;
  if (/^ff/.test(value)) return true;
  if (/^2001:db8(?::|$)/.test(value)) return true;
  return !/^[23]/.test(value);
}

function safeHttpUrl(value) {
  const urlText = normalizeUrl(value);
  if (!urlText) return '';
  try {
    const url = new URL(urlText);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    if (url.username || url.password) return '';
    if (url.port && !['80', '443'].includes(url.port)) return '';
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!host || host === 'localhost' || host.endsWith('.local') || isPrivateIp(host)) return '';
    return url.toString();
  } catch {
    return '';
  }
}

async function assertPublicHost(urlText, timeout = 4000) {
  const host = new URL(urlText).hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('private address');
    return;
  }
  const lookup = dns.promises.lookup(host, { all: true, verbatim: true });
  const result = await Promise.race([
    lookup,
    new Promise((_, reject) => setTimeout(() => reject(new Error('DNS lookup timeout')), timeout))
  ]);
  if (!Array.isArray(result) || !result.length || result.some((item) => isPrivateIp(item.address))) {
    throw new Error('host resolves to a private or unknown address');
  }
}

function safeLookup(hostname, options, callback) {
  const lookupOptions = { ...options, all: true, verbatim: true };
  dns.lookup(hostname, lookupOptions, (error, addresses) => {
    if (error) return callback(error);
    const rows = Array.isArray(addresses) ? addresses : [];
    const publicRows = rows.filter((item) => !isPrivateIp(item.address));
    if (!publicRows.length) return callback(new Error('host resolves only to private addresses'));
    if (options && options.all) return callback(null, publicRows);
    return callback(null, publicRows[0].address, publicRows[0].family);
  });
}

function requestTextSafely(urlText, options = {}) {
  return new Promise((resolve, reject) => {
    const safe = safeHttpUrl(urlText);
    if (!safe) return reject(new Error('unsafe URL'));
    const target = new URL(safe);
    const transport = target.protocol === 'https:' ? https : http;
    const maxBytes = options.maxBytes || 1800000;
    const timer = setTimeout(() => {
      try { request.destroy(new Error('request timeout')); } catch {}
    }, options.timeout || 25000);
    const request = transport.request(target, {
      method: 'GET',
      lookup: safeLookup,
      servername: target.hostname,
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) XiaojiResearch/1.0',
        accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.2',
        'accept-language': 'zh-CN,zh;q=0.9',
        'accept-encoding': 'identity'
      }
    }, (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        if (size >= maxBytes) return;
        const take = chunk.byteLength > maxBytes - size ? chunk.subarray(0, maxBytes - size) : chunk;
        chunks.push(take);
        size += take.byteLength;
      });
      response.on('end', () => {
        clearTimeout(timer);
        const type = String(response.headers['content-type'] || '').toLowerCase();
        if (response.statusCode >= 300 && response.statusCode < 400) {
          return resolve({
            status: response.statusCode,
            location: response.headers.location || '',
            contentType: type,
            html: ''
          });
        }
        if (response.statusCode < 200 || response.statusCode >= 300) {
          return reject(new Error('HTTP ' + response.statusCode));
        }
        if (type && !/text\/html|text\/plain|application\/xhtml/.test(type)) {
          return reject(new Error('unsupported content type: ' + type.slice(0, 60)));
        }
        const charset = (type.match(/charset=([^;]+)/) || [])[1] || 'utf-8';
        const buffer = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), size);
        let html;
        try { html = new TextDecoder(charset.trim()).decode(buffer); }
        catch { html = new TextDecoder('utf-8').decode(buffer); }
        resolve({ status: response.statusCode, location: '', contentType: type, html });
      });
      response.on('error', (error) => { clearTimeout(timer); reject(error); });
    });
    request.on('error', (error) => { clearTimeout(timer); reject(error); });
    request.end();
  });
}

function hostMatches(host, suffix) {
  return host === suffix || host.endsWith('.' + suffix);
}

function classifySource(url, policy = DEFAULT_SOURCE_POLICY) {
  const safe = safeHttpUrl(url);
  if (!safe) return { tier: 'blocked', host: '', score: 0 };
  const host = new URL(safe).hostname.toLowerCase().replace(/^www\./, '');
  for (const [tier, suffixes] of Object.entries(policy)) {
    if (suffixes.some((suffix) => hostMatches(host, suffix))) {
      const score = tier === 'official' ? 100 : tier === 'institution' ? 70 : 45;
      return { tier, host, score };
    }
  }
  if (BLOCKED_HOSTS.some((suffix) => hostMatches(host, suffix))) {
    return { tier: 'blocked', host, score: 0 };
  }
  return { tier: 'lead', host, score: 15 };
}

function chineseRatio(value) {
  const text = String(value || '');
  const zh = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  return zh / Math.max(1, text.length);
}

function parseBaiduResults(html, limit = 10) {
  const rows = [];
  const seen = new Set();
  const re = /<h3\b[^>]*>([\s\S]*?)<\/h3>/gi;
  let match;
  while ((match = re.exec(String(html || ''))) && rows.length < limit) {
    const anchor = match[1].match(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!anchor) continue;
    const href = normalizeUrl(decodeHtml(anchor[1]), 'http://www.baidu.com/');
    const title = stripTags(anchor[2]);
    if (!href || !title || seen.has(href)) continue;
    seen.add(href);
    rows.push({ title: clean(title, 180), url: href, redirect: true });
  }
  return rows;
}

function parse360Results(html, limit = 10) {
  const rows = [];
  const seen = new Set();
  const re = /<h3\b[^>]*>([\s\S]*?)<\/h3>/gi;
  let match;
  while ((match = re.exec(String(html || ''))) && rows.length < limit) {
    const anchor = match[1].match(/<a\b([^>]*)>([\s\S]*?)<\/a>/i);
    if (!anchor) continue;
    const direct = anchor[1].match(/\bdata-mdurl="([^"]+)"/i);
    const href = anchor[1].match(/\bhref="([^"]+)"/i);
    const rawUrl = decodeHtml((direct && direct[1]) || (href && href[1]) || '');
    const url = normalizeUrl(rawUrl, 'https://www.so.com/');
    const title = stripTags(anchor[2]);
    if (!url || !title || title === '其他人还搜了' || seen.has(url)) continue;
    seen.add(url);
    rows.push({ title: clean(title, 180), url, redirect: false });
  }
  return rows;
}

function rankResults(results, policy = DEFAULT_SOURCE_POLICY) {
  const seenHosts = new Set();
  return (Array.isArray(results) ? results : [])
    .map((item, index) => {
      const source = classifySource(item.url, policy);
      return {
        ...item,
        index,
        tier: source.tier,
        host: source.host,
        score: source.score - index
      };
    })
    .filter((item) => item.tier !== 'blocked')
    .sort((a, b) => b.score - a.score)
    .filter((item) => {
      if (item.tier === 'lead' && seenHosts.has(item.host)) return false;
      seenHosts.add(item.host);
      return true;
    })
    .slice(0, 8);
}

async function readLimitedText(response, maxBytes = 1800000) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    return (await response.text()).slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    const remaining = maxBytes - size;
    if (remaining <= 0) {
      try { await reader.cancel(); } catch {}
      break;
    }
    chunks.push(value.byteLength > remaining ? value.slice(0, remaining) : value);
    size += Math.min(value.byteLength, remaining);
  }
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const type = String(response.headers.get('content-type') || '').toLowerCase();
  const charset = (type.match(/charset=([^;]+)/) || [])[1] || 'utf-8';
  try {
    return new TextDecoder(charset.trim()).decode(merged);
  } catch {
    return new TextDecoder('utf-8').decode(merged);
  }
}

async function fetchWithSafeRedirects(url, options = {}, limit = 5) {
  let current = safeHttpUrl(url);
  if (!current) throw new Error('unsafe URL');
  for (let hop = 0; hop <= limit; hop++) {
    await assertPublicHost(current, options.dnsTimeout);
    const response = await requestTextSafely(current, options);
    if (response.status >= 300 && response.status < 400) {
      const location = response.location;
      if (!location || hop === limit) throw new Error('too many redirects');
      current = safeHttpUrl(new URL(location, current).toString());
      if (!current) throw new Error('unsafe redirect');
      continue;
    }
    return {
      url: current,
      html: response.html,
      text: stripHtml(response.html),
      contentType: response.contentType
    };
  }
  throw new Error('too many redirects');
}

async function searchBaidu(query, options = {}) {
  const url = 'http://www.baidu.com/s?wd=' + encodeURIComponent(clean(query, 160));
  const response = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(options.timeout || 20000),
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) XiaojiResearch/1.0',
      'accept-language': 'zh-CN,zh;q=0.9'
    }
  });
  if (response.status >= 300 && response.status < 400) throw new Error('search redirected');
  if (!response.ok) throw new Error('search HTTP ' + response.status);
  const html = await readLimitedText(response, 2500000);
  return parseBaiduResults(html, options.limit || 10);
}

async function search360(query, options = {}) {
  const run = async (text) => {
    const url = 'https://www.so.com/s?q=' + encodeURIComponent(clean(text, 120));
    const response = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeout || 20000),
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36',
        'accept-language': 'zh-CN,zh;q=0.9'
      }
    });
    if (response.status >= 300 && response.status < 400) throw new Error('search redirected');
    if (!response.ok) throw new Error('search HTTP ' + response.status);
    const html = await readLimitedText(response, 2500000);
    return parse360Results(html, options.limit || 10);
  };
  const cleanQuery = clean(query, 100);
  if (!/site:/i.test(cleanQuery)) {
    const official = await run(cleanQuery + ' site:gov.cn');
    if (official.length >= 2) return official;
  }
  return run(cleanQuery);
}

function extractJson(text) {
  const source = String(text || '').replace(/```(?:json)?/gi, '').trim();
  try { return JSON.parse(source); } catch {}
  const candidates = [];
  let start = source.indexOf('{');
  while (start >= 0) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < source.length; i++) {
      const ch = source[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const candidate = source.slice(start, i + 1);
          try {
            const parsed = JSON.parse(candidate);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) candidates.push(parsed);
          } catch {}
          break;
        }
      }
    }
    start = source.indexOf('{', start + 1);
  }
  if (candidates.length) {
    const structured = candidates.filter((item) =>
      Array.isArray(item.claims) || typeof item.summary === 'string'
    );
    return (structured.length ? structured : candidates).at(-1);
  }
  throw new Error('research model did not return valid JSON');
}

function normalizePlan(raw, fallbackQuery = '') {
  const question = clean(raw.question || fallbackQuery, 180);
  const searchQuery = clean(raw.search_query || question || fallbackQuery, 80);
  if (question.length < 6 || searchQuery.length < 4) throw new Error('research question too short');
  return {
    question,
    search_query: searchQuery,
    perspectives: (Array.isArray(raw.perspectives) ? raw.perspectives : [])
      .map((item) => clean(item, 80))
      .filter(Boolean)
      .slice(0, 4),
    success_criteria: clean(raw.success_criteria || '找到可核对的原文、适用范围和版本状态', 200)
  };
}

function normalizeEvidenceText(value) {
  return String(value || '').toLowerCase()
    .replace(/[^\u4e00-\u9fffa-z0-9.-]/g, '');
}

function evidenceKeyTokens(value) {
  const raw = String(value || '');
  const tokens = raw.match(
    /(?:GB|JGJ|CJJ|DBJ|DGJ|DB|JGJT|CJJT|GB\/T|GBZ)\s*\/?\s*[TZ]?\s*\d{2,5}(?:\s*-\s*\d{4})?|\d{4}\s*[-年]\s*\d{1,2}(?:\s*[-月]\s*\d{1,2}\s*日?)?|\d+(?:\.\d+)?\s*(?:平方米|立方米|毫米|厘米|分钟|小时|千克|千牛|兆帕|米|㎡|m2|m3|mm|cm|min|mpa|kpa|kn|kg|pa|℃|%|％|度|层|级|人|户|升|吨|t|l|h|s|m)|\d{3,}|\d+(?:\.\d+){1,3}/gi
  ) || [];
  return [...new Set(tokens.map(normalizeEvidenceText).filter(Boolean))];
}

function hasNegation(value) {
  return /(不得|不应|不能|禁止|严禁|无需|不适用|除外|不|非)/.test(String(value || ''));
}

function longestCommonSubstring(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  let best = 0;
  let previous = new Array(right.length + 1).fill(0);
  for (let i = 1; i <= left.length; i++) {
    const current = new Array(right.length + 1).fill(0);
    for (let j = 1; j <= right.length; j++) {
      if (left[i - 1] === right[j - 1]) {
        current[j] = previous[j - 1] + 1;
        if (current[j] > best) best = current[j];
      }
    }
    previous = current;
  }
  return best;
}

function removeEvidenceTokens(value, tokens) {
  let out = String(value || '');
  for (const token of tokens) out = out.split(token).join('');
  return out;
}

function evidenceAligned(claim, quote) {
  const claimNorm = normalizeEvidenceText(claim);
  const quoteNorm = normalizeEvidenceText(quote);
  if (quoteNorm.length < 16 || claimNorm.length < 6) return false;
  const keyTokens = evidenceKeyTokens(claim);
  if (keyTokens.some((token) => !quoteNorm.includes(token))) return false;
  const quoteCore = removeEvidenceTokens(quoteNorm, keyTokens)
    .replace(/[^a-z\u4e00-\u9fff]/g, '');
  const claimCore = removeEvidenceTokens(claimNorm, keyTokens)
    .replace(/[^a-z\u4e00-\u9fff]/g, '');
  const quoteChinese = (quoteCore.match(/[\u4e00-\u9fff]/g) || []).length;
  const claimChinese = (claimCore.match(/[\u4e00-\u9fff]/g) || []).length;
  if (quoteCore.length < 8 || quoteChinese < 4 || claimCore.length < 6 || claimChinese < 3) return false;
  if (hasNegation(claimCore) !== hasNegation(quoteCore)) return false;
  if (longestCommonSubstring(claimCore, quoteCore) < 4) return false;
  const grams = [];
  for (let i = 0; i + 2 <= claimCore.length; i++) grams.push(claimCore.slice(i, i + 2));
  const unique = [...new Set(grams)];
  const matched = unique.filter((gram) => quoteCore.includes(gram)).length;
  const overlap = matched / Math.max(1, unique.length);
  return keyTokens.length ? overlap >= 0.12 : overlap >= 0.22;
}

function validateDossier(raw, sources) {
  const byUrl = new Map(sources.map((source) => [source.url, source]));
  const claims = (Array.isArray(raw.claims) ? raw.claims : []).slice(0, 12).map((item) => {
    const url = clean(item.source_url, 500);
    const source = byUrl.get(url);
    const quote = clean(item.quote, 600);
    const text = clean(item.text, 500);
    const quoteMatched = !!(
      source &&
      quote &&
      normalizeEvidenceText(source.text).includes(normalizeEvidenceText(quote)) &&
      evidenceAligned(text, quote)
    );
    const official = !!(source && source.tier === 'official');
    let status = quoteMatched && official ? 'verified' : 'lead';
    if (!quoteMatched) status = 'unverified';
    return {
      text,
      quote,
      source_url: url,
      source_title: source ? source.title : clean(item.source_title, 180),
      source_tier: source ? source.tier : 'unknown',
      status
    };
  }).filter((item) => item.text);
  return {
    summary: clean(raw.summary, 800),
    claims,
    conflicts: (Array.isArray(raw.conflicts) ? raw.conflicts : []).map((item) => clean(item, 300)).filter(Boolean).slice(0, 6),
    unanswered: (Array.isArray(raw.unanswered) ? raw.unanswered : []).map((item) => clean(item, 300)).filter(Boolean).slice(0, 6),
    next_queries: (Array.isArray(raw.next_queries) ? raw.next_queries : []).map((item) => clean(item, 140)).filter(Boolean).slice(0, 4),
    skill_candidate: raw.skill_candidate && typeof raw.skill_candidate === 'object' ? {
      name: clean(raw.skill_candidate.name, 100),
      trigger: clean(raw.skill_candidate.trigger, 180),
      steps: (Array.isArray(raw.skill_candidate.steps) ? raw.skill_candidate.steps : []).map((item) => clean(item, 180)).filter(Boolean).slice(0, 6),
      failure_modes: (Array.isArray(raw.skill_candidate.failure_modes) ? raw.skill_candidate.failure_modes : []).map((item) => clean(item, 180)).filter(Boolean).slice(0, 5)
    } : null
  };
}

function defaultState() {
  const now = Date.now();
  return {
    version: 1,
    startedAt: now,
    lastRunDate: '',
    lastRunAt: 0,
    lastAttemptDate: '',
    lastAttemptAt: 0,
    retryCount: 0,
    nextRetryAt: 0,
    totalRuns: 0,
    failures: 0,
    seenUrls: [],
    recent: [],
    stats: {
      searches: 0,
      pagesFetched: 0,
      officialPages: 0,
      verifiedClaims: 0,
      candidates: 0
    }
  };
}

function mergeState(raw) {
  const base = defaultState();
  const state = raw && typeof raw === 'object' ? raw : {};
  return {
    ...base,
    ...state,
    seenUrls: Array.isArray(state.seenUrls) ? state.seenUrls.slice(-600) : [],
    recent: Array.isArray(state.recent) ? state.recent.slice(-80) : [],
    stats: { ...base.stats, ...(state.stats || {}) }
  };
}

function createWebResearcher(deps = {}) {
  const root = deps.root;
  if (!root) throw new Error('web researcher requires root');
  const chat = deps.chatOnce;
  if (typeof chat !== 'function') throw new Error('web researcher requires chatOnce');
  const projectRoot = path.resolve(root, '..');
  const stateDir = path.join(root, 'research');
  const statePath = path.join(stateDir, 'state.json');
  const stagingDir = path.join(projectRoot, 'kb', 'research', 'staging');
  const catalogPath = path.join(projectRoot, 'kb', 'research', 'catalog.json');
  const skillPath = path.join(projectRoot, 'skills', 'xiaoji-learning', 'SKILL.md');
  const searchWeb = deps.searchWeb || search360;
  const fetchSource = deps.fetchSource || fetchWithSafeRedirects;
  const sourcePolicy = deps.sourcePolicy || DEFAULT_SOURCE_POLICY;
  const nowFn = deps.now || (() => new Date());
  let state = load();
  let busy = false;

  function load() {
    try {
      return mergeState(JSON.parse(fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, '')));
    } catch {
      return defaultState();
    }
  }

  function save() {
    fs.mkdirSync(stateDir, { recursive: true });
    const temp = statePath + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(temp, statePath);
  }

  function snapshot() {
    return {
      lastRunDate: state.lastRunDate,
      lastRunAt: state.lastRunAt,
      lastAttemptDate: state.lastAttemptDate,
      lastAttemptAt: state.lastAttemptAt,
      retryCount: state.retryCount,
      nextRetryAt: state.nextRetryAt,
      totalRuns: state.totalRuns,
      failures: state.failures,
      stats: { ...state.stats },
      recent: state.recent.slice(-8)
    };
  }

  function search(query, limit = 3) {
    const q = clean(query, 120);
    if (q.length < 2) return [];
    let catalog;
    try {
      catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    } catch {
      return [];
    }
    const entries = Array.isArray(catalog.entries) ? catalog.entries.slice(-120) : [];
    const grams = [];
    for (let i = 0; i + 2 <= q.length && grams.length < 10; i += 2) grams.push(q.slice(i, i + 2));
    return entries.map((entry) => {
      const haystack = [
        entry.question,
        entry.summary,
        ...(Array.isArray(entry.sources) ? entry.sources.map((source) => source.title) : [])
      ].join(' ');
      const score = grams.reduce((sum, gram) => sum + (haystack.includes(gram) ? 1 : 0), 0);
      return { entry, score };
    }).filter((row) => row.score >= Math.min(2, grams.length))
      .sort((a, b) => b.score - a.score || String(b.entry.at).localeCompare(String(a.entry.at)))
      .slice(0, Math.max(1, Math.min(10, limit)))
      .map((row) => ({
        status: row.entry.status,
        question: row.entry.question,
        summary: row.entry.summary || '',
        verified_claims: row.entry.verified_claims || 0,
        file: row.entry.file,
        sources: row.entry.sources || []
      }));
  }

  function learningSkill() {
    try {
      return fs.readFileSync(skillPath, 'utf8').replace(/^---[\s\S]*?---/, '').trim().slice(0, 5000);
    } catch {
      return '先提出具体问题，再核对一手来源；没有原文逐字引用就只记录为线索。';
    }
  }

  async function proposePlan(query = '') {
    const context = typeof deps.getContext === 'function' ? deps.getContext() : {};
    const fallback = clean(query, 160) || FALLBACK_QUESTIONS[state.totalRuns % FALLBACK_QUESTIONS.length];
    const prompt = [
      '你是小玑的自主研究规划器。围绕中国建筑规范、施工图审查和建筑设计，选一个今天最值得查证的问题。',
      '【学习技能】',
      learningSkill(),
      '',
      '学习技能要求：',
      '1. 问题必须具体、可查、能落到标准号、条文、适用条件或版本状态。',
      '2. 至少考虑设计、审查、施工/运维三个视角中的两个。',
      '3. 不选“知识库有什么缺口”这种元问题，直接选真实工程问题。',
      '4. 优先主人正在积累的建筑知识与最近开放问题。',
      '',
      '当前上下文：',
      JSON.stringify({
        requested_query: clean(query, 180),
        knowledge: context.knowledge || null,
        open_questions: (context.questions || []).slice(-8),
        recent_actions: (context.recentActions || []).slice(-6),
        recent_research: state.recent.slice(-5)
      }, null, 2),
      '',
      '只输出 JSON，不要 Markdown：',
      '{"question":"具体研究问题","search_query":"适合搜索引擎的短查询","perspectives":["视角1","视角2"],"success_criteria":"怎样算查到证据"}'
    ].join('\n');
    try {
      const raw = await chat([
        { role: 'system', content: '你只做研究选题规划，不回答问题，不展示思维链。' },
        { role: 'user', content: prompt }
      ], 700, 0.35);
      return normalizePlan(extractJson(raw), fallback);
    } catch (error) {
      if (deps.selfLog) deps.selfLog('网络研究选题失败，使用保底问题：' + error.message);
      return normalizePlan({
        question: fallback,
        search_query: fallback,
        perspectives: ['规范适用', '施工图审查'],
        success_criteria: '找到官方原文、适用范围和版本状态'
      });
    }
  }

  async function collectSources(results) {
    const ranked = rankResults(results, sourcePolicy);
    const sources = [];
    for (const item of ranked) {
      if (sources.length >= 3) break;
      const source = classifySource(item.url, sourcePolicy);
      if (source.tier === 'blocked') continue;
      try {
        const page = await fetchSource(item.url, { timeout: 25000 });
        const finalUrl = safeHttpUrl(page.url || item.url);
        const finalSource = classifySource(finalUrl, sourcePolicy);
        const text = clean(page.text, 120000);
        if (!finalUrl || finalSource.tier === 'blocked' || text.length < 240) continue;
        if (chineseRatio(text) < 0.08) continue;
        const key = sha1(finalUrl);
        if (state.seenUrls.includes(key)) continue;
        sources.push({
          title: clean(item.title || text.slice(0, 80), 180),
          url: finalUrl,
          host: finalSource.host,
          tier: finalSource.tier,
          text: text.slice(0, 24000),
          key
        });
      } catch (error) {
        if (deps.selfLog) deps.selfLog('研究抓取跳过 ' + item.url + '：' + error.message);
      }
    }
    return sources;
  }

  async function distill(plan, sources) {
    let lastError;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const pageLimit = attempt === 1 ? 6500 : 3500;
      const evidence = sources.map((source, index) => [
        '【来源 ' + (index + 1) + '】',
        '标题：' + source.title,
        'URL：' + source.url,
        '等级：' + source.tier,
        '正文：',
        source.text.slice(0, pageLimit)
      ].join('\n')).join('\n\n');
      const prompt = [
        '你是小玑的证据蒸馏器。只根据下面网页原文提炼，不补充外部记忆。',
        '【学习技能】',
        learningSkill(),
        '',
        '规则：',
        '1. 每条 claim 必须给出原文逐字 quote；quote 必须在来源正文中能找到。',
        '2. official 来源且 quote 可匹配，才可能进入候选知识；其他来源只能做线索。',
        '3. 区分现行、废止、征求意见、地方差异；原文没写就写“未说明”。',
        '4. 不编标准号、条号、日期、数字。找不到就放 unanswered。',
        '5. 可形成一个学习技能候选，但必须带触发条件、步骤、失败模式。',
        '6. 输出必须是单个合法 JSON；字符串内部不要换行，不要 Markdown，不要尾逗号。',
        attempt === 2 ? '7. 上一次 JSON 解析失败。这次 claims 最多 4 条，每段 quote 不超过 220 字。' : '',
        '',
        '研究问题：' + plan.question,
        '成功标准：' + plan.success_criteria,
        '',
        evidence,
        '',
        '只输出 JSON，不要 Markdown：',
        '{"summary":"一句话结论","claims":[{"text":"可核验结论","quote":"原文逐字句","source_url":"来源URL","source_title":"标题"}],"conflicts":[],"unanswered":[],"next_queries":[],"skill_candidate":{"name":"技能名","trigger":"何时使用","steps":["步骤"],"failure_modes":["失败模式"]}}'
      ].filter(Boolean).join('\n');
      try {
        const raw = await chat([
          { role: 'system', content: '你是严格的建筑证据审校员。没有原文就不下结论，只输出合法 JSON。' },
          { role: 'user', content: prompt }
        ], attempt === 1 ? 1900 : 2400, 0.15);
        return validateDossier(extractJson(raw), sources);
      } catch (error) {
        lastError = error;
        if (deps.selfLog) deps.selfLog('研究蒸馏 JSON 第 ' + attempt + ' 次失败：' + error.message);
      }
    }
    throw lastError;
  }

  function writeArtifacts(plan, results, sources, dossier) {
    const at = nowFn();
    const day = localDay(at);
    const dir = path.join(stagingDir, day);
    fs.mkdirSync(dir, { recursive: true });
    const slug = clean(plan.question, 60).replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '') || 'research';
    const file = path.join(dir, slug.slice(0, 42) + '-' + sha1(plan.question).slice(0, 8) + '.md');
    const verified = dossier.claims.filter((claim) => claim.status === 'verified');
    const status = verified.length ? '候选知识' : sources.some((source) => source.tier === 'official') ? '待补证据' : '仅线索';
    const lines = [
      '---',
      'status: ' + status,
      'question: ' + JSON.stringify(plan.question),
      'created_at: ' + at.toISOString(),
      'verified_claims: ' + verified.length,
      '---',
      '',
      '# 小玑自主研究卡 · ' + plan.question,
      '',
      '## 研究计划',
      '',
      '- 搜索词：' + plan.search_query,
      '- 视角：' + (plan.perspectives.join('、') || '未列出'),
      '- 成功标准：' + plan.success_criteria,
      '',
      '## 摘要',
      '',
      dossier.summary || '本轮没有形成可下结论的摘要。',
      '',
      '## 证据',
      '',
      '| 状态 | 结论 | 来源等级 | 来源 |',
      '|---|---|---|---|',
      ...(dossier.claims.length
        ? dossier.claims.map((claim) => '| ' + claim.status + ' | ' + claim.text.replace(/\|/g, '\\|') + ' | ' + claim.source_tier + ' | [' + claim.source_title.replace(/\]/g, '') + '](' + claim.source_url + ') |')
        : ['| unverified | 本轮没有提炼出可核验结论 | - | - |']),
      '',
      '## 原文引用',
      '',
      ...(dossier.claims.length
        ? dossier.claims.flatMap((claim) => [
          '### ' + claim.text,
          '',
          '> ' + claim.quote,
          '',
          '来源：' + claim.source_url,
          ''
        ])
        : ['无', '']),
      '## 冲突与缺口',
      '',
      ...(dossier.conflicts.length ? dossier.conflicts.map((item) => '- 冲突：' + item) : ['- 未发现明确冲突']),
      ...(dossier.unanswered.length ? dossier.unanswered.map((item) => '- 待查：' + item) : []),
      '',
      '## 下一轮问题',
      '',
      ...(dossier.next_queries.length ? dossier.next_queries.map((item) => '- ' + item) : ['- 无']),
      '',
      '## 技能候选',
      '',
      ...(dossier.skill_candidate && dossier.skill_candidate.name
        ? [
          '- 名称：' + dossier.skill_candidate.name,
          '- 触发：' + dossier.skill_candidate.trigger,
          ...dossier.skill_candidate.steps.map((step) => '- 步骤：' + step),
          ...dossier.skill_candidate.failure_modes.map((item) => '- 失败模式：' + item)
        ]
        : ['- 本轮没有形成技能候选']),
      '',
      '## 搜索结果留档',
      '',
      ...results.map((item) => '- [' + item.title + '](' + item.url + ') · ' + item.tier),
      '',
      '> 本卡由小玑自动生成。只有 official 来源且原文逐字匹配的 verified claim 才可进入候选知识；当前不直接写入 `kb.sqlite`。',
      ''
    ];
    fs.writeFileSync(file, lines.join('\n'), 'utf8');
    let catalog = { version: 1, entries: [] };
    try { catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8')); } catch {}
    if (!Array.isArray(catalog.entries)) catalog.entries = [];
    catalog.entries.push({
      at: at.toISOString(),
      question: plan.question,
      status,
      file: path.relative(projectRoot, file).replace(/\\/g, '/'),
      summary: dossier.summary,
      verified_claims: verified.length,
      sources: sources.map((source) => ({ url: source.url, tier: source.tier, title: source.title }))
    });
    catalog.entries = catalog.entries.slice(-500);
    fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
    fs.writeFileSync(catalogPath, JSON.stringify(catalog, null, 2), 'utf8');
    return { file, status, verified };
  }

  async function run(options = {}) {
    if (busy) return { ok: true, skipped: 'busy' };
    const at = nowFn();
    const day = localDay(at);
    if (!options.force && state.lastRunDate === day) return { ok: true, skipped: 'already-ran' };
    if (!options.force && state.lastAttemptDate === day) {
      if (state.retryCount >= 3) return { ok: true, skipped: 'daily-failure-limit' };
      if (state.nextRetryAt && at.getTime() < state.nextRetryAt) return { ok: true, skipped: 'retry-wait' };
    }
    busy = true;
    if (state.lastAttemptDate !== day) state.retryCount = 0;
    state.lastAttemptDate = day;
    state.lastAttemptAt = at.getTime();
    state.totalRuns += 1;
    try {
      const plan = await proposePlan(options.query);
      const results = rankResults(await searchWeb(plan.search_query, { limit: 10 }), sourcePolicy);
      state.stats.searches += 1;
      if (!results.length) {
        const dossier = {
          summary: '搜索引擎没有返回可用结果。',
          claims: [],
          conflicts: [],
          unanswered: [plan.question],
          next_queries: [],
          skill_candidate: null
        };
        const artifact = writeArtifacts(plan, [], [], dossier);
        state.retryCount += 1;
        state.nextRetryAt = at.getTime() + Math.min(6 * 60 * 60 * 1000, 60 * 60 * 1000 * state.retryCount);
        state.recent.push({ at: at.toISOString(), question: plan.question, status: artifact.status, source_count: 0, verified: 0, file: artifact.file });
        save();
        return { ok: true, plan, sources: [], dossier, artifact, state: snapshot() };
      }
      const sources = await collectSources(results);
      state.stats.pagesFetched += sources.length;
      state.stats.officialPages += sources.filter((source) => source.tier === 'official').length;
      if (!sources.length) throw new Error('no readable source page');
      const dossier = await distill(plan, sources);
      const artifact = writeArtifacts(plan, results, sources, dossier);
      state.lastRunDate = day;
      state.lastRunAt = at.getTime();
      state.retryCount = 0;
      state.nextRetryAt = 0;
      const verified = dossier.claims.filter((claim) => claim.status === 'verified');
      state.stats.verifiedClaims += verified.length;
      if (artifact.status === '候选知识') state.stats.candidates += 1;
      for (const source of sources) {
        const key = source.key || sha1(source.url);
        if (!state.seenUrls.includes(key)) state.seenUrls.push(key);
      }
      state.seenUrls = state.seenUrls.slice(-600);
      state.recent.push({
        at: at.toISOString(),
        question: plan.question,
        status: artifact.status,
        source_count: sources.length,
        verified: verified.length,
        file: artifact.file
      });
      state.recent = state.recent.slice(-80);
      save();
      if (verified.length && deps.roomPush) {
        deps.roomPush('xj', '我今天自己查到一个有原文依据的点，先放进研究候选区，没直接写进知识库。', 'research');
      }
      return { ok: true, plan, sources: sources.map(({ text, ...source }) => source), dossier, artifact, state: snapshot() };
    } catch (error) {
      state.failures += 1;
      state.retryCount = (state.lastAttemptDate === day ? state.retryCount : 0) + 1;
      state.nextRetryAt = at.getTime() + Math.min(6 * 60 * 60 * 1000, 30 * 60 * 1000 * (2 ** Math.max(0, state.retryCount - 1)));
      state.recent.push({ at: at.toISOString(), status: 'failed', error: clean(error.message, 240) });
      save();
      if (deps.selfLog) deps.selfLog('网络研究失败：' + error.message);
      throw error;
    } finally {
      busy = false;
    }
  }

  return {
    run,
    snapshot,
    search,
    statePath,
    stagingDir,
    catalogPath
  };
}

module.exports = createWebResearcher;
module.exports.classifySource = classifySource;
module.exports.assertPublicHost = assertPublicHost;
module.exports.extractJson = extractJson;
module.exports.fetchWithSafeRedirects = fetchWithSafeRedirects;
module.exports.parseBaiduResults = parseBaiduResults;
module.exports.parse360Results = parse360Results;
module.exports.rankResults = rankResults;
module.exports.requestTextSafely = requestTextSafely;
module.exports.safeHttpUrl = safeHttpUrl;
module.exports.searchBaidu = searchBaidu;
module.exports.search360 = search360;
module.exports.stripHtml = stripHtml;
module.exports.validateDossier = validateDossier;
module.exports.DEFAULT_SOURCE_POLICY = DEFAULT_SOURCE_POLICY;
