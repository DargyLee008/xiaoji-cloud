'use strict';
// 小玑 · 云端值守（公开值守仓 xiaoji-cloud，GitHub Actions）
// 本地关机后由云端接续运转，每 2 小时醒一次做两件事，结果提交回本仓 kb/cloud/**：
//   1) 联网研究：轮转主题检索 → 抓原文 → 整理成简报（lib/web_brief.js，留档到 kb/cloud/research/reports）
//   2) 云端研学：有本地入库规范全文（kb/specs/fulltext）就从中抽条文；本公开仓没有全文时，从联网检索到的官方页抓一段含条号的原文做来源，写「讲人话 + 易错点 + 自测题」候选笔记（kb/cloud/notes）
// 只写 kb/cloud/**；本地开机后由私有仓的 plan/cloud_sync.js 从这里拉回并合并。
// 模型走 GitHub Models（Actions 内置 GITHUB_TOKEN，需 permissions: models: read），可用 CLOUD_MODEL / CLOUD_MODEL_BASE 覆盖。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const wr = require('./lib/web_researcher');
const createWebBrief = require('./lib/web_brief');

const MODELS_BASE = process.env.CLOUD_MODEL_BASE || 'https://models.github.ai/inference';
const DEFAULT_MODEL = process.env.CLOUD_MODEL || 'openai/gpt-4o-mini';

const clean = (value, max = 500) =>
  String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
const sha1 = (value) => crypto.createHash('sha1').update(String(value), 'utf8').digest('hex');

function localDay(date) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(date);
}
function localTime(date) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).format(date).replace(/\//g, '-');
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
}
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

/* ===== 模型：GitHub Models 优先，免费无密钥端点兜底（都可覆盖/关闭） ===== */
function modelUpstreams(options = {}) {
  const list = [];
  if (options.token || process.env.CLOUD_API_KEY) {
    list.push({
      name: 'custom', base: String(options.base || MODELS_BASE).replace(/\/+$/, ''),
      model: options.model || DEFAULT_MODEL, token: options.token || process.env.CLOUD_API_KEY
    });
  }
  if (process.env.GITHUB_TOKEN && process.env.CLOUD_GITHUB_MODELS !== '0') {
    list.push({
      name: 'github-models', base: String(options.githubBase || 'https://models.github.ai/inference').replace(/\/+$/, ''),
      model: options.githubModel || process.env.CLOUD_GH_MODEL || 'openai/gpt-4o-mini', token: process.env.GITHUB_TOKEN
    });
  }
  if (options.fallback === true || (options.fallback === undefined && process.env.CLOUD_FALLBACK !== '0')) {
    list.push({
      name: 'pollinations',
      base: String(options.fallbackBase || process.env.CLOUD_FALLBACK_BASE || 'https://text.pollinations.ai/openai').replace(/\/+$/, ''),
      model: options.fallbackModel || process.env.CLOUD_FALLBACK_MODEL || 'openai', token: ''
    });
  }
  return list;
}

function buildChatClient(options = {}) {
  const timeout = Number(options.timeout) || 90000;
  const log = typeof options.selfLog === 'function' ? options.selfLog : () => {};
  const upstreams = Array.isArray(options.providers) && options.providers.length ? options.providers : modelUpstreams(options);
  async function callOne(up, messages, maxTokens, temperature) {
    const headers = { 'content-type': 'application/json', 'user-agent': 'XiaojiCloudWatch/1.0' };
    if (up.token) headers.authorization = 'Bearer ' + up.token;
    const response = await fetch(up.base + '/chat/completions', {
      method: 'POST',
      signal: AbortSignal.timeout(Math.min(timeout, 75000)),
      headers,
      body: JSON.stringify({
        model: up.model,
        messages,
        max_tokens: Math.max(256, Math.min(4096, Number(maxTokens) || 1200)),
        temperature
      })
    });
    const text = await response.text();
    if (!response.ok) throw new Error('HTTP ' + response.status + ' ' + clean(text, 140));
    let data = null;
    try { data = JSON.parse(text); } catch {}
    const content = data && data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content : '';
    if (!content || !String(content).trim()) throw new Error('empty content');
    return typeof content === 'string' ? content : JSON.stringify(content);
  }
  // 免费端点限流很紧（实测 1 次回复 / 45 秒，超了回 402 FREE_LIMIT）：限流/5xx 退避 12s→25s→35s 重试；
  // 「empty content」这类上游占位响应不重试，直接换下一家。
  const RATE = /FREE_LIMIT|rate|429|503|502|timeout|fetch failed|ECONN|ETIMEDOUT/i;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  return async function chat(messages, maxTokens = 1200, temperature = 0.2) {
    if (!upstreams.length) throw new Error('missing model upstream');
    const errors = [];
    for (const up of upstreams) {
      const maxAttempts = 4;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const content = await callOne(up, messages, maxTokens, temperature);
          // GitHub Models 在部分环境只回纯文本 OK 占位，当作无效内容，换下一家
          if (/^ok$/i.test(content.trim())) { errors.push(up.name + ': placeholder OK'); break; }
          return content;
        } catch (error) {
          const msg = clean(error.message, 120);
          if (attempt >= maxAttempts || /empty content/i.test(msg)) {
            errors.push(up.name + ': ' + msg + ' (x' + attempt + ')');
            break;
          }
          const wait = RATE.test(msg) ? (attempt === 1 ? 12000 : attempt === 2 ? 25000 : 35000) : (attempt === 1 ? 2500 : 6000);
          log(up.name + ' 第 ' + attempt + ' 次失败（' + msg + '），' + Math.round(wait / 1000) + 's 后重试');
          await sleep(wait);
        }
      }
    }
    throw new Error('all model upstreams failed -> ' + errors.join(' | '));
  };
}

/* ===== 搜索：360 → 百度 → DuckDuckGo（云端 runner 在海外，多一条可用链路） ===== */
function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)));
}
function plainText(html) {
  return decodeEntities(String(html || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}
function unwrapDdg(href) {
  try {
    const u = new URL(href, 'https://duckduckgo.com');
    if (/duckduckgo\.com$/i.test(u.hostname)) {
      const target = u.searchParams.get('uddg');
      if (target) return target;
      return '';
    }
    return /^https?:/i.test(u.toString()) ? u.toString() : '';
  } catch { return ''; }
}
function parseDuckDuckGo(html, limit = 10) {
  const rows = [];
  const seen = new Set();
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) && rows.length < limit) {
    const attrs = m[1] || '';
    if (!/class="[^"]*(?:result__a|result-link)[^"]*"/i.test(attrs)) continue;
    const href = (attrs.match(/\bhref="([^"]+)"/i) || [])[1] || '';
    const url = unwrapDdg(decodeEntities(href));
    const title = plainText(m[2]);
    if (!url || !title || seen.has(url)) continue;
    seen.add(url);
    rows.push({ title: clean(title, 180), url, redirect: false });
  }
  return rows;
}
async function searchDuckDuckGo(query, options = {}) {
  const q = encodeURIComponent(clean(query, 120));
  const headers = {
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36',
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8'
  };
  for (const url of ['https://html.duckduckgo.com/html/?q=' + q, 'https://lite.duckduckgo.com/lite/?q=' + q]) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(options.timeout || 20000), headers });
      if (!response.ok) continue;
      const html = (await response.text()).slice(0, 2500000);
      const rows = parseDuckDuckGo(html, options.limit || 10);
      if (rows.length) return rows;
    } catch {}
  }
  return [];
}
async function cloudSearch(query, options = {}) {
  for (const fn of [wr.search360, wr.searchBaidu, searchDuckDuckGo]) {
    try {
      const rows = await fn(query, options);
      if (Array.isArray(rows) && rows.length) return rows;
    } catch {}
  }
  return [];
}

/* ===== 云端研学：从仓库已入库的规范全文抽一条条文 ===== */
function extractClause(text, seed = 0) {
  const src = String(text || '');
  if (src.length < 2000) return null;
  const re = /(?:^|\n)\s*([0-9]{1,2}\.[0-9]{1,2}(?:\.[0-9]{1,2})?)\s+(?=[\u4e00-\u9fa5])/g;
  const hits = [];
  let m;
  while ((m = re.exec(src))) {
    const start = m.index + (src[m.index] === '\n' ? 1 : 0);
    const lineEnd = src.indexOf('\n', start);
    const line = src.slice(start, lineEnd < 0 ? start + 160 : Math.min(lineEnd, start + 160));
    if (/…|\.{4,}|^\d+(\.\d+){2}\s*$/.test(line)) continue;
    if (line.length > 150) continue;
    hits.push({ no: m[1], start });
    if (hits.length > 4000) break;
  }
  // 网页正文抓回来常被压成一段（没有换行），退回宽松扫描：只要「条号 + 中文」就认
  if (!hits.length) {
    const loose = /([0-9]{1,2}\.[0-9]{1,2}(?:\.[0-9]{1,2})?)\s+(?=[\u4e00-\u9fa5]{4,})/g;
    while ((m = loose.exec(src))) {
      const prev = m.index > 0 ? src[m.index - 1] : '\n';
      if (/[0-9.]/.test(prev)) continue;
      hits.push({ no: m[1], start: m.index });
      if (hits.length > 4000) break;
    }
  }
  if (!hits.length) return null;
  const picked = hits[Math.abs(Number(seed) || 0) % hits.length];
  let end = Math.min(src.length, picked.start + 1500);
  const tail = src.slice(picked.start + 300, end);
  const nextClause = tail.search(/\n\s*[0-9]{1,2}\.[0-9]{1,2}(?:\.[0-9]{1,2})?\s+[\u4e00-\u9fa5]/);
  if (nextClause > 0) end = picked.start + 300 + nextClause;
  const body = src.slice(picked.start, end).replace(/\r/g, '').replace(/\[\[p\d+\]\]/g, '\n').trim();
  if (body.length < 80) return null;
  return { no: picked.no, text: body };
}

function pickSource(root, runNo) {
  const dir = path.join(root, 'kb', 'specs', 'fulltext');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.txt')).sort();
  } catch { return null; }
  const candidates = [];
  for (const name of names) {
    let stat;
    try { stat = fs.statSync(path.join(dir, name)); } catch { continue; }
    if (stat.size < 5000) continue;
    candidates.push(name);
  }
  if (!candidates.length) return null;
  // 最多试 6 个文件，避免抽到没有条文编号的纯扫描本
  for (let i = 0; i < Math.min(6, candidates.length); i++) {
    const name = candidates[(Math.abs(Number(runNo) || 0) + i) % candidates.length];
    let text = '';
    try { text = fs.readFileSync(path.join(dir, name), 'utf8'); } catch { continue; }
    const clause = extractClause(text, runNo + i);
    if (clause) {
      return {
        file: 'kb/specs/fulltext/' + name,
        title: name.replace(/\.txt$/i, '').replace(/__[0-9a-f]{5}$/i, ''),
        no: clause.no,
        text: clause.text
      };
    }
  }
  return null;
}

// 公开值守仓没有私有规范全文时，按轮次轮转这些主题，联网抓官方页里的条文原文作研学来源
const STUDY_TOPICS = [
  '建筑防火通用规范 GB 55037-2022 条文',
  '建筑与市政工程防水通用规范 GB 55030-2022 条文',
  '民用建筑通用规范 GB 55031-2022 条文',
  '建筑节能与可再生能源利用通用规范 GB 55015-2021 条文',
  '建筑电气与智能化通用规范 GB 55024-2022 条文',
  '建筑与市政工程无障碍通用规范 GB 55019-2021 条文',
  '建筑设计防火规范 GB 50016-2014 条文',
  '既有建筑鉴定与加固通用规范 GB 55021-2021 条文'
];

async function pickWebSource(cloudSearchFn, fetchSource, runNo, selfLog) {
  const idx = (Math.max(1, Math.abs(Number(runNo) || 1)) - 1) % STUDY_TOPICS.length;
  const topic = STUDY_TOPICS[idx];
  let rows = [];
  try { rows = await cloudSearchFn(topic, { limit: 8 }); } catch (e) { if (selfLog) selfLog('研学检索失败：' + clean(e.message, 100)); }
  const ranked = wr.rankResults(Array.isArray(rows) ? rows : [], wr.DEFAULT_SOURCE_POLICY)
    .filter((r) => r && r.tier !== 'blocked' && r.tier !== 'lead');
  if (selfLog) selfLog('研学来源：主题「' + topic + '」检索 ' + (rows || []).length + ' 条，可用 ' + ranked.length + ' 条' + (ranked.length ? '（' + ranked.slice(0, 6).map((r) => r.tier + ':' + r.host).join(', ') + '）' : ''));
  for (const item of ranked.slice(0, 6)) {
    try {
      const page = await (fetchSource || wr.fetchWithSafeRedirects)(item.url, { timeout: 15000 });
      const finalUrl = wr.safeHttpUrl((page && page.url) || item.url);
      if (!finalUrl) continue;
      const text = String((page && page.text) || '');
      const clause = extractClause(text, runNo);
      if (!clause) {
        if (selfLog) selfLog('研学来源：' + item.host + ' 正文 ' + text.length + ' 字，未抽到条文编号');
        continue;
      }
      // 只取官方/机构/专业来源；网页抓来的条文标注 web:true，本地核对前不当作已入库规范
      return { file: finalUrl, title: clean(item.title || finalUrl, 80), no: clause.no, text: clause.text, web: true, topic };
    } catch (e) {
      if (selfLog) selfLog('研学来源抓取失败：' + item.host + ' ' + clean(e.message || 'unknown', 80));
    }
  }
  return null;
}

function buildNotePrompt(source) {
  return [
    '你是小玑，正在云端值守时研学一条规范条文。只依据下面给出的条文原文写一条候选学习笔记。',
    '',
    '规则：',
    '1. 只使用下面条文原文的信息；原文没写的数字、条号、日期、限值一律不写，不引外部记忆。',
    '2. 讲人话解读 ≤120 字；易错点 2~3 条、每条 ≤50 字；自测题 1 道，问句 ≤60 字，答案 ≤100 字且能回原文核对。',
    '3. 输出单个合法 JSON，不要 Markdown，字符串里不要换行。',
    '',
    '来源文件：' + source.file,
    '条文编号：' + source.no,
    '条文原文：',
    source.text.slice(0, 1400),
    '',
    '只输出 JSON：',
    '{"title":"笔记标题（≤20字）","explain":"讲人话解读","pitfalls":["易错点"],"quiz":{"q":"自测题问句","a":"答案"}}'
  ].join('\n');
}

function normalizeNote(raw, source) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const explain = clean(r.explain || r.summary, 240);
  const quiz = r.quiz && typeof r.quiz === 'object' ? r.quiz : {};
  const q = clean(quiz.q || quiz.question, 160);
  const a = clean(quiz.a || quiz.answer, 240);
  if (!explain || !q || !a) return null;
  const pitfalls = (Array.isArray(r.pitfalls) ? r.pitfalls : []).map((x) => clean(x, 90)).filter(Boolean).slice(0, 3);
  return {
    title: clean(r.title, 40) || ('条文精读 ' + source.no),
    explain,
    pitfalls,
    quiz: { q, a }
  };
}

function renderNote(source, note, file, at) {
  const lines = [
    '# 云端研学 · ' + note.title,
    '',
    '> ' + localTime(at) + ' · 小玑云端值守自动生成 · **候选笔记（未核实）**',
    '> 待本地开机后回跳原文核对，再决定是否进入练习/建卡；未过四道闸门，不进入技能库。',
    '',
    source.web ? '## 条文原文（云端抓取的网页原文）' : '## 条文原文（仓库已入库文本）',
    '',
    '来源：`' + source.file + '` · 条文 ' + source.no,
    '',
    source.text.split('\n').map((l) => '> ' + l).join('\n'),
    '',
    '## 讲人话',
    '',
    note.explain,
    '',
    '## 容易踩的坑',
    ''
  ];
  if (note.pitfalls.length) note.pitfalls.forEach((p) => lines.push('- ' + p));
  else lines.push('- （模型未给出，待本地补充）');
  lines.push('', '## 自测题', '', '**问**：' + note.quiz.q, '', '**答**：' + note.quiz.a, '');
  return lines.join('\n');
}

async function runStudyNote({ root, chat, runNo, now, selfLog, deps = {} }) {
  // 优先用本仓已入库的规范全文；公开仓没有时，联网抓官方页里的条文作来源
  let source = pickSource(root, runNo);
  if (!source) {
    try {
      source = await pickWebSource(deps.searchWeb || cloudSearch, deps.fetchSource, runNo, selfLog);
    } catch (error) {
      source = null;
    }
  }
  if (!source) return { ok: false, note: '没有可用的研学来源（本地全文与联网官方页均未取到），跳过研学' };
  let parsed = null;
  try {
    const raw = await chat([
      { role: 'system', content: '你是小玑，只依据给定规范条文原文写候选学习笔记，输出合法 JSON，不编造数字和条号。' },
      { role: 'user', content: buildNotePrompt(source) }
    ], 900, 0.2);
    parsed = wr.extractJson(raw);
  } catch (error) {
    return { ok: false, source: source.file, clause: source.no, note: '模型整理失败：' + clean(error.message, 120) };
  }
  const note = normalizeNote(parsed, source);
  if (!note) return { ok: false, source: source.file, clause: source.no, note: '模型返回结构不完整' };
  const day = localDay(now);
  const dir = path.join(root, 'kb', 'cloud', 'notes', day);
  fs.mkdirSync(dir, { recursive: true });
  const slug = clean(note.title, 30).replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '') || 'note';
  const file = path.join(dir, slug + '-' + sha1(source.file + '|' + source.no + '|' + now.toISOString()).slice(0, 6) + '.md');
  fs.writeFileSync(file, renderNote(source, note, file, now), 'utf8');
  const rel = path.relative(root, file).replace(/\\/g, '/');
  const indexFile = path.join(root, 'kb', 'cloud', 'notes', 'index.json');
  const index = readJson(indexFile, { version: 1, updated: null, items: [] });
  index.items = Array.isArray(index.items) ? index.items : [];
  index.items.push({
    id: 'CN-' + sha1(rel).slice(0, 10), at: now.toISOString(), title: note.title,
    source: source.file, clause: source.no, file: rel, status: 'candidate'
  });
  index.items = index.items.slice(-100);
  index.updated = now.toISOString();
  writeJson(indexFile, index);
  if (selfLog) selfLog('云端研学：' + note.title + '（' + source.file + ' ' + source.no + '）');
  return { ok: true, title: note.title, file: rel, source: source.file, clause: source.no };
}

/* ===== 简报研学：公开仓没有规范全文时，把本轮联网研究简报消化成候选学习笔记 ===== */
function buildBriefNotePrompt(source, digest) {
  return [
    '你是小玑，正在云端值守时把本轮联网研究简报消化成一条候选学习笔记。只依据下面简报内容写。',
    '',
    '规则：',
    '1. 只使用简报里的信息；简报没写的数字、条号、日期、限值一律不写，不引外部记忆。',
    '2. 讲人话解读 ≤120 字；易错点 2~3 条、每条 ≤50 字；自测题 1 道，问句 ≤60 字，答案 ≤100 字且能在简报里找到依据。',
    '3. 输出单个合法 JSON，不要 Markdown，字符串里不要换行。',
    '',
    '研究简报：',
    digest,
    '',
    '只输出 JSON：',
    '{"title":"笔记标题（≤20字）","explain":"讲人话解读","pitfalls":["易错点"],"quiz":{"q":"自测题问句","a":"答案"}}'
  ].join('\n');
}

function renderBriefNote(report, note, at) {
  const lines = [
    '# 云端研学 · ' + note.title,
    '',
    '> ' + localTime(at) + ' · 小玑云端值守自动生成 · **候选笔记（未核实）**',
    '> 依据本轮联网研究简报整理，只作学习线索；待本地回跳来源核对，再决定是否进入练习/建卡；未过四道闸门，不进入技能库。',
    '',
    '## 学习简报来源',
    '',
    '主题：' + report.topic,
    '简报：`' + (report.file || '') + '`',
    ''
  ];
  (report.sources || []).slice(0, 6).forEach((s, i) => lines.push((i + 1) + '. [' + (s.tier || 'source') + '] ' + (s.title || '') + ' — ' + (s.url || '')));
  lines.push('', '## 讲人话', '', note.explain, '', '## 容易踩的坑', '');
  if (note.pitfalls.length) note.pitfalls.forEach((p) => lines.push('- ' + p));
  else lines.push('- （模型未给出，待本地补充）');
  lines.push('', '## 自测题', '', '**问**：' + note.quiz.q, '', '**答**：' + note.quiz.a, '');
  return lines.join('\n');
}

async function runBriefNote({ root, chat, report, runNo, now, selfLog }) {
  if (!report || !report.ok) return { ok: false, note: '本轮没有可用的研究简报，跳过简报研学' };
  const digest = [
    '主题：' + report.topic,
    '简报标题：' + (report.title || ''),
    '摘要：' + (report.summary || ''),
    '要点：',
    ...(report.points || []).map((p, i) => (i + 1) + '. ' + (p.text || '') + (p.cite && p.cite.length ? '（来源 ' + p.cite.join('、') + '）' : '')),
    '来源：',
    ...(report.sources || []).map((s, i) => (i + 1) + '. [' + (s.tier || '') + '] ' + (s.title || '') + ' ' + (s.url || '')),
    '存疑：' + ((report.caveats || []).join('；') || '无')
  ].join('\n').slice(0, 5000);
  const source = { file: report.file || report.topic, topic: report.topic };
  let parsed = null;
  try {
    const raw = await chat([
      { role: 'system', content: '你是小玑，只依据给定的联网研究简报写候选学习笔记，输出合法 JSON，不编造简报里没有的数字和条号。' },
      { role: 'user', content: buildBriefNotePrompt(source, digest) }
    ], 900, 0.2);
    parsed = wr.extractJson(raw);
  } catch (error) {
    return { ok: false, note: '模型整理失败：' + clean(error.message, 140) };
  }
  const note = normalizeNote(parsed, { no: '简报' });
  if (!note) return { ok: false, note: '模型返回结构不完整' };
  const day = localDay(now);
  const dir = path.join(root, 'kb', 'cloud', 'notes', day);
  fs.mkdirSync(dir, { recursive: true });
  const slug = clean(note.title, 30).replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '') || 'note';
  const file = path.join(dir, slug + '-brief-' + sha1(report.topic + '|' + now.toISOString()).slice(0, 6) + '.md');
  fs.writeFileSync(file, renderBriefNote(report, note, now), 'utf8');
  const rel = path.relative(root, file).replace(/\\/g, '/');
  const indexFile = path.join(root, 'kb', 'cloud', 'notes', 'index.json');
  const index = readJson(indexFile, { version: 1, updated: null, items: [] });
  index.items = Array.isArray(index.items) ? index.items : [];
  index.items.push({
    id: 'CN-' + sha1(rel).slice(0, 10), at: now.toISOString(), title: note.title,
    source: source.file, clause: null, kind: 'brief', file: rel, status: 'candidate'
  });
  index.items = index.items.slice(-100);
  index.updated = now.toISOString();
  writeJson(indexFile, index);
  if (selfLog) selfLog('简报研学：' + note.title + '（依据 ' + source.file + '）');
  return { ok: true, title: note.title, file: rel, source: source.file, kind: 'brief' };
}

/* ===== 一次云端值守 ===== */
async function runCloudWatch(deps = {}) {
  const root = path.resolve(deps.root || __dirname);
  const now = deps.now ? new Date(deps.now) : new Date();
  const selfLog = typeof deps.selfLog === 'function' ? deps.selfLog : (m) => console.error('[cloud] ' + m);
  const cloudDir = path.join(root, 'kb', 'cloud');
  const stateFile = path.join(cloudDir, 'state.json');
  const statusFile = path.join(cloudDir, 'status.json');
  const state = readJson(stateFile, { version: '1.0', run_count: 0 });
  const runNo = (Number(state.run_count) || 0) + 1;
  const model = deps.model || (deps.chat ? 'injected' : (modelUpstreams({}).map((u) => u.name + ':' + u.model).join(' -> ') || DEFAULT_MODEL));
  const chat = deps.chat || buildChatClient({ token: deps.token || process.env.CLOUD_API_KEY, model: deps.model, base: deps.base, selfLog });

  // 1) 联网研究（失败不阻塞研学）
  let research = { ok: false, note: '未执行' };
  let rep = null;
  try {
    const brief = deps.brief || createWebBrief({
      root: path.join(root, 'avatar'),
      reportsDir: path.join(cloudDir, 'research', 'reports'),
      chatOnce: chat,
      selfLog,
      searchWeb: deps.searchWeb || cloudSearch,
      searchFallback: null,
      fetchSource: deps.fetchSource
    });
    rep = await brief.run({ q: '', n: 4 });
    research = rep && rep.ok
      ? { ok: true, topic: rep.topic, title: rep.title, file: rep.file || null, sources: rep.source_count || 0, official: rep.official_count || 0 }
      : { ok: false, note: clean((rep && rep.error) || '联网研究失败', 160) };
  } catch (error) {
    research = { ok: false, note: clean(error.message, 160) };
  }

  // 2) 云端研学：本地全文 → 网页抓条文 → 本轮研究简报消化
  let study = { ok: false, note: '未执行' };
  try {
    study = await runStudyNote({ root, chat, runNo, now, selfLog, deps });
  } catch (error) {
    study = { ok: false, note: clean(error.message, 160) };
  }
  if (!study.ok && rep && rep.ok) {
    try {
      study = await runBriefNote({ root, chat, report: rep, runNo, now, selfLog });
    } catch (error) {
      study = { ok: false, note: clean(error.message, 160) };
    }
  }

  const ok = !!(research.ok || study.ok);
  const status = {
    version: '1.0',
    updated: now.toISOString(),
    run_no: runNo,
    source: 'github-actions',
    model,
    ok,
    tasks: { research, study },
    note: ok ? '云端值守完成一轮；产物在 kb/cloud/，本地开机后自动合并' : '本轮云端任务均未产出（模型/网络不可用），下一次值守会重试'
  };
  writeJson(statusFile, status);
  writeJson(stateFile, {
    version: '1.0',
    run_count: runNo,
    last_run: now.toISOString(),
    last_ok: ok,
    last_research_topic: research.ok ? research.topic : undefined,
    last_note: study.ok ? study.title : undefined
  });
  return status;
}

module.exports = {
  runCloudWatch, buildChatClient, modelUpstreams, cloudSearch, searchDuckDuckGo, parseDuckDuckGo,
  extractClause, pickSource, pickWebSource, normalizeNote, renderNote, buildNotePrompt,
  runBriefNote, renderBriefNote, buildBriefNotePrompt,
  STUDY_TOPICS, DEFAULT_MODEL
};

if (require.main === module) {
  if (process.argv.includes('--dry')) {
    console.log(JSON.stringify({
      ok: true, dry: true, root: __dirname, node: process.version,
      model: DEFAULT_MODEL, has_token: !!process.env.GITHUB_TOKEN,
      libs: [typeof cloudSearch, typeof createWebBrief, typeof wr.fetchWithSafeRedirects],
      topics: STUDY_TOPICS.length
    }));
    process.exit(0);
  }
  runCloudWatch({}).then((status) => {
    console.log(JSON.stringify({ ok: status.ok, run_no: status.run_no, model: status.model, tasks: status.tasks }, null, 2));
    process.exit(0);
  }).catch((error) => {
    console.error('cloud watch fatal: ' + (error && error.message));
    process.exit(1);
  });
}
